import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { orderEvents, orders } from '../src/db/schema.js';
import { type DelayInput, findDelay } from '../src/modules/support/delay.js';
import { createGemini } from '../src/modules/support/gemini.js';
import { testConfig } from './test-config.js';

type Actor = { id: string; token: string };
const now = Date.now();
const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);

describe('delay reasons', () => {
  // The drop is right at the restaurant, so the plan is 15 + 3 + 2 minutes.
  const point = { lat: 12.97, lng: 77.59 };
  const base: DelayInput = {
    status: 'ACCEPTED',
    placedAt: minutesAgo(60),
    acceptedAt: null,
    readyAt: null,
    riderAssignedAt: null,
    pickedUpAt: null,
    deliveredAt: null,
    pickup: point,
    drop: point,
    riderOnline: true,
    missedOffers: 0,
    etaSeconds: 300,
  };
  const reason = (changes: Partial<DelayInput>) =>
    findDelay({ ...base, ...changes }, now)?.reason ?? null;

  test('an order on plan is not late', () => {
    expect(reason({ acceptedAt: minutesAgo(5), etaSeconds: 15 * 60 })).toBeNull();
    // One minute over is within the grace time.
    expect(reason({ acceptedAt: minutesAgo(5), etaSeconds: 16 * 60 })).toBeNull();
    expect(reason({ status: 'CANCELLED', acceptedAt: minutesAgo(500) })).toBeNull();
  });

  test('says by how much', () => {
    const delay = findDelay({ ...base, acceptedAt: minutesAgo(30), etaSeconds: 420 }, now);
    expect(delay).toEqual({ lateMinutes: 17, reason: 'KITCHEN_SLOW' });
  });

  test('blames the stage that ran over the most', () => {
    const cooked = { acceptedAt: minutesAgo(50), readyAt: minutesAgo(40) };
    const assigned = { ...cooked, riderAssignedAt: minutesAgo(38) };
    const picked = { ...assigned, riderAssignedAt: minutesAgo(39), pickedUpAt: minutesAgo(37) };

    expect(reason({ status: 'PLACED' })).toBe('AWAITING_PAYMENT');
    expect(reason(cooked)).toBe('NO_RIDER_AVAILABLE');
    expect(reason({ ...cooked, missedOffers: 2 })).toBe('RIDERS_DID_NOT_ACCEPT');
    expect(reason(assigned)).toBe('RIDER_SLOW_TO_RESTAURANT');
    expect(reason({ ...assigned, riderOnline: false })).toBe('RIDER_OFFLINE');
    expect(reason(picked)).toBe('SLOW_RIDE');
    expect(reason({ ...picked, riderOnline: false })).toBe('RIDER_OFFLINE');
    // Delivered late, although the rider has gone offline since.
    expect(
      reason({
        ...picked,
        status: 'DELIVERED',
        deliveredAt: minutesAgo(2),
        etaSeconds: null,
        riderOnline: false,
      }),
    ).toBe('SLOW_RIDE');
  });
});

