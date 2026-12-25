import type { FastifyBaseLogger } from 'fastify';
import { createRedis } from '../../redis.js';

type Listener = (message: string) => void;

/**
 * Shares one Redis subscriber connection between all live streams of this
 * server. A server only receives the orders and riders its own clients watch.
 */
export function createHub(redisUrl: string, log: FastifyBaseLogger) {
  // A connection that subscribes can do nothing else, so it needs its own.
  const subscriber = createRedis(redisUrl);
  const listeners = new Map<string, Set<Listener>>();

  subscriber.on('error', (err) => log.error({ err }, 'Redis subscriber error'));
  subscriber.on('message', (channel: string, message: string) => {
    for (const listener of listeners.get(channel) ?? []) listener(message);
  });

  return {
    /** Resolves once messages are certain to arrive. Returns a way to stop. */
    listen: async (channel: string, listener: Listener): Promise<() => void> => {
      const group = listeners.get(channel) ?? new Set();
      listeners.set(channel, group.add(listener));

      const stop = () => {
        if (!group.delete(listener) || group.size > 0) return;
        listeners.delete(channel);
        subscriber.unsubscribe(channel).catch((err: unknown) => {
          log.warn({ err, channel }, 'Could not unsubscribe');
        });
      };
      try {
        await subscriber.subscribe(channel);
      } catch (err) {
        stop();
        throw err;
      }
      return stop;
    },
    close: () => subscriber.disconnect(),
  };
}

export type Hub = ReturnType<typeof createHub>;
