import type { FastifyInstance } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.js';
import { testConfig } from './test-config.js';

const testRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/test/echo', { schema: { body: z.object({ lat: z.number() }) } }, async (request) => request.body);
  app.get('/test/crash', async () => {
    throw new Error('secret detail');
  });
};

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp(testConfig());
  await app.register(testRoutes);
  await app.ready();
});

afterAll(() => app.close());

test('health reports Postgres and Redis as up', async () => {
  const response = await app.inject('/health');
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: 'ok', checks: { database: 'up', redis: 'up' } });
});

test('health returns 503 when Postgres and Redis cannot be reached', async () => {
  const broken = await buildApp(
    testConfig({ DATABASE_URL: 'postgres://x:x@127.0.0.1:1/x', REDIS_URL: 'redis://127.0.0.1:1' }),
  );
  try {
    const response = await broken.inject('/health');
    expect(response.statusCode).toBe(503);
    expect(response.json().checks).toEqual({ database: 'down', redis: 'down' });
  } finally {
    await broken.close();
  }
});

test('serves the docs page and the OpenAPI file', async () => {
  const page = await app.inject('/docs/');
  expect(page.statusCode).toBe(200);
  expect(page.headers['content-type']).toContain('text/html');

  const spec = (await app.inject('/docs/json')).json();
  expect(spec.openapi).toBe('3.1.0');
  expect(spec.paths['/health'].get.responses).toHaveProperty('503');
});

test('unknown routes use the shared error format', async () => {
  const response = await app.inject('/nope');
  expect(response.statusCode).toBe(404);
  expect(response.json()).toEqual({
    error: { code: 'NOT_FOUND', message: 'No route for GET /nope', request_id: expect.any(String) },
  });
});

test('validation errors name the field that failed', async () => {
  const response = await app.inject({ method: 'POST', url: '/test/echo', payload: { lat: 'x' } });
  expect(response.statusCode).toBe(400);
  expect(response.json().error).toMatchObject({
    code: 'VALIDATION_ERROR',
    details: [{ path: 'body.lat' }],
  });
});

test('broken JSON is a 400 in the shared error format', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/test/echo',
    headers: { 'content-type': 'application/json' },
    payload: '{"lat":',
  });
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('BAD_REQUEST');
});

test('unexpected errors do not leak their cause', async () => {
  const response = await app.inject('/test/crash');
  expect(response.statusCode).toBe(500);
  expect(response.json().error.code).toBe('INTERNAL_ERROR');
  expect(response.body).not.toContain('secret detail');
});
