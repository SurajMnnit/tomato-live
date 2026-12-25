import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { offers, orders, riders } from '../src/db/schema.js';
import { dispatchOrder } from '../src/modules/dispatch/service.js';
import { testConfig } from './test-config.js';

type Actor = { id: string; token: string };
type Point = { lat: number; lng: number };

/** A random spot in the southern ocean, so riders of other tests are far away. */
const emptySpot = (): Point => ({
  lat: -60 + Math.random() * 20,
  lng: -170 + Math.random() * 340,
});

function client(app: FastifyInstance) {
  const call = (method: 'GET' | 'POST', url: string, actor?: Actor, payload?: object, headers = {}) =>
    app.inject({
      method,
      url,
      headers: { ...(actor && { authorization: `Bearer ${actor.token}` }), ...headers },
      ...(payload && { payload }),
    });

  return {
    actors: async (near: Point, counts: object) =>
      (await call('POST', '/api/eval/actors', undefined, { near, ...counts })).json() as {
        riders: Actor[];
        restaurants: Actor[];
        customers: Actor[];
      },
    ping: (rider: Actor, point: Point) =>
      call('POST', `/api/riders/${rider.id}/location`, rider, point),
    offers: async (rider: Actor) =>
      (await call('GET', `/api/riders/${rider.id}/offers`, rider)).json().offers as {
        offer_id: string;
        order_id: string;
      }[],
    answer: (rider: Actor, offerId: string, answer: 'accept' | 'reject') =>
      call('POST', `/api/riders/${rider.id}/offers/${offerId}/${answer}`, rider),
    move: (actor: Actor, orderId: string, status: string) =>
      call('POST', `/api/orders/${orderId}/status`, actor, { status }),
    order: (actor: Actor, orderId: string) => call('GET', `/api/orders/${orderId}`, actor),
    paidOrder: async (customer: Actor, restaurant: Actor, drop: Point): Promise<string> => {
      const placed = await call(
        'POST',
        '/api/orders',
        customer,
        { restaurant_id: restaurant.id, items: [{ name: 'Thali', price: 100 }], drop },
        { 'idempotency-key': randomUUID() },
      );
      const { id } = placed.json();
      await call('POST', '/api/payments/mock', customer, { order_id: id });
      return id;
    },
  };
}

