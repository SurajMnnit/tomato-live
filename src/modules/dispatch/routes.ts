import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { currentUser, requireAuth } from '../../http/auth.js';
import { AppError, errorResponse } from '../../http/errors.js';
import type { AuthUser } from '../auth/tokens.js';
import { getPosition } from '../riders/locations.js';
import { planRoute } from './route.js';
import { acceptOffer, listOpenOffers, rejectOffer } from './service.js';
import { measureSurge } from './surge.js';

const riderParams = z.object({ id: z.uuid() });
const offerParams = riderParams.extend({ offerId: z.uuid() });
const answer = <T extends string>(status: T) =>
  z.object({ offer_id: z.uuid(), order_id: z.uuid(), status: z.literal(status) });

const security = [{ bearerAuth: [] }];
const errors = { 400: errorResponse, 401: errorResponse, 403: errorResponse };

function assertSelf(user: AuthUser, riderId: string): void {
  if (user.id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'You can only handle your own offers.');
  }
}

export const offerRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/:id/offers',
    {
      ...requireAuth('rider'),
      schema: {
        tags: ['Riders'],
        summary: 'List the offers a rider can accept now',
        description: 'Use GET /api/orders/{id} for the pickup and drop of an offered order.',
        security,
        params: riderParams,
        response: {
          200: z.object({
            offers: z.array(z.object({ offer_id: z.uuid(), order_id: z.uuid() })),
          }),
          ...errors,
        },
      },
    },
    async (request) => {
      assertSelf(currentUser(request), request.params.id);
      const open = await listOpenOffers(app.db, request.params.id);
      return { offers: open.map(({ id, orderId }) => ({ offer_id: id, order_id: orderId })) };
    },
  );

  app.get(
    '/:id/route',
    {
      ...requireAuth('rider'),
      schema: {
        tags: ['Riders'],
        summary: 'Get the stops of all orders a rider carries, as one route',
        security,
        params: riderParams,
        response: {
          200: z.object({
            distance_km: z.number(),
            stops: z.array(
              z.object({
                type: z.enum(['pickup', 'drop']),
                order_id: z.uuid(),
                lat: z.number(),
                lng: z.number(),
              }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      assertSelf(currentUser(request), id);
      const { stops, km } = await planRoute(app.db, id, await getPosition(app.redis, id));
      return {
        distance_km: Math.round(km * 100) / 100,
        stops: stops.map(({ type, orderId, lat, lng }) => ({ type, order_id: orderId, lat, lng })),
      };
    },
  );

  app.get(
    '/surge',
    {
      ...requireAuth('restaurant', 'admin'),
      schema: {
        tags: ['Riders'],
        summary: 'Compare waiting orders with free riders around a point',
        description: 'In a surge, dispatch searches twice as far and batches orders more freely.',
        security,
        querystring: z.object({
          lat: z.coerce.number().min(-85).max(85),
          lng: z.coerce.number().min(-180).max(180),
        }),
        response: {
          200: z.object({
            surge: z.boolean(),
            waiting_orders: z.number(),
            free_places: z.number(),
          }),
          ...errors,
        },
      },
    },
    async (request) => {
      const { DISPATCH_RADIUS_KM } = app.config;
      const area = await measureSurge(app.db, app.redis, request.query, DISPATCH_RADIUS_KM);
      return {
        surge: area.surge,
        waiting_orders: area.waitingOrders,
        free_places: area.freePlaces,
      };
    },
  );

  app.post(
    '/:id/offers/:offerId/accept',
    {
      ...requireAuth('rider'),
      schema: {
        tags: ['Riders'],
        summary: 'Accept an offer',
        description:
          'Returns 409 OFFER_EXPIRED after 30 seconds, and 409 OFFER_CLOSED if the order was cancelled.',
        security,
        params: offerParams,
        response: { 200: answer('ACCEPTED'), ...errors, 404: errorResponse, 409: errorResponse },
      },
    },
    async (request) => {
      const { id, offerId } = request.params;
      assertSelf(currentUser(request), id);
      const { orderId } = await acceptOffer(app.db, id, offerId);
      await app.announceOrder(orderId);
      return { offer_id: offerId, order_id: orderId, status: 'ACCEPTED' as const };
    },
  );

  app.post(
    '/:id/offers/:offerId/reject',
    {
      ...requireAuth('rider'),
      schema: {
        tags: ['Riders'],
        summary: 'Turn an offer down, so the next rider gets it at once',
        security,
        params: offerParams,
        response: { 200: answer('REJECTED'), ...errors, 404: errorResponse, 409: errorResponse },
      },
    },
    async (request) => {
      const { id, offerId } = request.params;
      assertSelf(currentUser(request), id);
      const { orderId } = await rejectOffer(app.db, id, offerId);
      await app.dispatchQueue.add(orderId);
      return { offer_id: offerId, order_id: orderId, status: 'REJECTED' as const };
    },
  );
};
