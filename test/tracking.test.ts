import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { buildApp } from '../src/app.js';
import { offers, orders } from '../src/db/schema.js';
import { distanceKm, etaSeconds } from '../src/modules/tracking/eta.js';
import { testConfig } from './test-config.js';

type Actor = { id: string; token: string };
type Update = {
  type: string;
  status: string;
  rider: { id: string; location: { lat: number; lng: number } | null; online: boolean } | null;
  eta_seconds: number | null;
  eta_at: string | null;
};

describe('ETA', () => {
  const pickup = { lat: 12.97, lng: 77.59 };
  const drop = { lat: 13.0, lng: 77.59 };
  const base = { since: new Date(), pickup, drop, rider: null };

  test('measures distance', () => {
    expect(distanceKm(pickup, drop)).toBeCloseTo(3.34, 2);
    expect(distanceKm(pickup, pickup)).toBe(0);
  });

  test('gets shorter with every step of the order', () => {
    const steps = [
      etaSeconds({ ...base, status: 'PLACED' }),
      etaSeconds({ ...base, status: 'ACCEPTED', since: new Date(Date.now() - 5 * 60_000) }),
      etaSeconds({ ...base, status: 'READY' }),
      etaSeconds({ ...base, status: 'PICKED_UP', rider: { lat: 12.98, lng: 77.59 } }),
      etaSeconds({ ...base, status: 'PICKED_UP', rider: { lat: 12.995, lng: 77.59 } }),
    ] as number[];
    expect(steps).toEqual([...steps].sort((a, b) => b - a));
    expect(new Set(steps).size).toBe(steps.length);
    // 3.34 km at 20 km/h with detours is 13 minutes, plus 20 for the rest.
    expect(steps[0]! / 60).toBeCloseTo(33, 0);
  });

  test('is empty once the order is finished', () => {
    expect(etaSeconds({ ...base, status: 'DELIVERED' })).toBeNull();
    expect(etaSeconds({ ...base, status: 'CANCELLED' })).toBeNull();
  });
});

