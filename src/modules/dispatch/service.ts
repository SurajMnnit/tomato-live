import { and, asc, eq, gt, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Database } from '../../db/client.js';
import { offers, orders, riders } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { findNearestRiders, type Point } from '../riders/locations.js';
import { kmBetween, MAX_CANDIDATES, measureSurge } from './surge.js';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export type DispatchSettings = { radiusKm: number; offerSeconds: number };
export type DispatchResult = 'offered' | 'offer_open' | 'no_rider' | 'not_needed';

const MAX_ATTEMPTS = 5;

// Two orders fit on one route when they are collected close together and go
// close together. When riders are scarce, a longer detour is worth it.
const NORMAL_BATCH = { pickupKm: 0.3, dropKm: 2 };
const SURGE_BATCH = { pickupKm: 1, dropKm: 4 };
const SURGE_RADIUS_FACTOR = 2;

type Search = {
  pickup: Point;
  drop: Point;
  nearestFirst: string[];
  limits: { pickupKm: number; dropKm: number };
};

// Database time is used throughout, so servers with different clocks agree.
// clock_timestamp() is the real time, even after waiting for a lock.
const now = sql`clock_timestamp()`;
const inSeconds = (seconds: number) => sql`clock_timestamp() + ${seconds} * interval '1 second'`;

/** Undoes the transaction when the chosen rider filled up in the meantime. */
class RiderJustFilled extends Error {}

/**
 * Offers one READY order to the nearest rider with room.
 *
 * Safe to run many times at once for the same order or the same rider. Every
 * transaction here locks the order row first and then at most one rider row,
 * so two of them can never wait for each other.
 */
export async function dispatchOrder(
  db: Database,
  redis: Redis,
  orderId: string,
  settings: DispatchSettings,
): Promise<DispatchResult> {
  const [target] = await db
    .select({
      lat: orders.pickupLat,
      lng: orders.pickupLng,
      dropLat: orders.dropLat,
      dropLng: orders.dropLng,
    })
    .from(orders)
    .where(eq(orders.id, orderId));
  if (!target) return 'not_needed';

  const area = await measureSurge(db, redis, target, settings.radiusKm);
  const search: Search = {
    pickup: target,
    drop: { lat: target.dropLat, lng: target.dropLng },
    nearestFirst: area.riderIds,
    limits: area.surge ? SURGE_BATCH : NORMAL_BATCH,
  };
  if (area.surge) {
    const radiusKm = settings.radiusKm * SURGE_RADIUS_FACTOR;
    const wider = await findNearestRiders(redis, target, radiusKm, MAX_CANDIDATES);
    search.nearestFirst = wider.map((rider) => rider.id);
  }

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.transaction((tx) => offerToNextRider(tx, orderId, search, settings));
    } catch (error) {
      if (!(error instanceof RiderJustFilled)) throw error;
      // Still due in Postgres, so the next sweep tries this order again.
      if (attempt === MAX_ATTEMPTS) return 'no_rider';
    }
  }
}

