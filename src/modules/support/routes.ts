import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { orderStatus } from '../../db/schema.js';
import { currentUser, requireAuth } from '../../http/auth.js';
import { errorResponse } from '../../http/errors.js';
import { rateLimit } from '../../http/rate-limit.js';
import { DELAY_REASONS, type DelayReason } from './delay.js';
import { loadFacts, openOrders } from './facts.js';
import { createGemini } from './gemini.js';
import { askSupport } from './service.js';

const reasons = Object.keys(DELAY_REASONS) as [DelayReason, ...DelayReason[]];

const orderFacts = z
  .object({
    order_id: z.uuid(),
    status: z.enum(orderStatus.enumValues),
    payment_confirmed: z.boolean(),
    items: z.array(z.string()),
    minutes_since_placed: z.number(),
    eta_minutes: z.number().nullable(),
    rider_assigned: z.boolean(),
    late: z.boolean(),
    late_by_minutes: z.number(),
    delay_reason: z.enum(reasons).nullable(),
    delay_explanation: z.string().nullable(),
  })
  .meta({ id: 'OrderFacts' });

const security = [{ bearerAuth: [] }];
const errors = { 400: errorResponse, 401: errorResponse, 403: errorResponse };

export const supportRoutes: FastifyPluginAsyncZod = async (app) => {
  const { GEMINI_API_KEY, GEMINI_MODELS } = app.config;
  const gemini = GEMINI_API_KEY ? createGemini(GEMINI_API_KEY, GEMINI_MODELS) : null;
  if (!gemini) app.log.warn('GEMINI_API_KEY is not set, so support answers are written by rules');

  app.post(
    '/ask',
    {
      ...requireAuth(),
      preValidation: rateLimit('support', app.config.RATE_LIMIT_SUPPORT),
      schema: {
        tags: ['Support'],
        summary: 'Ask about an order in plain words',
        description:
          'For example "where is my order?" or "why is it late?". Without an order_id it uses your ' +
          'latest unfinished order. The order field holds the facts the answer is based on.',
        security,
        body: z.object({
          question: z.string().trim().min(1).max(500),
          order_id: z.uuid().optional(),
        }),
        response: {
          200: z.object({
            answer: z.string(),
            source: z.enum(['ai', 'rules']),
            tools_used: z.array(z.string()),
            order: orderFacts.nullable(),
          }),
          ...errors,
          404: errorResponse,
          429: errorResponse,
        },
      },
    },
    async (request) => {
      const { question, order_id: orderId } = request.body;
      return askSupport(app, gemini, currentUser(request), question, orderId);
    },
  );

  app.get(
    '/delays',
    {
      ...requireAuth('admin'),
      schema: {
        tags: ['Support'],
        summary: 'List late orders with the reason for each',
        security,
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(1000).default(200) }),
        response: {
          200: z.object({
            checked: z.number().describe('Unfinished orders looked at, the oldest first'),
            late: z.number(),
            by_reason: z.partialRecord(z.enum(reasons), z.number()),
            orders: z.array(orderFacts),
          }),
          ...errors,
        },
      },
    },
    async (request) => {
      const open = await openOrders(app.db, request.query.limit);
      const facts = await loadFacts(app.db, app.redis, open);
      const late = facts
        .filter((order) => order.late)
        .sort((a, b) => b.late_by_minutes - a.late_by_minutes);

      const byReason: Partial<Record<DelayReason, number>> = {};
      for (const { delay_reason: reason } of late) {
        if (reason) byReason[reason] = (byReason[reason] ?? 0) + 1;
      }
      return { checked: facts.length, late: late.length, by_reason: byReason, orders: late };
    },
  );
};
