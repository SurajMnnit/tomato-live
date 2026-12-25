import { afterAll, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { testConfig } from './test-config.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp(testConfig());
});

afterAll(() => app.close());

const request = {
  method: 'POST' as const,
  url: '/api/eval/actors',
  payload: {
    riders: 100,
    restaurants: 5,
    customers: 300,
    near: { lat: 12.97, lng: 77.59 },
    rider_capacity: 3,
  },
};

test('creates the requested actors with working tokens', async () => {
  const response = await app.inject(request);
  expect(response.statusCode).toBe(200);

  const { riders, restaurants, customers } = response.json();
  expect([riders.length, restaurants.length, customers.length]).toEqual([100, 5, 300]);
  expect(riders[0]).toEqual({ id: expect.any(String), token: expect.any(String), capacity: 3 });
  expect(customers[0]).toEqual({ id: expect.any(String), token: expect.any(String) });

  for (const [actor, role] of [
    [riders[99], 'rider'],
    [restaurants[4], 'restaurant'],
    [customers[299], 'customer'],
  ]) {
    const me = await app.inject({
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${actor.token}` },
    });
    expect(me.json()).toMatchObject({ id: actor.id, role });
  }
});

test('capacity is 2 when it is not given', async () => {
  const { rider_capacity: _, ...payload } = request.payload;
  const response = await app.inject({ ...request, payload: { ...payload, riders: 1 } });
  expect(response.json().riders[0].capacity).toBe(2);
});

test('the route does not exist when the setting is off', async () => {
  const closed = await buildApp(testConfig({ EVAL_ROUTES_ENABLED: false }));
  try {
    expect((await closed.inject(request)).statusCode).toBe(404);
  } finally {
    await closed.close();
  }
});