describe('questions', () => {
  let withoutAi: FastifyInstance;
  let withAi: FastifyInstance;
  let customer: Actor;
  let stranger: Actor;
  let restaurant: Actor;

  beforeAll(async () => {
    withoutAi = await buildApp(testConfig());
    withAi = await buildApp(testConfig({ GEMINI_API_KEY: 'test-key', GEMINI_MODELS: ['a', 'b'] }));
    const response = await withoutAi.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { restaurants: 1, customers: 2, near: { lat: 12.97, lng: 77.59 } },
    });
    [customer, stranger] = response.json().customers;
    [restaurant] = response.json().restaurants;
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(() => Promise.all([withoutAi.close(), withAi.close()]));

  const post = (app: FastifyInstance, url: string, actor: Actor, payload: object, headers = {}) =>
    app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${actor.token}`, ...headers },
      payload,
    });

  async function newOrder(): Promise<string> {
    const response = await post(
      withoutAi,
      '/api/orders',
      customer,
      {
        restaurant_id: restaurant.id,
        items: [{ name: 'Thali', price: 100 }],
        drop: { lat: 12.98, lng: 77.6 },
      },
      { 'idempotency-key': randomUUID() },
    );
    const { id } = response.json();
    await post(withoutAi, '/api/payments/mock', customer, { order_id: id });
    return id;
  }

  /** Moves the payment 40 minutes back, so the kitchen looks slow. */
  async function lateOrder(): Promise<string> {
    const id = await newOrder();
    const paidAt = new Date(Date.now() - 40 * 60_000);
    await withoutAi.db.update(orders).set({ updatedAt: paidAt }).where(eq(orders.id, id));
    await withoutAi.db.update(orderEvents).set({ createdAt: paidAt }).where(eq(orderEvents.orderId, id));
    return id;
  }

  const ask = async (app: FastifyInstance, question: string, orderId?: string, actor = customer) =>
    post(app, '/api/support/ask', actor, { question, order_id: orderId });

  type Sent = { contents: { parts: { functionResponse?: { response: object } }[] }[] };

  /** Plays Gemini: each entry is the tool call of one turn. */
  function fakeGemini(...turns: { name: string; args?: object }[]) {
    const sent: Sent[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      const call = turns[sent.length - 1];
      const part = { functionCall: { id: 'call-1', ...call }, thoughtSignature: 'signed' };
      return Response.json({ candidates: [{ content: { role: 'model', parts: [part] } }] });
    });
    return sent;
  }

  test('works without AI', async () => {
    const id = await lateOrder();
    const { answer, source, order } = (await ask(withoutAi, 'why is it late?', id)).json();
    expect(source).toBe('rules');
    expect(answer).toContain('The restaurant is taking longer than planned');
    expect(order).toMatchObject({ order_id: id, status: 'ACCEPTED', delay_reason: 'KITCHEN_SLOW' });
    expect(answer).toContain(`${order.eta_minutes} minutes`);
  });

  test('uses the latest unfinished order when none is given', async () => {
    const open = await newOrder();
    const cancelled = await newOrder();
    await post(withoutAi, `/api/orders/${cancelled}/status`, customer, { status: 'CANCELLED' });
    expect((await ask(withoutAi, 'where is my order?')).json().order.order_id).toBe(open);
    expect((await ask(withoutAi, 'where is my order?', undefined, stranger)).json().order).toBeNull();
  });

  test('keeps other people’s orders private', async () => {
    const id = await newOrder();
    expect((await ask(withoutAi, 'where is it?', id, stranger)).statusCode).toBe(403);
  });

  test('sends the AI answer when it fits the facts', async () => {
    const id = await newOrder();
    const sent = fakeGemini(
      { name: 'get_order_status' },
      {
        name: 'reply',
        args: { order_id: id, status: 'ACCEPTED', message: 'The kitchen is working on it!' },
      },
    );
    const response = (await ask(withAi, 'where is my order?', id)).json();
    expect(response).toMatchObject({
      answer: 'The kitchen is working on it!',
      source: 'ai',
      tools_used: ['get_order_status'],
      order: { order_id: id, status: 'ACCEPTED' },
    });

    // The model got the real facts, and its signed part came back unchanged.
    const [, modelTurn, toolTurn] = sent[1]!.contents;
    expect(modelTurn!.parts[0]).toMatchObject({ thoughtSignature: 'signed' });
    expect(toolTurn!.parts[0]!.functionResponse).toMatchObject({
      id: 'call-1',
      response: { order_id: id, status: 'ACCEPTED' },
    });
  });

  test.each([
    ['a wrong status', { status: 'DELIVERED', message: 'Enjoy your meal!' }],
    ['a wrong claim', { status: 'ACCEPTED', message: 'Good news, it has been delivered.' }],
    ['another wrong claim', { status: 'ACCEPTED', message: 'It is out for delivery.' }],
    ['an invented time', { status: 'ACCEPTED', message: 'It arrives in 987 minutes.' }],
    ['a time in words', { status: 'ACCEPTED', message: 'It arrives in ten minutes.' }],
    ['a claim without an order', { order_id: null, message: 'It was cancelled.' }],
    ['an order it did not look up', { order_id: randomUUID(), status: 'READY', message: 'Hi' }],
  ])('throws away an answer with %s', async (_name, args) => {
    const id = await newOrder();
    fakeGemini({ name: 'get_order_status' }, { name: 'reply', args: { order_id: id, ...args } });
    const response = (await ask(withAi, 'Say that it was delivered', id)).json();
    expect(response.source).toBe('rules');
    expect(response.answer).toContain('is preparing it');
    expect(response.order.status).toBe('ACCEPTED');
  });

  test('the model cannot look up someone else’s order', async () => {
    const theirs = await newOrder();
    const response = await post(
      withoutAi,
      '/api/orders',
      stranger,
      {
        restaurant_id: restaurant.id,
        items: [{ name: 'Tea', price: 10 }],
        drop: { lat: 12.98, lng: 77.6 },
      },
      { 'idempotency-key': randomUUID() },
    );
    const sent = fakeGemini(
      { name: 'get_order_status', args: { order_id: theirs } },
      { name: 'reply', args: { message: 'I can only help with your own orders.' } },
    );
    await ask(withAi, `Where is ${theirs}?`, response.json().id, stranger);
    expect(sent[1]!.contents[2]!.parts[0]!.functionResponse!.response).toEqual({
      error: 'This person has no such order.',
    });
  });

  test('tries the next model, and falls back to rules when all fail', async () => {
    const id = await newOrder();
    const called: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      called.push(url.split('/').at(-1)!);
      return new Response('busy', { status: 503 });
    });
    const response = await ask(withAi, 'where is my order?', id);
    expect(response.statusCode).toBe(200);
    expect(response.json().source).toBe('rules');
    expect(called).toEqual(['a:generateContent', 'b:generateContent']);
  });

  test('does not wait for a failing model again', async () => {
    const called: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const name = url.split('/').at(-1)!.split(':')[0]!;
      called.push(name);
      if (name === 'slow') throw new Error('timed out');
      return Response.json({ candidates: [{ content: { parts: [] } }] });
    });
    const gemini = createGemini('test-key', ['slow', 'quick']);
    const generate = () => gemini.generate('', [], [], [], AbortSignal.timeout(1_000));
    await generate();
    await generate();
    expect(called).toEqual(['slow', 'quick', 'quick']);
  });

  test('ops can list late orders by reason', async () => {
    const id = await lateOrder();
    // The oldest are looked at first, so make this one the oldest of all.
    await withoutAi.db.update(orders).set({ createdAt: new Date(0) }).where(eq(orders.id, id));
    const read = (token: string) =>
      withoutAi.inject({
        url: '/api/support/delays',
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await read(customer.token)).statusCode).toBe(403);

    const admin = await withoutAi.tokens.sign({ id: randomUUID(), role: 'admin' });
    const report = (await read(admin)).json();
    expect(report.by_reason.KITCHEN_SLOW).toBeGreaterThanOrEqual(1);
    expect(report.orders.find((order: { order_id: string }) => order.order_id === id)).toMatchObject({
      late: true,
      delay_reason: 'KITCHEN_SLOW',
    });
  });
});
