import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { orders } from '../../db/schema.js';
import type { Point } from '../riders/locations.js';
import { distanceKm } from '../tracking/eta.js';

export type Stop = Point & { type: 'pickup' | 'drop'; orderId: string };

/**
 * The stops of all orders a rider carries, as one route. It always goes to the
 * nearest stop next, and an order's drop only counts once it is collected.
 */
export async function planRoute(db: Database, riderId: string, start: Point | null) {
  const carried = await db
    .select()
    .from(orders)
    .where(and(eq(orders.riderId, riderId), inArray(orders.status, ['READY', 'PICKED_UP'])));

  const drops = new Map<string, Stop>();
  const open: Stop[] = [];
  for (const order of carried) {
    const drop: Stop = { type: 'drop', orderId: order.id, lat: order.dropLat, lng: order.dropLng };
    if (order.status === 'PICKED_UP') {
      open.push(drop);
    } else {
      drops.set(order.id, drop);
      open.push({ type: 'pickup', orderId: order.id, lat: order.pickupLat, lng: order.pickupLng });
    }
  }

  const stops: Stop[] = [];
  let here: Point | undefined = start ?? open[0];
  let km = 0;
  while (here && open.length > 0) {
    const from: Point = here;
    open.sort((a, b) => distanceKm(from, a) - distanceKm(from, b));
    const next = open.shift();
    if (!next) break;
    km += distanceKm(from, next);
    stops.push(next);
    const drop = next.type === 'pickup' ? drops.get(next.orderId) : undefined;
    if (drop) open.push(drop);
    here = next;
  }
  return { stops, km };
}
