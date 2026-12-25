import { Redis } from 'ioredis';

export function createRedis(url: string): Redis {
  // Fail a command quickly when Redis is down, instead of hanging a request.
  return new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 5_000 });
}
