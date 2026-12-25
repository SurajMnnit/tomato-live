import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../src/app.js';
import { findNearestRiders, getPosition, saveLocation } from '../src/modules/riders/locations.js';
import { testConfig } from './test-config.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp(testConfig());
  await app.ready();
});

afterAll(() => app.close());

/** A random spot in the southern ocean, so riders of other tests are far away. */
const emptySpot = () => ({ lat: -60 + Math.random() * 20, lng: -170 + Math.random() * 340 });

/** 0.01 degrees of latitude is about 1.1 km. */
const north = (point: { lat: number; lng: number }, degrees: number) => ({
  lat: point.lat + degrees,
  lng: point.lng,
});

async function addRider(): Promise<{ id: string; token: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders: 1, near: { lat: 12.97, lng: 77.59 } },
  });
  return response.json().riders[0];
}

const ping = (id: string, token: string, payload: object) =>
  app.inject({
    method: 'POST',
    url: `/api/riders/${id}/location`,
    headers: { authorization: `Bearer ${token}` },
    payload,
  });

const read = (url: string, token: string) =>
  app.inject({ url, headers: { authorization: `Bearer ${token}` } });

test('a ping puts a rider online at that exact position', async () => {
  const { id, token } = await addRider();
  expect((await read(`/api/riders/${id}`, token)).json()).toEqual({
    id,
    capacity: 2,
    active_orders: 0,
    online: false,
    location: null,
  });

  const point = { lat: 12.971234, lng: 77.594321 };
  const response = await ping(id, token, point);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ rider_id: id, ...point, online: true });
  expect((await read(`/api/riders/${id}`, token)).json()).toMatchObject({
    online: true,
    location: point,
  });
});

test('pings are checked, and a rider can only move themselves', async () => {
  const { id, token } = await addRider();
  const point = { lat: 12.97, lng: 77.59 };

  for (const bad of [{}, { lat: 12 }, { lat: '12', lng: 77 }, { lat: 91, lng: 0 }, { lat: 0, lng: 181 }]) {
    expect((await ping(id, token, bad)).statusCode).toBe(400);
  }
  expect((await ping(randomUUID(), token, point)).statusCode).toBe(403);

  const customer = await app.tokens.sign({ id, role: 'customer' });
  expect((await ping(id, customer, point)).statusCode).toBe(403);
});

test('finds riders in the radius, nearest first', async () => {
  const spot = emptySpot();
  const [near, middle, far] = [randomUUID(), randomUUID(), randomUUID()];
  await saveLocation(app.redis, far, north(spot, 0.1));
  await saveLocation(app.redis, middle, north(spot, 0.02));
  await saveLocation(app.redis, near, north(spot, 0.01));

  const found = await findNearestRiders(app.redis, spot, 5, 10);
  expect(found.map((rider) => rider.id)).toEqual([near, middle]);
  expect(found[0]?.distanceKm).toBeCloseTo(1.11, 1);

  expect(await findNearestRiders(app.redis, spot, 5, 1)).toHaveLength(1);
  expect(await findNearestRiders(app.redis, spot, 20, 10)).toHaveLength(3);

  const restaurant = await app.tokens.sign({ id: randomUUID(), role: 'restaurant' });
  const response = await read(`/api/riders/nearby?lat=${spot.lat}&lng=${spot.lng}`, restaurant);
  expect(response.json().riders.map((rider: { id: string }) => rider.id)).toEqual([near, middle]);
});

test('a new ping replaces the old position', async () => {
  const spot = emptySpot();
  const id = randomUUID();
  await saveLocation(app.redis, id, spot);
  await saveLocation(app.redis, id, north(spot, 1));
  expect(await findNearestRiders(app.redis, spot, 5, 10)).toEqual([]);
});

test('a rider silent for 60 seconds goes offline, and a ping brings them back', async () => {
  const spot = emptySpot();
  const now = Date.now();
  const [silent, active] = [randomUUID(), randomUUID()];
  await saveLocation(app.redis, silent, spot, now - 60_000);
  await saveLocation(app.redis, active, spot, now - 59_000);

  expect((await findNearestRiders(app.redis, spot, 5, 10, now)).map((r) => r.id)).toEqual([active]);
  expect(await getPosition(app.redis, silent, now)).toMatchObject({ ...spot, online: false });
  expect(await getPosition(app.redis, active, now)).toMatchObject({ online: true });

  await saveLocation(app.redis, silent, spot, now);
  expect(await findNearestRiders(app.redis, spot, 5, 10, now)).toHaveLength(2);
});
