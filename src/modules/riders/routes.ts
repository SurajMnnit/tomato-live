import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { riders } from '../../db/schema.js';
import { currentUser, requireAuth } from '../../http/auth.js';
import { AppError, errorResponse } from '../../http/errors.js';
import type { AuthUser } from '../auth/tokens.js';
import { findNearestRiders, getPosition, saveLocation } from './locations.js';

// Redis can only index latitudes up to this one, which is far inside the Arctic.
const MAX_LAT = 85.05112878;
const lat = z.number().min(-MAX_LAT).max(MAX_LAT);
const lng = z.number().min(-180).max(180);

const params = z.object({ id: z.uuid() });
const security = [{ bearerAuth: [] }];
const errors = { 400: errorResponse, 401: errorResponse, 403: errorResponse };

function assertIsRider(user: AuthUser, riderId: string): void {
  if (user.role !== 'admin' && user.id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'You can only do this for yourself.');
  }
}

export const riderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/:id/location',
    {
      ...requireAuth('rider'),
      // A line per ping would drown every other log message.
      logLevel: 'warn',
      schema: {
        tags: ['Riders'],
        summary: 'Send the rider’s current position',
        description: 'Send this every 5 seconds. After 60 seconds of silence a rider is offline.',
        security,
        params,
        body: z.object({ lat, lng }),
        response: {
          200: z.object({
            rider_id: z.uuid(),
            lat: z.number(),
            lng: z.number(),
            online: z.literal(true),
          }),
          ...errors,
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      assertIsRider(currentUser(request), id);
      await saveLocation(app.redis, id, request.body);
      return { rider_id: id, ...request.body, online: true as const };
    },
  );

  app.get(
    '/:id',
    {
      ...requireAuth('rider', 'admin'),
      schema: {
        tags: ['Riders'],
        summary: 'Get a rider’s load, position and whether they are online',
        security,
        params,
        response: {
          200: z.object({
            id: z.uuid(),
            capacity: z.number(),
            active_orders: z.number(),
            online: z.boolean(),
            location: z
              .object({ lat: z.number(), lng: z.number(), seen_at: z.iso.datetime() })
              .nullable(),
          }),
          ...errors,
          404: errorResponse,
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      assertIsRider(currentUser(request), id);
      const [[rider], position] = await Promise.all([
        app.db.select().from(riders).where(eq(riders.userId, id)),
        getPosition(app.redis, id),
      ]);
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'No such rider.');
      return {
        id,
        capacity: rider.capacity,
        active_orders: rider.activeOrders,
        online: position?.online ?? false,
        location: position && {
          lat: position.lat,
          lng: position.lng,
          seen_at: position.seenAt.toISOString(),
        },
      };
    },
  );

  app.get(
    '/nearby',
    {
      ...requireAuth('restaurant', 'admin'),
      schema: {
        tags: ['Riders'],
        summary: 'List online riders near a point, nearest first',
        security,
        querystring: z.object({
          lat: z.coerce.number().pipe(lat),
          lng: z.coerce.number().pipe(lng),
          radius_km: z.coerce.number().positive().max(50).default(5),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        }),
        response: {
          200: z.object({
            riders: z.array(z.object({ id: z.uuid(), distance_km: z.number() })),
          }),
          ...errors,
        },
      },
    },
    async (request) => {
      const { radius_km: radiusKm, limit, ...point } = request.query;
      const found = await findNearestRiders(app.redis, point, radiusKm, limit);
      return { riders: found.map(({ id, distanceKm }) => ({ id, distance_km: distanceKm })) };
    },
  );
};
