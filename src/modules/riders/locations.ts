import type { Redis } from 'ioredis';
import { riderChannel } from '../tracking/channels.js';

export type Point = { lat: number; lng: number };
export type RiderPosition = Point & { seenAt: Date; online: boolean };
export type NearbyRider = { id: string; distanceKm: number };

export const OFFLINE_AFTER_MS = 60_000;

// Online riders only, indexed by place.
const GEO = 'riders:geo';
// Online riders only, sorted by the time of their last ping.
const SEEN = 'riders:seen';
// The last exact position of every rider, kept after they go offline.
const LAST = 'riders:last';

/**
 * Takes silent riders off the map. It is a script so that a ping cannot land
 * between finding a silent rider and removing them.
 */
const REMOVE_SILENT = `
local silent = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
for _, id in ipairs(silent) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZREM', KEYS[2], id)
end
return #silent
`;

/**
 * Saves a ping and tells anyone who is tracking this rider. Everything goes to Redis in one round trip and nothing to
 * Postgres. Each ping overwrites the last, so storage does not grow with time.
 */
export async function saveLocation(
  redis: Redis,
  riderId: string,
  { lat, lng }: Point,
  now = Date.now(),
): Promise<void> {
  const position = JSON.stringify({ lat, lng, seenAt: now });
  const results = await redis
    .multi()
    .geoadd(GEO, lng, lat, riderId)
    .zadd(SEEN, now, riderId)
    .hset(LAST, riderId, position)
    .publish(riderChannel(riderId), position)
    .exec();
  const failed = results?.find(([error]) => error);
  if (failed?.[0]) throw failed[0];
}

/** Online riders within the radius, nearest first. */
export async function findNearestRiders(
  redis: Redis,
  { lat, lng }: Point,
  radiusKm: number,
  limit: number,
  now = Date.now(),
): Promise<NearbyRider[]> {
  // Done on every search, so a silent rider is never returned.
  await redis.eval(REMOVE_SILENT, 2, SEEN, GEO, now - OFFLINE_AFTER_MS);

  const found = (await redis.geosearch(
    GEO,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    limit,
    'WITHDIST',
  )) as [id: string, distance: string][];
  return found.map(([id, distance]) => ({ id, distanceKm: Number(distance) }));
}

/** The rider's last known position, or null if they have never sent one. */
export async function getPosition(
  redis: Redis,
  riderId: string,
  now = Date.now(),
): Promise<RiderPosition | null> {
  const stored = await redis.hget(LAST, riderId);
  if (!stored) return null;
  const { lat, lng, seenAt } = JSON.parse(stored) as Point & { seenAt: number };
  return { lat, lng, seenAt: new Date(seenAt), online: now - seenAt < OFFLINE_AFTER_MS };
}