describe('live stream', () => {
  // The customer watches the first server. Everything else happens on the second.
  let watching: FastifyInstance;
  let acting: FastifyInstance;
  let baseUrl: string;

  beforeAll(async () => {
    watching = await buildApp(testConfig());
    acting = await buildApp(testConfig());
    await watching.listen({ host: '127.0.0.1', port: 0 });
    baseUrl = `http://127.0.0.1:${(watching.server.address() as AddressInfo).port}`;
  });
  afterAll(() => Promise.all([watching.close(), acting.close()]));

  const post = async (url: string, actor: Actor | null, payload: object, headers = {}) => {
    const response = await acting.inject({
      method: 'POST',
      url,
      headers: { ...(actor && { authorization: `Bearer ${actor.token}` }), ...headers },
      payload,
    });
    expect(response.statusCode, response.body).toBeLessThan(300);
    return response.json();
  };

  async function newOrder() {
    const near = { lat: 12.97, lng: 77.59 };
    const actors = await post('/api/eval/actors', null, {
      riders: 1,
      restaurants: 1,
      customers: 2,
      near,
    });
    const [customer, stranger] = actors.customers as [Actor, Actor];
    const [restaurant] = actors.restaurants as [Actor];
    const [rider] = actors.riders as [Actor];
    const { id } = await post(
      '/api/orders',
      customer,
      {
        restaurant_id: restaurant.id,
        items: [{ name: 'Thali', price: 100 }],
        drop: { lat: 13.0, lng: 77.59 },
      },
      { 'idempotency-key': randomUUID() },
    );
    return { id: id as string, customer, stranger, restaurant, rider };
  }

  /** Opens a stream and hands out its events one by one. */
  async function follow(orderId: string, actor: Actor, inQuery = false) {
    const abort = new AbortController();
    const url = `${baseUrl}/api/orders/${orderId}/track`;
    const response = await fetch(inQuery ? `${url}?token=${actor.token}` : url, {
      headers: inQuery ? {} : { authorization: `Bearer ${actor.token}` },
      signal: abort.signal,
    });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    const next = async (): Promise<Update | null> => {
      while (!buffer.includes('\n\n')) {
        const { value, done } = await reader.read();
        if (done) return null;
        buffer += value;
      }
      const end = buffer.indexOf('\n\n');
      const [event, data] = buffer.slice(0, end).split('\n');
      buffer = buffer.slice(end + 2);
      const update = JSON.parse(data!.replace('data: ', ''));
      expect(event).toBe(`event: ${update.type}`);
      return update;
    };
    return { response, next, stop: () => abort.abort() };
  }

  test('a customer sees every status, the rider moving, and the ETA falling', async () => {
    const { id, customer, restaurant, rider } = await newOrder();
    const stream = await follow(id, customer);
    expect(stream.response.headers.get('content-type')).toContain('text/event-stream');
    expect(await stream.next()).toMatchObject({ type: 'snapshot', status: 'PLACED', rider: null });

    await post('/api/payments/mock', customer, { order_id: id });
    expect(await stream.next()).toMatchObject({ type: 'status', status: 'ACCEPTED' });

    await post(`/api/orders/${id}/status`, restaurant, { status: 'READY' });
    expect(await stream.next()).toMatchObject({ type: 'status', status: 'READY' });

    await post(`/api/riders/${rider.id}/location`, rider, { lat: 12.96, lng: 77.59 });
    const [offer] = await acting.db
      .insert(offers)
      .values({ orderId: id, riderId: rider.id, expiresAt: new Date(Date.now() + 30_000) })
      .returning();
    await post(`/api/riders/${rider.id}/offers/${offer!.id}/accept`, rider, {});
    expect(await stream.next()).toMatchObject({
      type: 'status',
      status: 'READY',
      rider: { id: rider.id, location: { lat: 12.96, lng: 77.59 }, online: true },
    });

    await post(`/api/orders/${id}/status`, rider, { status: 'PICKED_UP' });
    expect(await stream.next()).toMatchObject({ type: 'status', status: 'PICKED_UP' });

    const etas: number[] = [];
    for (const lat of [12.97, 12.98, 12.99, 13.0]) {
      await post(`/api/riders/${rider.id}/location`, rider, { lat, lng: 77.59 });
      const update = await stream.next();
      expect(update).toMatchObject({
        type: 'location',
        status: 'PICKED_UP',
        rider: { location: { lat, lng: 77.59 } },
      });
      etas.push(update!.eta_seconds!);
    }
    expect(etas).toEqual([...etas].sort((a, b) => b - a));
    // At the door, only the handover is left.
    expect(etas.at(-1)).toBe(120);

    await post(`/api/orders/${id}/status`, rider, { status: 'DELIVERED' });
    expect(await stream.next()).toMatchObject({
      type: 'status',
      status: 'DELIVERED',
      eta_seconds: null,
      eta_at: null,
    });
    expect(await stream.next(), 'the stream should end').toBeNull();
  });

  test('only the people on the order can follow it', async () => {
    const { id, customer, stranger } = await newOrder();
    const status = async (actor: Actor, orderId = id) => {
      const { response, stop } = await follow(orderId, actor);
      stop();
      return response.status;
    };
    expect(await status(stranger)).toBe(403);
    expect(await status({ id: '', token: 'nonsense' })).toBe(401);
    expect(await status(customer, randomUUID())).toBe(404);
    expect((await fetch(`${baseUrl}/api/orders/${id}/track`)).status).toBe(401);
  });

  test('a browser can send the token in the address', async () => {
    const { id, customer } = await newOrder();
    const stream = await follow(id, customer, true);
    expect(await stream.next()).toMatchObject({ type: 'snapshot', status: 'PLACED' });
    stream.stop();
  });

  test('a finished order sends one snapshot and ends', async () => {
    const { id, customer } = await newOrder();
    await acting.db.update(orders).set({ status: 'CANCELLED' }).where(eq(orders.id, id));
    const stream = await follow(id, customer);
    expect(await stream.next()).toMatchObject({ type: 'snapshot', status: 'CANCELLED' });
    expect(await stream.next()).toBeNull();
  });

  test('two people can follow one order, and one leaving does not affect the other', async () => {
    const { id, customer, restaurant } = await newOrder();
    const first = await follow(id, customer);
    const second = await follow(id, restaurant);
    await Promise.all([first.next(), second.next()]);
    first.stop();
    await post('/api/payments/mock', customer, { order_id: id });
    expect(await second.next()).toMatchObject({ status: 'ACCEPTED' });
    second.stop();
  });

  test('the server can shut down while someone is following', async () => {
    const { id, customer } = await newOrder();
    const server = await buildApp(testConfig());
    await server.listen({ host: '127.0.0.1', port: 0 });
    const { port } = server.server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/orders/${id}/track`, {
      headers: { authorization: `Bearer ${customer.token}` },
    });
    await server.close();
    expect(await response.text()).toContain('event: snapshot');
  });
});
