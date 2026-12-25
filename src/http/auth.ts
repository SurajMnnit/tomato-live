import type { FastifyInstance, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { type AuthUser, type Role, createTokens } from '../modules/auth/tokens.js';
import { AppError } from './errors.js';

declare module 'fastify' {
  interface FastifyInstance {
    tokens: ReturnType<typeof createTokens>;
  }
  interface FastifyRequest {
    user: AuthUser | null;
  }
}

export function registerAuth(app: FastifyInstance): void {
  app.decorate('tokens', createTokens(app.config.JWT_SECRET));
  app.decorateRequest('user', null);
}

/**
 * Route options that require a login and, if roles are given, one of them.
 * It runs before validation, so strangers learn nothing about the request body.
 */
export function requireAuth(...roles: Role[]): { onRequest: onRequestAsyncHookHandler } {
  return {
    onRequest: async (request) => {
      const user = await authenticate(request, bearerToken(request));
      if (roles.length > 0 && !roles.includes(user.role)) {
        throw new AppError(403, 'FORBIDDEN', `This needs the role: ${roles.join(' or ')}.`);
      }
    },
  };
}

/** Like requireAuth, but also takes ?token=, for browsers opening an EventSource. */
export function requireStreamAuth(): { onRequest: onRequestAsyncHookHandler } {
  return {
    onRequest: async (request) => {
      const { token } = request.query as { token?: unknown };
      const fromQuery = typeof token === 'string' ? token : undefined;
      await authenticate(request, bearerToken(request) ?? fromQuery);
    },
  };
}

function bearerToken(request: FastifyRequest): string | undefined {
  const [scheme, token] = (request.headers.authorization ?? '').split(' ');
  return scheme?.toLowerCase() === 'bearer' ? token : undefined;
}

async function authenticate(request: FastifyRequest, token?: string): Promise<AuthUser> {
  if (!token) {
    throw new AppError(401, 'UNAUTHORIZED', 'Send a token as "Authorization: Bearer <token>".');
  }
  const user = await request.server.tokens.verify(token);
  if (!user) throw new AppError(401, 'UNAUTHORIZED', 'The token is invalid or has expired.');
  request.user = user;
  return user;
}

/** The logged-in user, on a route that uses requireAuth. */
export function currentUser(request: FastifyRequest): AuthUser {
  if (!request.user) throw new Error('currentUser was used on a route without requireAuth');
  return request.user;
}
