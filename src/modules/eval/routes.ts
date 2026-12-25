import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { restaurants, riders, users } from '../../db/schema.js';
import { errorResponse } from '../../http/errors.js';
import { location } from '../../http/schemas.js';
import type { Role } from '../auth/tokens.js';

const count = z.number().int().min(0).max(1000).default(0);
const actor = z.object({ id: z.uuid(), token: z.string() });

// About 500 metres, so restaurants are close to the point but not stacked on it.
const SPREAD_DEGREES = 0.0045;
const spread = () => (Math.random() * 2 - 1) * SPREAD_DEGREES;
const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

/** Test-only routes. They are registered only when EVAL_ROUTES_ENABLED is true. */
export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/actors',
    {
      schema: {
        tags: ['Evaluation'],
        summary: 'Create riders, restaurants and customers with tokens',
        body: z.object({
          riders: count,
          restaurants: count,
          customers: count,
          near: location,
          rider_capacity: z.number().int().min(1).max(100).default(2),
        }),
        response: {
          200: z.object({
            riders: z.array(actor.extend({ capacity: z.number() })),
            restaurants: z.array(actor),
            customers: z.array(actor),
          }),
          400: errorResponse,
        },
      },
    },
    async (request) => {
      const { near, rider_capacity: capacity, ...counts } = request.body;

      const make = (role: Role, howMany: number) =>
        Array.from({ length: howMany }, (_, i) => ({
          id: randomUUID(),
          role,
          name: `Test ${role} ${i + 1}`,
        }));
      const newRiders = make('rider', counts.riders);
      const newRestaurants = make('restaurant', counts.restaurants);
      const newCustomers = make('customer', counts.customers);
      const everyone = [...newRiders, ...newRestaurants, ...newCustomers];

      await app.db.transaction(async (tx) => {
        if (everyone.length > 0) await tx.insert(users).values(everyone);
        if (newRiders.length > 0) {
          await tx.insert(riders).values(newRiders.map(({ id }) => ({ userId: id, capacity })));
        }
        if (newRestaurants.length > 0) {
          await tx.insert(restaurants).values(
            newRestaurants.map(({ id }) => ({
              userId: id,
              lat: clamp(near.lat + spread(), 90),
              lng: clamp(near.lng + spread(), 180),
            })),
          );
        }
      });

      const withTokens = (actors: typeof everyone) =>
        Promise.all(
          actors.map(async ({ id, role }) => ({ id, token: await app.tokens.sign({ id, role }) })),
        );
      return {
        riders: (await withTokens(newRiders)).map((rider) => ({ ...rider, capacity })),
        restaurants: await withTokens(newRestaurants),
        customers: await withTokens(newCustomers),
      };
    },
  );
};
