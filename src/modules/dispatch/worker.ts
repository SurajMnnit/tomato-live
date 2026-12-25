import { Worker } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import { type DispatchJob, QUEUE_NAME } from './queue.js';
import { dispatchOrder, findDueOrders } from './service.js';

const JOBS_AT_ONCE = 5;
const SWEEP_EVERY_MS = 1_000;
const SWEEP_LIMIT = 500;

/**
 * Runs the dispatcher next to the API. Any number of processes may run it.
 *
 * Jobs make a READY order move at once. The sweep queues orders that are due:
 * an offer ran out, no rider was free last time, or a job was lost in a crash.
 */
export function startDispatchWorker(app: FastifyInstance): void {
  const { config, db, redis, log, dispatchQueue } = app;
  const settings = {
    radiusKm: config.DISPATCH_RADIUS_KM,
    offerSeconds: config.OFFER_TIMEOUT_SECONDS,
  };

  const worker = new Worker<DispatchJob>(
    QUEUE_NAME,
    async ({ data: { orderId } }) => {
      const result = await dispatchOrder(db, redis, orderId, settings);
      log.debug({ orderId, result }, 'Dispatched');
    },
    {
      connection: { url: config.REDIS_URL, maxRetriesPerRequest: null },
      concurrency: JOBS_AT_ONCE,
    },
  );
  worker.on('error', (err) => log.error({ err }, 'Dispatch worker error'));
  // The order is still due in Postgres, so the next sweep tries it again.
  worker.on('failed', (job, err) => log.error({ err, orderId: job?.data.orderId }, 'Dispatch failed'));

  let sweeping: Promise<void> | null = null;
  const sweep = async () => {
    try {
      const due = await findDueOrders(db, SWEEP_LIMIT);
      await Promise.all(due.map((orderId) => dispatchQueue.add(orderId)));
    } catch (err) {
      log.error({ err }, 'Dispatch sweep failed');
    }
  };
  const timer = setInterval(() => {
    // Skips a turn when the last sweep is still busy.
    sweeping ??= sweep().finally(() => {
      sweeping = null;
    });
  }, SWEEP_EVERY_MS);

  // Hooks added later run first, so this finishes before the connections close.
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await sweeping;
    await worker.close();
  });
}
