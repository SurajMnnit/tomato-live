import { inArray, type SQL, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Database } from '../../db/client.js';
import { orders, riders } from '../../db/schema.js';
import { findNearestRiders, type Point } from '../riders/locations.js';

// The nearest riders to consider. Enough to get past the ones who are full.
export const MAX_CANDIDATES = 200;

const KM_PER_DEGREE = 111.2;

/** Distance in SQL. It treats the earth as flat, which is fine within a city. */
export function kmBetween(table: string, end: 'pickup' | 'drop', point: Point): SQL {
  const lat = sql.identifier(`${end}_lat`);
  const lng = sql.identifier(`${end}_lng`);
  const t = sql.identifier(table);
  const shrink = Math.cos((point.lat * Math.PI) / 180);
  return sql`(${KM_PER_DEGREE}::float8 * sqrt(
    power(${t}.${lat} - ${point.lat}::float8, 2) +
    power((${t}.${lng} - ${point.lng}::float8) * ${shrink}::float8, 2)
  ))`;
}

export type AreaLoad = {
  surge: boolean;
  /** Orders in the area that are ready and have no rider yet. */
  waitingOrders: number;
  /** How many more orders the online riders in the area can take. */
  freePlaces: number;
  riderIds: string[];
};

/** An area is in surge when more orders wait there than its riders can take. */
export async function measureSurge(
  db: Database,
  redis: Redis,
  point: Point,
  radiusKm: number,
): Promise<AreaLoad> {
  const nearby = await findNearestRiders(redis, point, radiusKm, MAX_CANDIDATES);
  const riderIds = nearby.map((rider) => rider.id);

  // Orders that have waited very long are stuck, and say nothing about demand.
  const waiting = db
    .select({ count: sql<number>`count(*)::int` })
    .from(orders)
    .where(
      sql`${orders.nextDispatchAt} IS NOT NULL
        AND ${orders.updatedAt} > now() - interval '10 minutes'
        AND NOT EXISTS (
          SELECT 1 FROM offers o WHERE o.order_id = orders.id AND o.status = 'PENDING'
        )
        AND ${kmBetween('orders', 'pickup', point)} <= ${radiusKm}`,
    );
  const free = db
    .select({
      places: sql<number>`coalesce(sum(greatest(0, riders.capacity - riders.active_orders - (
        SELECT count(*) FROM offers o WHERE o.rider_id = riders.user_id AND o.status = 'PENDING'
      ))), 0)::int`,
    })
    .from(riders)
    .where(inArray(riders.userId, riderIds));

  const [[demand], supply] = await Promise.all([waiting, riderIds.length > 0 ? free : []]);
  const waitingOrders = demand?.count ?? 0;
  const freePlaces = supply[0]?.places ?? 0;
  return { surge: waitingOrders > freePlaces, waitingOrders, freePlaces, riderIds };
}
