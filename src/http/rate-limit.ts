import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

const WINDOW_SECONDS = 60;

// One step, so a counter can never be left without an end.
const COUNT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return { count, redis.call('TTL', KEYS[1]) }
`;

/**
 * Allows a number of requests a minute for each person, or for each address on
 * routes without a login. The count is in Redis, so all servers share it.
 */
export function rateLimit(name: string, perMinute: number) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const who = request.user?.id ?? request.ip;
    const key = `limit:${name}:${who}`;
    let count: number;
    let secondsLeft: number;
    try {
      [count, secondsLeft] = (await request.server.redis.eval(COUNT, 1, key, WINDOW_SECONDS)) as [
        number,
        number,
      ];
    } catch (err) {
      // Taking orders matters more than counting them.
      request.log.warn({ err }, 'Rate limit skipped');
      return;
    }

    reply.header('RateLimit-Limit', perMinute);
    reply.header('RateLimit-Remaining', Math.max(0, perMinute - count));
    reply.header('RateLimit-Reset', secondsLeft);
    if (count > perMinute) {
      reply.header('Retry-After', secondsLeft);
      throw new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${secondsLeft} seconds.`);
    }
  };
}
