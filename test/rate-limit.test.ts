import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { buildApp } from '../src/app.js';
import { testConfig } from './test-config.js';

test('stops one person after their limit, but not the next person', async () => {
  const app = await buildApp(testConfig({ RATE_LIMIT_SUPPORT: 3 }));
  try {
    const ask = (token: string) =>
      app.inject({
        method: 'POST',
        url: '/api/support/ask',
        headers: { authorization: `Bearer ${token}` },
        payload: { question: 'where is my order?' },
      });
    const [busy, calm] = await Promise.all(
      [1, 2].map(() => app.tokens.sign({ id: randomUUID(), role: 'customer' })),
    );

    const responses = await Promise.all(Array.from({ length: 5 }, () => ask(busy!)));
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 429, 429]);
    const refused = responses.find((r) => r.statusCode === 429)!;
    expect(refused.json().error.code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect((await ask(calm!)).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});

test('stops password guessing from one address', async () => {
  const app = await buildApp(testConfig({ RATE_LIMIT_LOGIN: 2, TRUST_PROXY_HOPS: 1 }));
  try {
    const address = `10.0.0.${Math.floor(Math.random() * 250)}, ${randomUUID()}`;
    const guess = () =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': address },
        payload: { email: 'someone@example.com', password: 'guess' },
      });
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await guess()).statusCode);
    expect(statuses).toEqual([401, 401, 429]);
  } finally {
    await app.close();
  }
});
