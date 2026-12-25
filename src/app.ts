import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type { Config } from './config.js';
import { createDatabase, type Database } from './db/client.js';
import { registerDocs } from './http/docs.js';
import { registerErrorHandling } from './http/errors.js';
import { healthRoutes } from './modules/health/routes.js';
import { createRedis } from './redis.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    db: Database;
    redis: Redis;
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
  app.addHook('onClose', async () => {
    redis.disconnect();
    await pool.end();
  });

  registerErrorHandling(app);
  await registerDocs(app);
  await app.register(healthRoutes);

  return app;
}
