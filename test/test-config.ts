import { type Config, loadConfig } from '../src/config.js';

/** Same servers as development, but a separate Postgres and Redis database. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  const config = loadConfig();
  const url = new URL(config.DATABASE_URL);
  url.pathname = `${url.pathname}_test`;
  const redisUrl = new URL(config.REDIS_URL);
  redisUrl.pathname = '/1';
  return {
    ...config,
    LOG_LEVEL: 'silent',
    EVAL_ROUTES_ENABLED: true,
    GEMINI_API_KEY: undefined,
    // Tests share one address, so the login limit is out of their way.
    RATE_LIMIT_LOGIN: 10_000,
    // Only the dispatch tests run a worker.
    DISPATCH_WORKER_ENABLED: false,
    DATABASE_URL: url.toString(),
    REDIS_URL: redisUrl.toString(),
    ...overrides,
  };
}
