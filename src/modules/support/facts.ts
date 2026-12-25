import { asc, desc, eq, inArray, notInArray } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Database } from '../../db/client.js';
import { offers, orderEvents, orders } from '../../db/schema.js';
import type { AuthUser } from '../auth/tokens.js';
import type { Order } from '../orders/service.js';
import type { OrderStatus } from '../orders/status.js';
import { getPosition } from '../riders/locations.js';
import { etaSeconds } from '../tracking/eta.js';
import { DELAY_REASONS, type DelayReason, findDelay } from './delay.js';

/** Everything support may say about an order. All of it comes from our data. */
export type OrderFacts = {
  order_id: string;
  status: OrderStatus;
  payment_confirmed: boolean;
  items: string[];
  minutes_since_placed: number;
  eta_minutes: number | null;
  rider_assigned: boolean;
  late: boolean;
  late_by_minutes: number;
  delay_reason: DelayReason | null;
  delay_explanation: string | null;
};

const FINISHED: OrderStatus[] = ['DELIVERED', 'CANCELLED'];

/** Reads the facts of many orders with two queries, not two per order. */
export async function loadFacts(
  db: Database,
  redis: Redis,
  list: Order[],
  now = Date.now(),
): Promise<OrderFacts[]> {
  if (list.length === 0) return [];
  const ids = list.map((order) => order.id);
  const [events, orderOffers] = await Promise.all([
    db.select().from(orderEvents).where(inArray(orderEvents.orderId, ids)),
    db.select().from(offers).where(inArray(offers.orderId, ids)),
  ]);

  return Promise.all(
    list.map(async (order) => {
      const position = order.riderId ? await getPosition(redis, order.riderId, now) : null;
      const reachedAt = (status: OrderStatus) =>
        events.find((e) => e.orderId === order.id && e.toStatus === status)?.createdAt ?? null;
      const mine = orderOffers.filter((offer) => offer.orderId === order.id);
      const pickup = { lat: order.pickupLat, lng: order.pickupLng };
      const drop = { lat: order.dropLat, lng: order.dropLng };

      const eta = etaSeconds(
        { status: order.status, since: order.updatedAt, pickup, drop, rider: position },
        now,
      );
      const delay = findDelay(
        {
          status: order.status,
          placedAt: order.createdAt,
          acceptedAt: reachedAt('ACCEPTED'),
          readyAt: reachedAt('READY'),
          riderAssignedAt: mine.find((offer) => offer.status === 'ACCEPTED')?.respondedAt ?? null,
          pickedUpAt: reachedAt('PICKED_UP'),
          deliveredAt: reachedAt('DELIVERED'),
          pickup,
          drop,
          riderOnline: position?.online ?? false,
          missedOffers: mine.filter((o) => o.status === 'EXPIRED' || o.status === 'REJECTED').length,
          etaSeconds: eta,
        },
        now,
      );
      return {
        order_id: order.id,
        status: order.status,
        payment_confirmed: order.paymentStatus === 'SUCCEEDED',
        items: order.items.map((item) => `${item.quantity} x ${item.name}`),
        minutes_since_placed: Math.round((now - order.createdAt.getTime()) / 60_000),
        eta_minutes: eta === null ? null : Math.max(1, Math.round(eta / 60)),
        rider_assigned: order.riderId !== null,
        late: delay !== null,
        late_by_minutes: delay?.lateMinutes ?? 0,
        delay_reason: delay?.reason ?? null,
        delay_explanation: delay && DELAY_REASONS[delay.reason],
      };
    }),
  );
}

/** The user's last orders: unfinished ones first, then the newest. */
export async function recentOrders(db: Database, user: AuthUser, limit = 5): Promise<Order[]> {
  if (user.role === 'admin') return [];
  const owner = {
    customer: orders.customerId,
    restaurant: orders.restaurantId,
    rider: orders.riderId,
  }[user.role];
  const newest = await db
    .select()
    .from(orders)
    .where(eq(owner, user.id))
    .orderBy(desc(orders.createdAt))
    .limit(limit);
  const finished = (order: Order) => Number(FINISHED.includes(order.status));
  return newest.sort((a, b) => finished(a) - finished(b));
}

/** Unfinished orders, the oldest first. */
export async function openOrders(db: Database, limit: number): Promise<Order[]> {
  return db
    .select()
    .from(orders)
    .where(notInArray(orders.status, FINISHED))
    .orderBy(asc(orders.createdAt))
    .limit(limit);
}
