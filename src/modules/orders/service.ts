import { createHash } from 'node:crypto';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import {
  idempotencyKeys,
  offers,
  type OrderItem,
  orderEvents,
  orders,
  restaurants,
  riders,
} from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import type { AuthUser } from '../auth/tokens.js';
import { nextStatuses, type OrderStatus, rolesAllowedToMove } from './status.js';

export type Order = typeof orders.$inferSelect;

export type NewOrder = {
  restaurant_id: string;
  items: OrderItem[];
  drop: { lat: number; lng: number };
};

/** Adds up in whole paise, because 0.1 + 0.2 is not exactly 0.3 in JavaScript. */
export function orderTotal(items: OrderItem[]): number {
  const paise = items.reduce((sum, item) => sum + Math.round(item.price * 100) * item.quantity, 0);
  return paise / 100;
}

/** Thrown to undo our order when a parallel request with the same key won. */
class KeyAlreadyUsed extends Error {}

/**
 * Creates an order at most once per customer and Idempotency-Key.
 * `replayed` is true when the key was used before and its order is returned.
 */
export async function createOrder(
  db: Database,
  customerId: string,
  key: string,
  input: NewOrder,
): Promise<{ order: Order; replayed: boolean }> {
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');

  const earlier = await findByKey(db, customerId, key, requestHash);
  if (earlier) return { order: earlier, replayed: true };

  try {
    const order = await db.transaction(async (tx) => {
      const [restaurant] = await tx
        .select()
        .from(restaurants)
        .where(eq(restaurants.userId, input.restaurant_id));
      if (!restaurant) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'No such restaurant.');

      const [created] = await tx
        .insert(orders)
        .values({
          customerId,
          restaurantId: restaurant.userId,
          items: input.items,
          total: orderTotal(input.items),
          pickupLat: restaurant.lat,
          pickupLng: restaurant.lng,
          dropLat: input.drop.lat,
          dropLng: input.drop.lng,
        })
        .returning();
      if (!created) throw new Error('The order was not inserted');

      // Waits here if a parallel request holds the same key, then sees it lost.
      const claimed = await tx
        .insert(idempotencyKeys)
        .values({ customerId, key, requestHash, orderId: created.id })
        .onConflictDoNothing()
        .returning({ key: idempotencyKeys.key });
      if (claimed.length === 0) throw new KeyAlreadyUsed();

      await tx
        .insert(orderEvents)
        .values({ orderId: created.id, toStatus: created.status, actorId: customerId });
      return created;
    });
    return { order, replayed: false };
  } catch (error) {
    if (!(error instanceof KeyAlreadyUsed)) throw error;
    const winner = await findByKey(db, customerId, key, requestHash);
    if (!winner) throw error;
    return { order: winner, replayed: true };
  }
}

async function findByKey(
  db: Database,
  customerId: string,
  key: string,
  requestHash: string,
): Promise<Order | undefined> {
  const [found] = await db
    .select({ order: orders, requestHash: idempotencyKeys.requestHash })
    .from(idempotencyKeys)
    .innerJoin(orders, eq(orders.id, idempotencyKeys.orderId))
    .where(and(eq(idempotencyKeys.customerId, customerId), eq(idempotencyKeys.key, key)));

  if (found && found.requestHash !== requestHash) {
    throw new AppError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different order.',
    );
  }
  return found?.order;
}

export async function getOrder(db: Database, id: string, user: AuthUser): Promise<Order> {
  const [order] = await db.select().from(orders).where(eq(orders.id, id));
  if (order && user.role === 'rider' && (await hasOpenOffer(db, id, user.id))) return order;
  return assertCanSee(order, user);
}

/** A rider needs to see an order to decide on its offer. */
async function hasOpenOffer(db: Database, orderId: string, riderId: string): Promise<boolean> {
  const open = await db.$count(
    offers,
    and(
      eq(offers.orderId, orderId),
      eq(offers.riderId, riderId),
      eq(offers.status, 'PENDING'),
      gt(offers.expiresAt, sql`now()`),
    ),
  );
  return open > 0;
}

function assertCanSee(order: Order | undefined, user: AuthUser): Order {
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'No such order.');
  const people = [order.customerId, order.restaurantId, order.riderId];
  if (user.role !== 'admin' && !people.includes(user.id)) {
    throw new AppError(403, 'FORBIDDEN', 'This order belongs to someone else.');
  }
  return order;
}

export async function changeStatus(
  db: Database,
  id: string,
  user: AuthUser,
  to: OrderStatus,
  reason?: string,
): Promise<Order> {
  return db.transaction(async (tx) => {
    // The row lock makes parallel changes to one order happen one at a time.
    const [found] = await tx.select().from(orders).where(eq(orders.id, id)).for('update');
    const order = assertCanSee(found, user);
    // Payment already accepts an order, so a restaurant confirming it is harmless.
    const confirming = order.status === 'ACCEPTED' && to === 'ACCEPTED';
    if (confirming && ['restaurant', 'admin'].includes(user.role)) return order;
    assertCanMove(order, to, user);

    const [updated] = await tx
      .update(orders)
      .set({
        status: to,
        updatedAt: sql`now()`,
        // Saved with the status, so a READY order can never be forgotten.
        nextDispatchAt: to === 'READY' ? sql`now()` : null,
        ...(to === 'CANCELLED' && { cancelReason: reason ?? null }),
      })
      .where(eq(orders.id, id))
      .returning();
    if (!updated) throw new Error('The order was not updated');

    if (to === 'CANCELLED') {
      await tx
        .update(offers)
        .set({ status: 'CANCELLED' })
        .where(and(eq(offers.orderId, id), eq(offers.status, 'PENDING')));
    }

    // A finished order frees one place in the rider's bag.
    if (order.riderId && (to === 'DELIVERED' || to === 'CANCELLED')) {
      await tx
        .update(riders)
        .set({ activeOrders: sql`${riders.activeOrders} - 1` })
        .where(eq(riders.userId, order.riderId));
    }

    await tx
      .insert(orderEvents)
      .values({ orderId: id, fromStatus: order.status, toStatus: to, actorId: user.id });
    return updated;
  });
}

function assertCanMove(order: Order, to: OrderStatus, user: AuthUser): void {
  const roles = rolesAllowedToMove(order.status, to);
  if (!roles) {
    const next = nextStatuses(order.status);
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      `An order cannot go from ${order.status} to ${to}. ` +
        (next.length > 0 ? `Allowed next: ${next.join(', ')}.` : 'It is already finished.'),
    );
  }
  if (!roles.includes(user.role)) {
    throw new AppError(403, 'FORBIDDEN', `A ${user.role} cannot move this order to ${to}.`);
  }
  if (to === 'ACCEPTED' && order.paymentStatus !== 'SUCCEEDED') {
    throw new AppError(409, 'PAYMENT_REQUIRED', 'The order must be paid before it is accepted.');
  }
  if (to === 'PICKED_UP' && !order.riderId) {
    throw new AppError(409, 'RIDER_REQUIRED', 'No rider has been assigned to this order yet.');
  }
}
