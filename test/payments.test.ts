import { createHmac, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../src/app.js';
import { orderEvents, paymentEvents } from '../src/db/schema.js';
import { testConfig } from './test-config.js';

const SECRET = 'whsec_aiopen_r2_test';
const now = () => Math.floor(Date.now() / 1000);

let app: FastifyInstance;
let customer: { id: string; token: string };
let otherCustomer: { id: string; token: string };
let restaurant: { id: string; token: string };

beforeAll(async () => {
  app = await buildApp(testConfig({ PAYMENT_WEBHOOK_SECRET: SECRET }));
  const response = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { restaurants: 1, customers: 2, near: { lat: 12.97, lng: 77.59 } },
  });
  [customer, otherCustomer] = response.json().customers;
  [restaurant] = response.json().restaurants;
});

afterAll(() => app.close());

const auth = (actor: { token: string }) => ({ authorization: `Bearer ${actor.token}` });

async function newOrder(): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...auth(customer), 'idempotency-key': randomUUID() },
    payload: {
      restaurant_id: restaurant.id,
      items: [{ name: 'Thali', quantity: 1, price: 249.5 }],
      drop: { lat: 12.98, lng: 77.6 },
    },
  });
  return response.json().id;
}

const read = async (id: string) =>
  (await app.inject({ url: `/api/orders/${id}`, headers: auth(customer) })).json();

const move = (id: string, actor: { token: string }, status: string) =>
  app.inject({
    method: 'POST',
    url: `/api/orders/${id}/status`,
    headers: auth(actor),
    payload: { status },
  });

const event = (orderId: string, amount = 249.5, id = `evt_${randomUUID()}`) =>
  JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });

/** Written out from the brief, separately from the code it checks. */
function signature(body: string, t = now(), secret = SECRET): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

const send = (payload: string, header: string | undefined = signature(payload)) =>
  app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'content-type': 'application/json', ...(header && { 'x-signature': header }) },
    payload,
  });

test('a signed payment accepts the order', async () => {
  const id = await newOrder();
  const response = await send(event(id));
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ received: true, result: 'processed' });
  expect(await read(id)).toMatchObject({ status: 'ACCEPTED', payment_status: 'SUCCEEDED' });
});

test('the signature is checked against the exact bytes, whatever their spacing', async () => {
  const id = await newOrder();
  const spaced = JSON.stringify(JSON.parse(event(id)), null, 4);
  expect((await send(spaced)).statusCode).toBe(200);
});

test('forged and outdated webhooks are refused and change nothing', async () => {
  const id = await newOrder();
  const body = event(id);
  const cheaper = event(id, 1);

  const headers = {
    missing: '',
    nonsense: 'hello',
    'wrong secret': signature(body, now(), 'another-secret-entirely'),
    'signature of another body': signature(cheaper),
    'ten minutes old': signature(body, now() - 600),
    'ten minutes ahead': signature(body, now() + 600),
    'new time on an old signature': signature(body, now() - 600).replace(/t=\d+/, `t=${now()}`),
  };
  for (const [name, header] of Object.entries(headers)) {
    const response = await send(body, header);
    expect(response.statusCode, name).toBe(401);
    expect(response.json().error.code).toBe('INVALID_SIGNATURE');
  }
  expect(await read(id)).toMatchObject({ status: 'PLACED', payment_status: 'PENDING' });
});

test('the same event sent 10 times at once is processed once', async () => {
  const id = await newOrder();
  const body = event(id);
  const responses = await Promise.all(Array.from({ length: 10 }, () => send(body)));

  expect(responses.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
  const results = responses.map((r) => r.json().result);
  expect(results.filter((result) => result === 'processed')).toHaveLength(1);
  expect(results.filter((result) => result === 'duplicate')).toHaveLength(9);

  expect(await app.db.$count(paymentEvents, eq(paymentEvents.orderId, id))).toBe(1);
  // One row for PLACED and one for ACCEPTED.
  expect(await app.db.$count(orderEvents, eq(orderEvents.orderId, id))).toBe(2);
});

test('a repeated event does not pull a later order back', async () => {
  const id = await newOrder();
  const body = event(id);
  await send(body);
  await move(id, restaurant, 'READY');
  expect((await send(body)).json().result).toBe('duplicate');
  await send(event(id));
  expect((await read(id)).status).toBe('READY');
});

test('a wrong amount is refused, and the right one still works afterwards', async () => {
  const id = await newOrder();
  const eventId = `evt_${randomUUID()}`;
  const wrong = await send(event(id, 1, eventId));
  expect(wrong.statusCode).toBe(409);
  expect(wrong.json().error.code).toBe('AMOUNT_MISMATCH');
  expect((await read(id)).status).toBe('PLACED');

  expect((await send(event(id, 249.5, eventId))).json().result).toBe('processed');
});

test('paying for a cancelled order does not bring it back', async () => {
  const id = await newOrder();
  await move(id, customer, 'CANCELLED');
  expect((await send(event(id))).statusCode).toBe(200);
  expect(await read(id)).toMatchObject({ status: 'CANCELLED', payment_status: 'SUCCEEDED' });
});

test('other events, unknown orders and bad bodies are handled', async () => {
  const id = await newOrder();
  const failed = event(id).replace('payment.succeeded', 'payment.failed');
  expect((await send(failed)).json().result).toBe('ignored');
  expect((await read(id)).status).toBe('PLACED');

  expect((await send(event(randomUUID()))).statusCode).toBe(404);
  expect((await send('{"id":"evt_1"}')).json().error.code).toBe('VALIDATION_ERROR');
  expect((await send('{"id":')).statusCode).toBe(400);
});

test('a restaurant confirming a paid order changes nothing', async () => {
  const id = await newOrder();
  expect((await move(id, restaurant, 'ACCEPTED')).json().error.code).toBe('PAYMENT_REQUIRED');
  await send(event(id));
  const confirmed = await move(id, restaurant, 'ACCEPTED');
  expect(confirmed.statusCode).toBe(200);
  expect(confirmed.json().status).toBe('ACCEPTED');
  expect((await move(id, customer, 'ACCEPTED')).statusCode).toBe(409);
});

test('the mock provider pays only for your own order', async () => {
  const id = await newOrder();
  const pay = (actor: { token: string }) =>
    app.inject({
      method: 'POST',
      url: '/api/payments/mock',
      headers: auth(actor),
      payload: { order_id: id },
    });
  expect((await pay(otherCustomer)).statusCode).toBe(403);
  expect((await pay(customer)).json()).toEqual({ received: true, result: 'processed' });
  expect((await read(id)).status).toBe('ACCEPTED');
});
