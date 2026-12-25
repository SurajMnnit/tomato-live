import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type { Config } from './config.js';
import { createDatabase, type Database } from './db/client.js';
import { registerAuth } from './http/auth.js';
import { registerDocs } from './http/docs.js';
import { registerErrorHandling } from './http/errors.js';
import { authRoutes } from './modules/auth/routes.js';
import { createDispatchQueue, type DispatchQueue } from './modules/dispatch/queue.js';
import { offerRoutes } from './modules/dispatch/routes.js';
import { startDispatchWorker } from './modules/dispatch/worker.js';
import { evalRoutes } from './modules/eval/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { createRedis } from './redis.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    db: Database;
    redis: Redis;
    dispatchQueue: DispatchQueue;
  }
}

/** Builds the app without listening, so tests can call it directly. */
export async function buildApp(config: Config): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: config.LOG_LEVEL, redact: ['req.headers.authorization'] },
    genReqId: () => randomUUID(),
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const { pool, db } = createDatabase(config.DATABASE_URL, config.DATABASE_POOL_MAX);
  const redis = createRedis(config.REDIS_URL);
  // Without these listeners a dropped connection would crash the process.
  pool.on('error', (err) => app.log.error({ err }, 'Postgres connection error'));
  redis.on('error', (err) => app.log.error({ err }, 'Redis connection error'));

  app.decorate('config', config);
  app.decorate('db', db);
  app.decorate('redis', redis);
  app.decorate('dispatchQueue', createDispatchQueue(config.REDIS_URL, app.log));
  app.addHook('onClose', async () => {
    await app.dispatchQueue.close();
    redis.disconnect();
    await pool.end();
  });

  registerErrorHandling(app);
  registerAuth(app);
  await registerDocs(app);
  await app.register(healthRoutes);
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(orderRoutes, { prefix: '/api/orders' });
  await app.register(paymentRoutes, { prefix: '/api/payments' });
  await app.register(riderRoutes, { prefix: '/api/riders' });
  await app.register(offerRoutes, { prefix: '/api/riders' });
  if (config.EVAL_ROUTES_ENABLED) await app.register(evalRoutes, { prefix: '/api/eval' });

  if (config.DISPATCH_WORKER_ENABLED) startDispatchWorker(app);

  return app;
}
