import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../src/app.js';
import { requireAuth } from '../src/http/auth.js';
import { ensureAdmin } from '../src/modules/auth/service.js';
import { testConfig } from './test-config.js';

const config = testConfig();
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp(config);
  await app.register(async (routes) => {
    routes.get('/test/riders-only', requireAuth('rider'), async () => ({ ok: true }));
  });
  await app.ready();
});

afterAll(() => app.close());

const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
const get = (url: string, token?: string) =>
  app.inject({ url, headers: token ? { authorization: `Bearer ${token}` } : {} });

const newAccount = (role: string, extra: object = {}) => ({
  role,
  name: 'Asha',
  email: `${randomUUID()}@Example.com`,
  password: 'correct horse',
  ...extra,
});

test.each([
  ['customer', {}],
  ['rider', {}],
  ['restaurant', { location: { lat: 12.97, lng: 77.59 } }],
])('a %s can register, log in and see their account', async (role, extra) => {
  const body = newAccount(role, extra);
  const registered = await post('/api/auth/register', body);
  expect(registered.statusCode).toBe(201);
  expect(registered.body).not.toContain('hash');

  // Emails are matched without regard to capital letters.
  const loggedIn = await post('/api/auth/login', {
    email: body.email.toLowerCase(),
    password: body.password,
  });
  expect(loggedIn.statusCode).toBe(200);

  const me = await get('/api/auth/me', loggedIn.json().token);
  expect(me.json()).toMatchObject({ id: registered.json().user.id, role });
});

test('the same email cannot register twice, even at the same moment', async () => {
  const body = newAccount('customer');
  const responses = await Promise.all([1, 2, 3].map(() => post('/api/auth/register', body)));
  expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
});

test('nobody can register as an admin', async () => {
  const response = await post('/api/auth/register', newAccount('admin'));
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('VALIDATION_ERROR');
});

test('a restaurant must give its location', async () => {
  const response = await post('/api/auth/register', newAccount('restaurant'));
  expect(response.statusCode).toBe(400);
  expect(response.json().error.details[0].path).toBe('body.location');
});

test('the admin account is created once and can log in', async () => {
  const email = `${randomUUID()}@example.com`;
  await ensureAdmin(app.db, email, 'first password');
  await ensureAdmin(app.db, email, 'second password');

  const response = await post('/api/auth/login', { email, password: 'first password' });
  expect(response.json().user.role).toBe('admin');
});

test('a wrong password and an unknown email give the same answer', async () => {
  const body = newAccount('customer');
  await post('/api/auth/register', body);
  const wrong = await post('/api/auth/login', { email: body.email, password: 'wrong password' });
  const unknown = await post('/api/auth/login', { email: 'no@example.com', password: 'whatever1' });
  for (const response of [wrong, unknown]) {
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('INVALID_CREDENTIALS');
  }
});

test('missing, forged and expired tokens are rejected', async () => {
  const sign = (secret: string, expires: string) =>
    new SignJWT({ role: 'rider' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(randomUUID())
      .setExpirationTime(expires)
      .sign(new TextEncoder().encode(secret));

  const tokens = [
    undefined,
    'nonsense',
    await sign('another-secret-that-is-long-enough-123', '1h'),
    await sign(config.JWT_SECRET, '-1h'),
  ];
  for (const token of tokens) {
    const response = await get('/test/riders-only', token);
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('UNAUTHORIZED');
  }
});

test('a route for one role rejects the others', async () => {
  const customer = await app.tokens.sign({ id: randomUUID(), role: 'customer' });
  const rider = await app.tokens.sign({ id: randomUUID(), role: 'rider' });
  expect((await get('/test/riders-only', customer)).json().error.code).toBe('FORBIDDEN');
  expect((await get('/test/riders-only', rider)).statusCode).toBe(200);
});
