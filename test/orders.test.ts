import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../src/app.js';
import { orderEvents, orderStatus, orders, riders } from '../src/db/schema.js';
import { rolesAllowedToMove } from '../src/modules/orders/status.js';
import { testConfig } from './test-config.js';

type Actor = { id: string; token: string };

let app: FastifyInstance;
let customer: Actor;
let otherCustomer: Actor;
let restaurant: Actor;
let otherRestaurant: Actor;
let rider: Actor;
let admin: Actor;

beforeAll(async () => {
  app = await buildApp(testConfig());
  const response = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders: 1, restaurants: 2, customers: 2, near: { lat: 12.97, lng: 77.59 } },
  });
  const actors = response.json();
  [customer, otherCustomer] = actors.customers;
  [restaurant, otherRestaurant] = actors.restaurants;
  [rider] = actors.riders;
  // Order history points at a real user, so the admin borrows one.
  admin = { id: otherCustomer.id, token: await app.tokens.sign({ id: otherCustomer.id, role: 'admin' }) };
});

afterAll(() => app.close());

const body = () => ({
  restaurant_id: restaurant.id,
  items: [
    { name: 'Masala dosa', quantity: 3, price: 19.99 },
    { name: 'Filter coffee', price: 0.1 },
  ],
  drop: { lat: 12.98, lng: 77.6 },
});

const place = (key: string | undefined, payload: object = body(), actor = customer) =>
  app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: {
      authorization: `Bearer ${actor.token}`,
      ...(key !== undefined && { 'idempotency-key': key }),
    },
    payload,
  });

const move = (id: string, actor: Actor, status: string, reason?: string) =>
  app.inject({
    method: 'POST',
    url: `/api/orders/${id}/status`,
    headers: { authorization: `Bearer ${actor.token}` },
    payload: { status, reason },
  });

const read = (id: string, actor: Actor) =>
  app.inject({ url: `/api/orders/${id}`, headers: { authorization: `Bearer ${actor.token}` } });

async function newOrder(changes: Partial<typeof orders.$inferInsert> = {}): Promise<string> {
  const { id } = (await place(randomUUID())).json();
  if (Object.keys(changes).length > 0) {
    await app.db.update(orders).set(changes).where(eq(orders.id, id));
  }
  return id;
}

test('a customer places an order and the server works out the total', async () => {
  const response = await place(randomUUID());
  expect(response.statusCode).toBe(201);
  expect(response.json()).toMatchObject({
    status: 'PLACED',
    total: 60.07,
    payment_status: 'PENDING',
    customer_id: customer.id,
    restaurant_id: restaurant.id,
    rider_id: null,
    drop: { lat: 12.98, lng: 77.6 },
  });
  expect((await read(response.json().id, customer)).json()).toEqual(response.json());
});

test('repeating a request with the same key returns the first order', async () => {
  const key = randomUUID();
  const first = await place(key);
  const second = await place(key);
  expect(second.statusCode).toBe(201);
  expect(second.json().id).toBe(first.json().id);
  expect(first.headers).not.toHaveProperty('idempotency-replayed');
  expect(second.headers['idempotency-replayed']).toBe('true');
});

test('20 identical requests at the same moment create one order', async () => {
  const key = randomUUID();
  // A customer of its own, so its orders can be counted.
  const response = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { customers: 1, near: { lat: 12.97, lng: 77.59 } },
  });
  const [buyer] = response.json().customers;

  const responses = await Promise.all(Array.from({ length: 20 }, () => place(key, body(), buyer)));
  expect(responses.map((r) => r.statusCode)).toEqual(Array(20).fill(201));
  expect(new Set(responses.map((r) => r.json().id)).size).toBe(1);
  expect(responses.filter((r) => !r.headers['idempotency-replayed'])).toHaveLength(1);
  expect(await app.db.$count(orders, eq(orders.customerId, buyer.id))).toBe(1);
});

