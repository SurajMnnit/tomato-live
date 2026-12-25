import { sql } from 'drizzle-orm';
import {
  bigserial,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const userRole = pgEnum('user_role', ['customer', 'restaurant', 'rider', 'admin']);

export const orderStatus = pgEnum('order_status', [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
]);

export const paymentStatus = pgEnum('payment_status', ['PENDING', 'SUCCEEDED']);

export const offerStatus = pgEnum('offer_status', [
  'PENDING',
  'ACCEPTED',
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
]);

const moment = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => moment('created_at').notNull().defaultNow();

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    role: userRole('role').notNull(),
    name: text('name').notNull(),
    // Empty for actors made by the evaluation route, which only use tokens.
    email: text('email'),
    passwordHash: text('password_hash'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('users_email_unique').on(sql`lower(${t.email})`)],
);

export const restaurants = pgTable('restaurants', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  lat: doublePrecision('lat').notNull(),
  lng: doublePrecision('lng').notNull(),
});

/** Live positions are kept in Redis. This table holds what must never be lost. */
export const riders = pgTable(
  'riders',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    capacity: integer('capacity').notNull().default(2),
    activeOrders: integer('active_orders').notNull().default(0),
  },
  (t) => [
    check('riders_capacity_positive', sql`${t.capacity} > 0`),
    // The database refuses an assignment that would overload a rider.
    check(
      'riders_within_capacity',
      sql`${t.activeOrders} >= 0 AND ${t.activeOrders} <= ${t.capacity}`,
    ),
  ],
);

export type OrderItem = { name: string; quantity: number; price: number };

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.userId),
    // One column, so an order can only ever point at one rider.
    riderId: uuid('rider_id').references(() => riders.userId),
    status: orderStatus('status').notNull().default('PLACED'),
    paymentStatus: paymentStatus('payment_status').notNull().default('PENDING'),
    items: jsonb('items').$type<OrderItem[]>().notNull(),
    total: numeric('total', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    pickupLat: doublePrecision('pickup_lat').notNull(),
    pickupLng: doublePrecision('pickup_lng').notNull(),
    dropLat: doublePrecision('drop_lat').notNull(),
    dropLng: doublePrecision('drop_lng').notNull(),
    cancelReason: text('cancel_reason'),
    createdAt: createdAt(),
    updatedAt: moment('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('orders_customer_idx').on(t.customerId, t.createdAt),
    index('orders_restaurant_idx').on(t.restaurantId, t.createdAt),
    index('orders_rider_idx').on(t.riderId),
    // Lets the dispatcher find READY orders that still need a rider.
    index('orders_waiting_for_rider_idx')
      .on(t.updatedAt)
      .where(sql`${t.status} = 'READY' AND ${t.riderId} IS NULL`),
    check('orders_total_not_negative', sql`${t.total} >= 0`),
    check(
      'orders_rider_required_after_pickup',
      sql`${t.status} NOT IN ('PICKED_UP', 'DELIVERED') OR ${t.riderId} IS NOT NULL`,
    ),
    check(
      'orders_paid_before_accepted',
      sql`${t.status} IN ('PLACED', 'CANCELLED') OR ${t.paymentStatus} = 'SUCCEEDED'`,
    ),
  ],
);

/** Every status change, used for tracking history and delay reasons. */
export const orderEvents = pgTable(
  'order_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    fromStatus: orderStatus('from_status'),
    toStatus: orderStatus('to_status').notNull(),
    // Empty when the system made the change, such as after a payment.
    actorId: uuid('actor_id').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('order_events_order_idx').on(t.orderId, t.id)],
);

/** The primary key makes a repeated Idempotency-Key impossible per customer. */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    // Detects the same key being reused with a different request body.
    requestHash: text('request_hash').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.customerId, t.key] })],
);

export const offers = pgTable(
  'offers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    riderId: uuid('rider_id')
      .notNull()
      .references(() => riders.userId, { onDelete: 'cascade' }),
    status: offerStatus('status').notNull().default('PENDING'),
    expiresAt: moment('expires_at').notNull(),
    respondedAt: moment('responded_at'),
    createdAt: createdAt(),
  },
  (t) => [
    // At most one live or accepted offer per order, even with many workers.
    uniqueIndex('offers_one_active_per_order')
      .on(t.orderId)
      .where(sql`${t.status} IN ('PENDING', 'ACCEPTED')`),
    index('offers_order_idx').on(t.orderId),
    index('offers_rider_pending_idx')
      .on(t.riderId)
      .where(sql`${t.status} = 'PENDING'`),
    index('offers_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.status} = 'PENDING'`),
  ],
);

/** The provider's event id is the key, so a replayed webhook is ignored. */
export const paymentEvents = pgTable(
  'payment_events',
  {
    id: text('id').primaryKey(),
    type: text('type').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    amount: numeric('amount', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    receivedAt: moment('received_at').notNull().defaultNow(),
  },
  (t) => [index('payment_events_order_idx').on(t.orderId)],
);
