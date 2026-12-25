import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { currentUser, requireAuth } from '../../http/auth.js';
import { AppError, errorResponse } from '../../http/errors.js';
import { getOrder } from '../orders/service.js';
import { handlePaymentEvent, type PaymentEvent } from './service.js';
import { isValidSignature, sign } from './signature.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody: Buffer | null;
  }
}

const webhookResponse = z.object({
  received: z.literal(true),
  result: z.enum(['processed', 'duplicate', 'ignored']),
});

export const paymentRoutes: FastifyPluginAsyncZod = async (app) => {
  // The signature covers the exact bytes sent, so they are kept as they arrived.
  // This parser applies only to the routes in this file.
  app.decorateRequest('rawBody', null);
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (request, body: Buffer, done) => {
      request.rawBody = body;
      try {
        done(null, JSON.parse(body.toString('utf8')));
      } catch {
        done(new AppError(400, 'BAD_REQUEST', 'The body is not valid JSON.'));
      }
    },
  );

  app.post(
    '/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Receive a signed payment event',
        description:
          'The X-Signature header is t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. ' +
          'Signatures older than 5 minutes are refused. A repeated event id changes nothing.',
        headers: z.object({ 'x-signature': z.string().optional() }),
        body: z.object({
          id: z.string().min(1).max(255),
          type: z.string().min(1).max(100).describe('Only payment.succeeded has an effect'),
          data: z.object({ order_id: z.uuid(), amount: z.number().min(0).max(1e9) }),
        }),
        response: {
          200: webhookResponse,
          400: errorResponse,
          401: errorResponse,
          404: errorResponse,
          409: errorResponse,
        },
      },
      // Runs before the body is validated, so a forger learns nothing.
      preValidation: async (request) => {
        const header = request.headers['x-signature'];
        const valid =
          request.rawBody !== null &&
          isValidSignature(
            app.config.PAYMENT_WEBHOOK_SECRET,
            request.rawBody,
            Array.isArray(header) ? undefined : header,
          );
        if (!valid) {
          throw new AppError(401, 'INVALID_SIGNATURE', 'The signature is missing, wrong or too old.');
        }
      },
    },
    async (request) => {
      const result = await handlePaymentEvent(app.db, request.body);
      if (result === 'processed') await app.announceOrder(request.body.data.order_id);
      return { received: true as const, result };
    },
  );

  app.post(
    '/mock',
    {
      ...requireAuth('customer', 'admin'),
      schema: {
        tags: ['Payments'],
        summary: 'Pay for an order with the mock provider',
        description: 'Plays the payment provider: signs an event and sends it to the webhook.',
        security: [{ bearerAuth: [] }],
        body: z.object({ order_id: z.uuid() }),
        response: {
          200: webhookResponse,
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const order = await getOrder(app.db, request.body.order_id, currentUser(request));
      const event: PaymentEvent = {
        id: `evt_mock_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      };
      const payload = JSON.stringify(event);

      // Goes through the real webhook route, signature check included.
      const response = await app.inject({
        method: 'POST',
        url: `${app.prefix}/webhook`,
        headers: {
          'content-type': 'application/json',
          'x-signature': sign(app.config.PAYMENT_WEBHOOK_SECRET, payload),
        },
        payload,
      });
      if (response.statusCode !== 200) {
        throw new Error(`The webhook refused the mock payment: ${response.body}`);
      }
      return reply.send(webhookResponse.parse(response.json()));
    },
  );
};
