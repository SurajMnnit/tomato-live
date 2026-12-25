import { Queue } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';

export const QUEUE_NAME = 'dispatch';
export type DispatchJob = { orderId: string };

/** The queue of orders that need a rider. The worker is the only consumer. */
export function createDispatchQueue(redisUrl: string, log: FastifyBaseLogger) {
  const queue = new Queue<DispatchJob>(QUEUE_NAME, {
    // Fails fast when Redis is down, so a request never waits for the queue.
    connection: { url: redisUrl, maxRetriesPerRequest: 1, enableOfflineQueue: false },
    defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
  });
  queue.on('error', (err) => log.error({ err }, 'Dispatch queue error'));

  return {
    /**
     * Asks the worker to look at an order. The order id is the job id, so an
     * order waits in the queue at most once. Losing a job is safe: the worker
     * also finds due orders in Postgres by itself.
     */
    add: async (orderId: string): Promise<void> => {
      try {
        await queue.add('dispatch', { orderId }, { jobId: orderId });
      } catch (err) {
        log.error({ err, orderId }, 'Could not queue the order. The worker will find it.');
      }
    },
    close: () => queue.close(),
  };
}

export type DispatchQueue = ReturnType<typeof createDispatchQueue>;