async function offerToNextRider(
  tx: Transaction,
  orderId: string,
  search: Search,
  { offerSeconds }: DispatchSettings,
): Promise<DispatchResult> {
  const [order] = await tx
    .select({
      status: orders.status,
      riderId: orders.riderId,
      // updated_at is when the order became READY.
      waitedLong: sql<boolean>`${orders.updatedAt} < now() - interval '10 minutes'`,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .for('update');
  if (order?.status !== 'READY' || order.riderId) return 'not_needed';

  await tx
    .update(offers)
    .set({ status: 'EXPIRED' })
    .where(and(eq(offers.orderId, orderId), eq(offers.status, 'PENDING'), lte(offers.expiresAt, now)));
  const open = await tx.$count(
    offers,
    and(eq(offers.orderId, orderId), eq(offers.status, 'PENDING')),
  );
  if (open > 0) return 'offer_open';

  const riderId = await chooseRider(tx, orderId, search);
  if (!riderId) {
    // Try again soon, but less often for an order nobody has taken for a while.
    await tx
      .update(orders)
      .set({ nextDispatchAt: inSeconds(order.waitedLong ? 60 : 2) })
      .where(eq(orders.id, orderId));
    return 'no_rider';
  }

  // The lock stops two orders from both taking this rider's last place.
  await tx.select().from(riders).where(eq(riders.userId, riderId)).for('update');
  if (!(await chooseRider(tx, orderId, { ...search, nearestFirst: [riderId] }))) throw new RiderJustFilled();

  const [offer] = await tx
    .insert(offers)
    .values({ orderId, riderId, expiresAt: inSeconds(offerSeconds) })
    .returning({ expiresAt: offers.expiresAt });
  await tx
    .update(orders)
    .set({ nextDispatchAt: offer?.expiresAt })
    .where(eq(orders.id, orderId));
  return 'offered';
}

/**
 * The best rider with room, counting open offers as if they were accepted.
 * Riders who were offered this order before come last, and riders who rejected
 * it are left out. Among the rest, a rider who is about to collect an order on
 * the same route comes first, and then the nearest.
 */
async function chooseRider(
  tx: Transaction,
  orderId: string,
  { pickup, drop, nearestFirst, limits }: Search,
): Promise<string | undefined> {
  if (nearestFirst.length === 0) return undefined;

  const openOffers = sql`(
    SELECT count(*) FROM offers o WHERE o.rider_id = riders.user_id AND o.status = 'PENDING'
  )`;
  const candidates = await tx
    .select({
      id: riders.userId,
      timesOffered: sql<number>`(
        SELECT count(*)::int FROM offers o
        WHERE o.order_id = ${orderId} AND o.rider_id = riders.user_id
      )`,
      onSameRoute: sql<boolean>`EXISTS (
        SELECT 1 FROM orders other
        WHERE other.status = 'READY' AND other.id <> ${orderId}
          AND (other.rider_id = riders.user_id OR EXISTS (
            SELECT 1 FROM offers o
            WHERE o.order_id = other.id AND o.rider_id = riders.user_id AND o.status = 'PENDING'
          ))
          AND ${kmBetween('other', 'pickup', pickup)} <= ${limits.pickupKm}
          AND ${kmBetween('other', 'drop', drop)} <= ${limits.dropKm}
      )`,
    })
    .from(riders)
    .where(
      and(
        inArray(riders.userId, nearestFirst),
        sql`riders.active_orders + ${openOffers} < riders.capacity`,
        sql`NOT EXISTS (
          SELECT 1 FROM offers o
          WHERE o.order_id = ${orderId} AND o.rider_id = riders.user_id AND o.status = 'REJECTED'
        )`,
      ),
    );

  const rank = new Map(nearestFirst.map((id, index) => [id, index]));
  const [best] = candidates.sort(
    (a, b) =>
      a.timesOffered - b.timesOffered ||
      Number(b.onSameRoute) - Number(a.onSameRoute) ||
      (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0),
  );
  return best?.id;
}

/** Orders that are due for a new attempt, the longest overdue first. */
export async function findDueOrders(db: Database, limit: number): Promise<string[]> {
  const due = await db
    .select({ id: orders.id })
    .from(orders)
    .where(and(isNotNull(orders.nextDispatchAt), lte(orders.nextDispatchAt, now)))
    .orderBy(asc(orders.nextDispatchAt))
    .limit(limit);
  return due.map((order) => order.id);
}

export async function listOpenOffers(db: Database, riderId: string) {
  return db
    .select({ id: offers.id, orderId: offers.orderId })
    .from(offers)
    .where(and(eq(offers.riderId, riderId), eq(offers.status, 'PENDING'), gt(offers.expiresAt, now)))
    .orderBy(asc(offers.createdAt));
}

/** Gives the order to the rider. Accepting the same offer twice is harmless. */
export async function acceptOffer(
  db: Database,
  riderId: string,
  offerId: string,
): Promise<{ orderId: string }> {
  return db.transaction(async (tx) => {
    const offer = await lockOffer(tx, riderId, offerId);
    if (offer.status === 'ACCEPTED') return { orderId: offer.orderId };
    assertOpen(offer);

    const [taken] = await tx
      .update(orders)
      .set({ riderId, nextDispatchAt: null, updatedAt: now })
      .where(
        and(eq(orders.id, offer.orderId), eq(orders.status, 'READY'), sql`${orders.riderId} IS NULL`),
      )
      .returning({ id: orders.id });
    if (!taken) throw new AppError(409, 'OFFER_CLOSED', 'This order no longer needs a rider.');

    // One statement checks for room and takes it, so it cannot be overbooked.
    const [rider] = await tx
      .update(riders)
      .set({ activeOrders: sql`${riders.activeOrders} + 1` })
      .where(and(eq(riders.userId, riderId), sql`${riders.activeOrders} < ${riders.capacity}`))
      .returning({ id: riders.userId });
    if (!rider) throw new AppError(409, 'RIDER_FULL', 'You already carry as much as you can.');

    await tx
      .update(offers)
      .set({ status: 'ACCEPTED', respondedAt: now })
      .where(eq(offers.id, offerId));
    return { orderId: offer.orderId };
  });
}

/** Turns the offer down, so the order can go to the next rider at once. */
export async function rejectOffer(
  db: Database,
  riderId: string,
  offerId: string,
): Promise<{ orderId: string }> {
  return db.transaction(async (tx) => {
    const offer = await lockOffer(tx, riderId, offerId);
    if (offer.status === 'REJECTED') return { orderId: offer.orderId };
    assertOpen(offer);

    await tx
      .update(offers)
      .set({ status: 'REJECTED', respondedAt: now })
      .where(eq(offers.id, offerId));
    await tx.update(orders).set({ nextDispatchAt: now }).where(eq(orders.id, offer.orderId));
    return { orderId: offer.orderId };
  });
}

/**
 * Locks the offer's order, then reads the offer. The dispatcher takes the same
 * lock before it expires an offer, so accept and expire cannot both succeed.
 */
async function lockOffer(tx: Transaction, riderId: string, offerId: string) {
  const mine = and(eq(offers.id, offerId), eq(offers.riderId, riderId));
  const [found] = await tx.select({ orderId: offers.orderId }).from(offers).where(mine);
  if (!found) throw new AppError(404, 'OFFER_NOT_FOUND', 'You have no such offer.');

  await tx
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.id, found.orderId))
    .for('update');
  const [offer] = await tx
    .select({
      orderId: offers.orderId,
      status: offers.status,
      overdue: sql<boolean>`${offers.expiresAt} <= ${now}`,
    })
    .from(offers)
    .where(mine);
  if (!offer) throw new AppError(404, 'OFFER_NOT_FOUND', 'You have no such offer.');
  return offer;
}

function assertOpen(offer: { status: string; overdue: boolean }): void {
  if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.overdue)) {
    throw new AppError(409, 'OFFER_EXPIRED', 'The time to accept this offer has passed.');
  }
  if (offer.status !== 'PENDING') {
    throw new AppError(409, 'OFFER_CLOSED', 'This offer is no longer open.');
  }
}