describe('one step at a time, without the worker', () => {
  let app: FastifyInstance;
  let api: ReturnType<typeof client>;
  const settings = { radiusKm: 10, offerSeconds: 30 };
  const dispatch = (id: string) => dispatchOrder(app.db, app.redis, id, settings);

  beforeAll(async () => {
    app = await buildApp(testConfig());
    api = client(app);
  });
  afterAll(() => app.close());

  /** Riders stand 0, 1.1, 2.2... km north of the spot. */
  async function scene({ riderCount = 2, orderCount = 1, capacity = 2 } = {}) {
    const spot = emptySpot();
    const actors = await api.actors(spot, {
      riders: riderCount,
      restaurants: 1,
      customers: 1,
      rider_capacity: capacity,
    });
    const [restaurant] = actors.restaurants as [Actor];
    const [customer] = actors.customers as [Actor];
    // The restaurant is near the spot, not on it, so put it there exactly.
    const orderIds: string[] = [];
    for (let i = 0; i < orderCount; i += 1) {
      const id = await api.paidOrder(customer, restaurant, spot);
      await app.db
        .update(orders)
        .set({ pickupLat: spot.lat, pickupLng: spot.lng })
        .where(eq(orders.id, id));
      await api.move(restaurant, id, 'READY');
      orderIds.push(id);
    }
    for (const [i, rider] of actors.riders.entries()) {
      await api.ping(rider, { lat: spot.lat + i * 0.01, lng: spot.lng });
    }
    return { spot, restaurant, customer, riders: actors.riders, orderIds, orderId: orderIds[0]! };
  }

  /** Makes the open offer of an order run out now. */
  const expire = (orderId: string) =>
    app.db
      .update(offers)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(and(eq(offers.orderId, orderId), eq(offers.status, 'PENDING')));

  test('the nearest rider gets the offer, can see the order and accept it', async () => {
    const { riders: [near, far], orderId, customer } = await scene();
    expect(await dispatch(orderId)).toBe('offered');
    expect(await api.offers(far!)).toEqual([]);
    const [offer] = await api.offers(near!);
    expect(offer).toEqual({ offer_id: expect.any(String), order_id: orderId });

    expect((await api.order(near!, orderId)).statusCode).toBe(200);
    expect((await api.order(far!, orderId)).statusCode).toBe(403);

    const accepted = await api.answer(near!, offer!.offer_id, 'accept');
    expect(accepted.json()).toEqual({ ...offer, status: 'ACCEPTED' });
    expect((await api.order(customer, orderId)).json().rider_id).toBe(near!.id);
    expect(await api.offers(near!)).toEqual([]);
    expect(await dispatch(orderId)).toBe('not_needed');
  });

  test('two orders on one route go to one rider, who gets a single route', async () => {
    const { spot, riders: [near, far], restaurant, customer, orderId } = await scene();
    // Only the far rider is online at first, so that rider takes the first order.
    await app.redis.zadd('riders:seen', Date.now() - 61_000, near!.id);
    await dispatch(orderId);
    const [first] = await api.offers(far!);
    await api.answer(far!, first!.offer_id, 'accept');
    await api.ping(near!, spot);

    const readyOrder = async (drop: Point) => {
      const id = await api.paidOrder(customer, restaurant, drop);
      await app.db
        .update(orders)
        .set({ pickupLat: spot.lat, pickupLng: spot.lng })
        .where(eq(orders.id, id));
      await api.move(restaurant, id, 'READY');
      return id;
    };
    // The other way round the city, so the nearest rider gets it.
    const elsewhere = await readyOrder({ lat: spot.lat - 0.05, lng: spot.lng });
    await dispatch(elsewhere);
    expect((await api.offers(near!)).map((offer) => offer.order_id)).toEqual([elsewhere]);

    // One kilometre from the first drop, so it joins that order.
    const sameWay = await readyOrder({ lat: spot.lat + 0.01, lng: spot.lng });
    await dispatch(sameWay);
    const [second] = await api.offers(far!);
    expect(second!.order_id).toBe(sameWay);
    await api.answer(far!, second!.offer_id, 'accept');

    const response = await app.inject({
      url: `/api/riders/${far!.id}/route`,
      headers: { authorization: `Bearer ${far!.token}` },
    });
    const { stops, distance_km: km } = response.json();
    const seen = stops.map((stop: { type: string; order_id: string }) => `${stop.type} ${stop.order_id}`);
    expect(seen).toHaveLength(4);
    for (const id of [orderId, sameWay]) {
      expect(seen.indexOf(`pickup ${id}`)).toBeLessThan(seen.indexOf(`drop ${id}`));
    }
    expect(seen.at(-1)).toBe(`drop ${sameWay}`);
    expect(km).toBeCloseTo(2.22, 1);
  });

  test('in a surge, dispatch looks twice as far', async () => {
    const { spot, riders: [rider], orderIds, restaurant } = await scene({
      riderCount: 1,
      orderCount: 2,
      capacity: 1,
    });
    // 15 km away: outside the normal 10 km, inside the 20 km of a surge.
    await api.ping(rider!, { lat: spot.lat + 0.135, lng: spot.lng });
    const response = await app.inject({
      url: `/api/riders/surge?lat=${spot.lat}&lng=${spot.lng}`,
      headers: { authorization: `Bearer ${restaurant.token}` },
    });
    expect(response.json()).toEqual({ surge: true, waiting_orders: 2, free_places: 0 });
    expect(await dispatch(orderIds[0]!)).toBe('offered');
    expect(await dispatch(orderIds[1]!)).toBe('no_rider');
  });

  test('orders that are not READY are not offered', async () => {
    const { spot, customer, restaurant } = await scene();
    expect(await dispatch(await api.paidOrder(customer, restaurant, spot))).toBe('not_needed');
    expect(await dispatch(randomUUID())).toBe('not_needed');
  });

  test('riders outside the radius or silent for a minute get nothing', async () => {
    const { spot, riders: [rider], orderId } = await scene({ riderCount: 1 });
    await api.ping(rider!, { lat: spot.lat + 0.2, lng: spot.lng });
    expect(await dispatch(orderId)).toBe('no_rider');

    await api.ping(rider!, spot);
    await app.redis.zadd('riders:seen', Date.now() - 61_000, rider!.id);
    expect(await dispatch(orderId)).toBe('no_rider');

    await api.ping(rider!, spot);
    expect(await dispatch(orderId)).toBe('offered');
  });

  test('a late accept is refused and the order goes to the next rider', async () => {
    const { riders: [first, second], orderId } = await scene();
    await dispatch(orderId);
    const [late] = await api.offers(first!);
    await expire(orderId);

    // Refused by the clock, even before the dispatcher has noticed.
    expect((await api.answer(first!, late!.offer_id, 'accept')).json().error.code).toBe(
      'OFFER_EXPIRED',
    );
    expect(await dispatch(orderId)).toBe('offered');
    expect((await api.answer(first!, late!.offer_id, 'accept')).statusCode).toBe(409);

    const [next] = await api.offers(second!);
    expect((await api.answer(second!, next!.offer_id, 'accept')).statusCode).toBe(200);
  });

  test('when every rider has let it pass, the first is asked again', async () => {
    const { riders: [first, second], orderId } = await scene();
    for (const rider of [first, second, first]) {
      expect(await dispatch(orderId)).toBe('offered');
      expect(await api.offers(rider!)).toHaveLength(1);
      await expire(orderId);
    }
  });

  test('a rejected offer moves on at once and does not come back', async () => {
    const { riders: [first, second], orderId } = await scene();
    await dispatch(orderId);
    const [offer] = await api.offers(first!);
    expect((await api.answer(first!, offer!.offer_id, 'reject')).json().status).toBe('REJECTED');
    expect((await api.answer(first!, offer!.offer_id, 'accept')).json().error.code).toBe(
      'OFFER_CLOSED',
    );

    expect(await dispatch(orderId)).toBe('offered');
    expect(await api.offers(second!)).toHaveLength(1);
    await expire(orderId);
    expect(await dispatch(orderId)).toBe('offered');
    expect(await api.offers(first!)).toEqual([]);
  });

  test('riders can only answer their own offers', async () => {
    const { riders: [first, second], orderId } = await scene();
    await dispatch(orderId);
    const [offer] = await api.offers(first!);
    expect((await api.answer(second!, offer!.offer_id, 'accept')).statusCode).toBe(404);
    const pretending = { id: first!.id, token: second!.token };
    expect((await api.answer(pretending, offer!.offer_id, 'accept')).statusCode).toBe(403);
  });

  test('cancelling an order closes its offer', async () => {
    const { riders: [rider], orderId, restaurant } = await scene();
    await dispatch(orderId);
    const [offer] = await api.offers(rider!);
    await api.move(restaurant, orderId, 'CANCELLED');
    expect(await api.offers(rider!)).toEqual([]);
    expect((await api.answer(rider!, offer!.offer_id, 'accept')).json().error.code).toBe(
      'OFFER_CLOSED',
    );
  });

  test('30 dispatches of one order at once make one offer', async () => {
    const { orderId } = await scene({ riderCount: 5 });
    const results = await Promise.all(Array.from({ length: 30 }, () => dispatch(orderId)));
    expect(results.filter((result) => result === 'offered')).toHaveLength(1);
    expect(await app.db.$count(offers, eq(offers.orderId, orderId))).toBe(1);
  });

  test('10 orders dispatched at once never overbook a rider', async () => {
    const { riders: found, orderIds } = await scene({ riderCount: 2, orderCount: 10, capacity: 3 });
    // Repeated, because a dispatch gives up for now if it keeps losing the race.
    for (let round = 0; round < 3; round += 1) {
      await Promise.all(orderIds.map(dispatch));
    }
    for (const rider of found) expect(await api.offers(rider)).toHaveLength(3);
  });

  test('accepting the same offer 10 times at once counts once', async () => {
    const { riders: [rider], orderId } = await scene();
    await dispatch(orderId);
    const [offer] = await api.offers(rider!);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => api.answer(rider!, offer!.offer_id, 'accept')),
    );
    expect(responses.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    const [row] = await app.db.select().from(riders).where(eq(riders.userId, rider!.id));
    expect(row?.activeOrders).toBe(1);
  });

  test('accept and expire at the same moment never both succeed', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { riders: [rider], orderId } = await scene({ riderCount: 2 });
      await dispatch(orderId);
      const [offer] = await api.offers(rider!);
      // Runs out within a few milliseconds of the accept.
      await app.db
        .update(offers)
        .set({ expiresAt: new Date(Date.now() + 5) })
        .where(eq(offers.id, offer!.offer_id));
      const [accepted] = await Promise.all([
        api.answer(rider!, offer!.offer_id, 'accept'),
        dispatch(orderId),
      ]);
      await dispatch(orderId);

      const rows = await app.db.select().from(offers).where(eq(offers.orderId, orderId));
      const active = rows.filter((row) => ['PENDING', 'ACCEPTED'].includes(row.status));
      expect(active.length).toBeLessThanOrEqual(1);
      const [order] = await app.db.select().from(orders).where(eq(orders.id, orderId));
      expect(order?.riderId).toBe(accepted.statusCode === 200 ? rider!.id : null);
    }
  });
});

