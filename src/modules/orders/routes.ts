import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { orderStatus, paymentStatus } from '../../db/schema.js';
import { currentUser, requireAuth } from '../../http/auth.js';
import { errorResponse } from '../../http/errors.js';
import { rateLimit } from '../../http/rate-limit.js';
import { location } from '../../http/schemas.js';
import { changeStatus, createOrder, getOrder, type Order } from './service.js';

const item = z.object({
  name: z.string().trim().min(1).max(200),
  quantity: z.number().int().min(1).max(100).default(1),
  price: z.number().min(0).max(100_000).multipleOf(0.01).describe('Price of one, in rupees'),
});

const orderResponse = z
  .object({
    id: z.uuid(),
    status: z.enum(orderStatus.enumValues),
    total: z.number(),
    payment_status: z.enum(paymentStatus.enumValues),
    customer_id: z.uuid(),
    restaurant_id: z.uuid(),
    rider_id: z.uuid().nullable(),
    items: z.array(z.object({ name: z.string(), quantity: z.number(), price: z.number() })),
    pickup: z.object({ lat: z.number(), lng: z.number() }),
    drop: z.object({ lat: z.number(), lng: z.number() }),
    cancel_reason: z.string().nullable(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
  })
  .meta({ id: 'Order' });

function toJson(order: Order): z.infer<typeof orderResponse> {
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    payment_status: order.paymentStatus,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    items: order.items,
    pickup: { lat: order.pickupLat, lng: order.pickupLng },
    drop: { lat: order.dropLat, lng: order.dropLng },
    cancel_reason: order.cancelReason,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
  };
}

const params = z.object({ id: z.uuid() });
const security = [{ bearerAuth: [] }];
const commonErrors = { 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse };

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '',
    {
      ...requireAuth('customer'),
      preValidation: rateLimit('orders', app.config.RATE_LIMIT_ORDERS),
      schema: {
        tags: ['Orders'],
        summary: 'Place an order',
        description:
          'Sending the same Idempotency-Key and body again returns the first order, ' +
          'with the header Idempotency-Replayed: true.',
        security,
        headers: z.object({ 'idempotency-key': z.string().trim().min(1).max(255) }),
        body: z.object({
          restaurant_id: z.uuid(),
          items: z.array(item).min(1).max(50),
          drop: location.describe('Where to deliver the order'),
        }),
        response: { 201: orderResponse, ...commonErrors, 409: errorResponse, 429: errorResponse },
      },
    },
    async (request, reply) => {
      const { order, replayed } = await createOrder(
        app.db,
        currentUser(request).id,
        request.headers['idempotency-key'],
        request.body,
      );
      if (replayed) reply.header('Idempotency-Replayed', 'true');
      return reply.status(201).send(toJson(order));
    },
  );

  app.get(
    '/:id',
    {
      ...requireAuth(),
      schema: {
        tags: ['Orders'],
        summary: 'Get an order',
        description: 'For its customer, its restaurant, its rider and admins.',
        security,
        params,
        response: { 200: orderResponse, ...commonErrors },
      },
    },
    async (request) => toJson(await getOrder(app.db, request.params.id, currentUser(request))),
  );

  app.post(
    '/:id/status',
    {
      ...requireAuth(),
      schema: {
        tags: ['Orders'],
        summary: 'Move an order to its next status',
        description:
          'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. ' +
          'Customers can cancel until the order is READY, restaurants until it is PICKED_UP.',
        security,
        params,
        body: z.object({
          status: z.enum(orderStatus.enumValues),
          reason: z.string().trim().max(500).optional().describe('Kept when cancelling'),
        }),
        response: { 200: orderResponse, ...commonErrors, 409: errorResponse },
      },
    },
    async (request) => {
      const { status, reason } = request.body;
      const order = await changeStatus(
        app.db,
        request.params.id,
        currentUser(request),
        status,
        reason,
      );
      await app.announceOrder(order.id);
      if (order.status === 'READY') await app.dispatchQueue.add(order.id);
      return toJson(order);
    },
  );
};
