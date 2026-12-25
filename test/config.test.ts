import { expect, test } from 'vitest';
import { parseConfig } from '../src/config.js';

const valid = {
  DATABASE_URL: 'postgres://user:secret@localhost:5543/tomato',
  REDIS_URL: 'redis://localhost:6390',
  JWT_SECRET: 'x'.repeat(32),
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
};

test('fills in defaults', () => {
  expect(parseConfig(valid)).toMatchObject({ PORT: 3000, LOG_LEVEL: 'info', EVAL_ROUTES_ENABLED: false });
});

test('names the bad setting without printing its value', () => {
  const parse = () => parseConfig({ ...valid, DATABASE_URL: 'mysql://user:secret@localhost/x' });
  expect(parse).toThrow(/DATABASE_URL/);
  expect(parse).not.toThrow(/secret/);
});
