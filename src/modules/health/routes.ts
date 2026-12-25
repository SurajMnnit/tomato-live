import { sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

const CHECK_TIMEOUT_MS = 2_000;

const checkState = z.enum(['up', 'down']);
const healthResponse = z
  .object({
    status: z.enum(['ok', 'unavailable']),
    checks: z.object({ database: checkState, redis: checkState }),
  })
  .meta({ id: 'Health' });

export const healthRoutes: FastifyPluginAsyncZod = async (app) => {
  async function check(name: string, probe: Promise<unknown>): Promise<'up' | 'down'> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out')), CHECK_TIMEOUT_MS);
    });
    try {
      await Promise.race([probe, timeout]);
      return 'up';
    } catch (err) {
      app.log.warn({ err }, `Health check failed: ${name}`);
      return 'down';
    } finally {
      clearTimeout(timer);
    }
  }

  app.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Check that the API can reach Postgres and Redis',
        response: { 200: healthResponse, 503: healthResponse },
      },
    },
    async (_request, reply) => {
      const [database, redis] = await Promise.all([
        check('database', app.db.execute(sql`SELECT 1`)),
        check('redis', app.redis.ping()),
      ]);
      const healthy = database === 'up' && redis === 'up';
      return reply
        .status(healthy ? 200 : 503)
        .send({ status: healthy ? 'ok' : 'unavailable', checks: { database, redis } });
    },
  );
};
