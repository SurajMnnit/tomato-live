import { type Config, loadConfig } from '../src/config.js';

/** Same servers as development, but a separate database ending in _test. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  const config = loadConfig();
  const url = new URL(config.DATABASE_URL);
  url.pathname = `${url.pathname}_test`;
  return {
    ...config,
    LOG_LEVEL: 'silent',
    EVAL_ROUTES_ENABLED: true,
    DATABASE_URL: url.toString(),
    ...overrides,
  };
}