test('the same key with a different body is refused', async () => {
  const key = randomUUID();
  await place(key);
  const response = await place(key, { ...body(), drop: { lat: 13, lng: 77 } });
  expect(response.statusCode).toBe(409);
  expect(response.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
});

test('two customers can use the same key', async () => {
  const key = randomUUID();
  const mine = await place(key);
  const theirs = await place(key, body(), otherCustomer);
  expect(theirs.statusCode).toBe(201);
  expect(theirs.json().id).not.toBe(mine.json().id);
});

test('bad orders are refused', async () => {
  const noKey = await place(undefined);
  expect(noKey.statusCode).toBe(400);
  expect(noKey.json().error.details[0].path).toBe('headers.idempotency-key');

  const badBodies = [
    { ...body(), items: [] },
    { ...body(), items: [{ name: 'Tea', quantity: 0, price: 10 }] },
    { ...body(), items: [{ name: 'Tea', quantity: 1, price: -1 }] },
    { ...body(), items: [{ name: 'Tea', quantity: 1, price: 1.005 }] },
    { ...body(), drop: { lat: 91, lng: 0 } },
  ];
  for (const bad of badBodies) expect((await place(randomUUID(), bad)).statusCode).toBe(400);

  const unknown = await place(randomUUID(), { ...body(), restaurant_id: randomUUID() });
  expect(unknown.json().error.code).toBe('RESTAURANT_NOT_FOUND');
  expect((await place(randomUUID(), body(), restaurant)).statusCode).toBe(403);
});

test('only the people on an order can see it', async () => {
  const id = await newOrder();
  expect((await read(id, restaurant)).statusCode).toBe(200);
  expect((await read(id, admin)).statusCode).toBe(200);
  for (const stranger of [otherCustomer, otherRestaurant, rider]) {
    expect((await read(id, stranger)).statusCode).toBe(403);
  }
  expect((await read(randomUUID(), customer)).statusCode).toBe(404);
});

test('an order goes from PLACED to DELIVERED and frees the rider', async () => {
  const id = await newOrder({ paymentStatus: 'SUCCEEDED' });
  expect((await move(id, restaurant, 'ACCEPTED')).json().status).toBe('ACCEPTED');
  expect((await move(id, restaurant, 'READY')).json().status).toBe('READY');
  expect((await move(id, admin, 'PICKED_UP')).json().error.code).toBe('RIDER_REQUIRED');

  await app.db.update(orders).set({ riderId: rider.id }).where(eq(orders.id, id));
  await app.db.update(riders).set({ activeOrders: 1 }).where(eq(riders.userId, rider.id));

  expect((await move(id, rider, 'PICKED_UP')).json().status).toBe('PICKED_UP');
  expect((await move(id, rider, 'DELIVERED')).json().status).toBe('DELIVERED');

  const [after] = await app.db.select().from(riders).where(eq(riders.userId, rider.id));
  expect(after?.activeOrders).toBe(0);

  const history = await app.db
    .select({ to: orderEvents.toStatus })
    .from(orderEvents)
    .where(eq(orderEvents.orderId, id))
    .orderBy(orderEvents.id);
  expect(history.map((event) => event.to)).toEqual([
    'PLACED',
    'ACCEPTED',
    'READY',
    'PICKED_UP',
    'DELIVERED',
  ]);
});

test('every change outside the status rules is refused', async () => {
  const statuses = orderStatus.enumValues;
  let refused = 0;
  for (const from of statuses) {
    const id = await newOrder({ status: from, paymentStatus: 'SUCCEEDED', riderId: rider.id });
    for (const to of statuses) {
      if (rolesAllowedToMove(from, to)) continue;
      if (from === 'ACCEPTED' && to === 'ACCEPTED') continue;
      const response = await move(id, admin, to);
      expect(response.statusCode, `${from} to ${to}`).toBe(409);
      expect(response.json().error.code).toBe('ILLEGAL_TRANSITION');
      refused += 1;
    }
    expect((await read(id, admin)).json().status).toBe(from);
  }
  // 36 pairs, of which 7 are legal and 1 is a harmless repeat.
  expect(refused).toBe(28);
});

test('an unpaid order cannot be accepted', async () => {
  const response = await move(await newOrder(), restaurant, 'ACCEPTED');
  expect(response.statusCode).toBe(409);
  expect(response.json().error.code).toBe('PAYMENT_REQUIRED');
});

test('each role can only make its own changes', async () => {
  const placed = await newOrder({ paymentStatus: 'SUCCEEDED' });
  expect((await move(placed, customer, 'ACCEPTED')).statusCode).toBe(403);
  expect((await move(placed, otherRestaurant, 'ACCEPTED')).statusCode).toBe(403);
  expect((await move(placed, rider, 'CANCELLED')).statusCode).toBe(403);

  const ready = await newOrder({
    status: 'READY',
    paymentStatus: 'SUCCEEDED',
    riderId: rider.id,
  });
  expect((await move(ready, restaurant, 'PICKED_UP')).statusCode).toBe(403);
  expect((await move(ready, customer, 'CANCELLED')).statusCode).toBe(403);
});

test('a customer can cancel early and the reason is kept', async () => {
  const response = await move(await newOrder(), customer, 'CANCELLED', 'Wrong address');
  expect(response.json()).toMatchObject({ status: 'CANCELLED', cancel_reason: 'Wrong address' });
});

test('when two changes arrive at the same moment, only one wins', async () => {
  const id = await newOrder({ status: 'ACCEPTED', paymentStatus: 'SUCCEEDED' });
  const responses = await Promise.all(
    Array.from({ length: 10 }, () => move(id, restaurant, 'READY')),
  );
  expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(1);
  expect(responses.filter((r) => r.statusCode === 409)).toHaveLength(9);
});
