import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { userRole } from '../../db/schema.js';
import { currentUser, requireAuth } from '../../http/auth.js';
import { AppError, errorResponse } from '../../http/errors.js';
import { rateLimit } from '../../http/rate-limit.js';
import { location } from '../../http/schemas.js';
import { getAccount, login, registerAccount } from './service.js';

const credentials = {
  email: z.email().max(254),
  password: z.string().min(8).max(128),
};
const profile = { name: z.string().trim().min(1).max(100), ...credentials };

const registerBody = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), ...profile }),
  z.object({ role: z.literal('rider'), ...profile }),
  z.object({ role: z.literal('restaurant'), ...profile, location }),
]);

const account = z.object({
  id: z.uuid(),
  role: z.enum(userRole.enumValues),
  name: z.string(),
  email: z.string().nullable(),
});
const session = z.object({ token: z.string(), user: account });

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/register',
    {
      onRequest: rateLimit('register', app.config.RATE_LIMIT_LOGIN),
      schema: {
        tags: ['Auth'],
        summary: 'Create a customer, restaurant or rider account',
        body: registerBody,
        response: { 201: session, 400: errorResponse, 409: errorResponse, 429: errorResponse },
      },
    },
    async (request, reply) => {
      const user = await registerAccount(app.db, request.body);
      return reply.status(201).send({ token: await app.tokens.sign(user), user });
    },
  );

  app.post(
    '/login',
    {
      onRequest: rateLimit('login', app.config.RATE_LIMIT_LOGIN),
      schema: {
        tags: ['Auth'],
        summary: 'Get a token for an existing account',
        body: z.object({ email: credentials.email, password: z.string().min(1).max(128) }),
        response: { 200: session, 400: errorResponse, 401: errorResponse, 429: errorResponse },
      },
    },
    async (request) => {
      const user = await login(app.db, request.body.email, request.body.password);
      return { token: await app.tokens.sign(user), user };
    },
  );

  app.get(
    '/me',
    {
      ...requireAuth(),
      schema: {
        tags: ['Auth'],
        summary: 'Show the logged-in account',
        security: [{ bearerAuth: [] }],
        response: { 200: account, 401: errorResponse },
      },
    },
    async (request) => {
      const found = await getAccount(app.db, currentUser(request).id);
      if (!found) throw new AppError(401, 'UNAUTHORIZED', 'This account no longer exists.');
      return found;
    },
  );
};