describe('with two servers running the worker', () => {
  let apps: FastifyInstance[];

  beforeAll(async () => {
    const config = testConfig({ DISPATCH_WORKER_ENABLED: true, OFFER_TIMEOUT_SECONDS: 1 });
    apps = [await buildApp(config), await buildApp(config)];
    await Promise.all(apps.map((app) => app.ready()));
  });
  afterAll(async () => {
    await Promise.all(apps.map((app) => app.close()));
  });

  test('a READY order is offered at once, then moves on when time runs out', async () => {
    const api = client(apps[0]!);
    const spot = emptySpot();
    const actors = await api.actors(spot, { riders: 2, restaurants: 1, customers: 1 });
    const [first, second] = actors.riders;
    await api.ping(first!, spot);
    await api.ping(second!, { lat: spot.lat + 0.03, lng: spot.lng });

    const orderId = await api.paidOrder(actors.customers[0]!, actors.restaurants[0]!, spot);
    await api.move(actors.restaurants[0]!, orderId, 'READY');
    await vi.waitFor(async () => expect(await api.offers(first!)).toHaveLength(1), 900);
    await vi.waitFor(async () => expect(await api.offers(second!)).toHaveLength(1), 4000);
    expect(await api.offers(first!)).toEqual([]);
  });

  test('100 riders deliver 300 orders with no double assignment', { timeout: 60_000 }, async () => {
    const apis = apps.map(client);
    const [api] = apis as [ReturnType<typeof client>];
    const spot = emptySpot();
    const nearby = () => ({
      lat: spot.lat + (Math.random() - 0.5) * 0.05,
      lng: spot.lng + (Math.random() - 0.5) * 0.05,
    });
    const actors = await api.actors(spot, { riders: 100, restaurants: 10, customers: 50 });
    await Promise.all(actors.riders.map((rider) => api.ping(rider, nearby())));

    const orderIds = await Promise.all(
      Array.from({ length: 300 }, async (_, i) => {
        const restaurant = actors.restaurants[i % 10]!;
        const id = await api.paidOrder(actors.customers[i % 50]!, restaurant, nearby());
        expect((await apis[i % 2]!.move(restaurant, id, 'READY')).statusCode).toBe(200);
        return id;
      }),
    );

    let delivered = 0;
    const acceptedBy = new Map<string, string>();
    await Promise.all(
      actors.riders.map(async (rider, i) => {
        const mine = apis[i % 2]!;
        while (delivered < orderIds.length) {
          await mine.ping(rider, nearby());
          for (const offer of await mine.offers(rider)) {
            const answer = await mine.answer(rider, offer.offer_id, 'accept');
            if (answer.statusCode !== 200) continue;
            expect(acceptedBy.has(offer.order_id), 'accepted twice').toBe(false);
            acceptedBy.set(offer.order_id, rider.id);
            expect((await mine.move(rider, offer.order_id, 'PICKED_UP')).statusCode).toBe(200);
            expect((await mine.move(rider, offer.order_id, 'DELIVERED')).statusCode).toBe(200);
            delivered += 1;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }),
    );

    expect(acceptedBy.size).toBe(300);
    const { db } = apps[0]!;
    const rows = await db.select().from(orders).where(inArray(orders.id, orderIds));
    for (const row of rows) {
      expect(row.status).toBe('DELIVERED');
      expect(row.riderId).toBe(acceptedBy.get(row.id));
    }
    const accepted = and(inArray(offers.orderId, orderIds), eq(offers.status, 'ACCEPTED'));
    expect(await db.$count(offers, accepted)).toBe(300);
    const load = await db
      .select({ active: riders.activeOrders })
      .from(riders)
      .where(inArray(riders.userId, actors.riders.map((rider) => rider.id)));
    expect(load.every((rider) => rider.active === 0)).toBe(true);
  });
});
