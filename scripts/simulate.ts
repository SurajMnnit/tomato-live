/**
 * Plays a busy evening against a running server, over HTTP only:
 * customers order and pay, restaurants cook, riders move, accept and deliver.
 * At the end it checks that no order had two riders and no rider had too many.
 *
 *   npm run simulate
 *   npm run simulate -- --url https://example.com --orders 300 --seconds 120
 *
 * The server needs EVAL_ROUTES_ENABLED=true.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

type Actor = { id: string; token: string; capacity: number };
type Point = { lat: number; lng: number };
type Job = { id: string; pickup: Point; drop: Point; collected: boolean };

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '60' },
    secret: { type: 'string', default: 'whsec_aiopen_r2_test' },
  },
});
const base = args.url.replace(/\/$/, '');
const orderCount = Number(args.orders);
const riderCount = Number(args.riders);
/** The orders are placed evenly over this time. */
const spreadMs = Number(args.seconds) * 1000;

// A little more than the time a rider has to answer an offer.
const TOO_LATE_MS = 32_000;
const PING_EVERY_MS = 5_000;
const POLL_EVERY_MS = 1_000;
// Riders move much faster than real ones, so the run takes minutes, not hours.
const KM_PER_SECOND = 0.3;
const GIVE_UP_AFTER_MS = spreadMs + 180_000;

// A new place each time, so that riders of an earlier run are far away.
const centre: Point = { lat: 10 + Math.random() * 20, lng: 70 + Math.random() * 15 };
const near = (km: number): Point => ({
  lat: centre.lat + ((Math.random() * 2 - 1) * km) / 111,
  lng: centre.lng + ((Math.random() * 2 - 1) * km) / 111,
});
const pick = <T>(list: T[]): T => list[Math.floor(Math.random() * list.length)] as T;

const problems: string[] = [];
const latencies: number[] = [];

async function call(
  method: 'GET' | 'POST',
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const started = performance.now();
  let response: Response;
  let body;
  try {
    response = await fetch(base + path, {
      method,
      headers: {
        ...(options.body !== undefined && { 'content-type': 'application/json' }),
        ...(options.token && { authorization: `Bearer ${options.token}` }),
        ...options.headers,
      },
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    });
    body = await response.json();
  } catch (err) {
    problems.push(`${method} ${path} failed: ${String(err)}`);
    return { status: 0, body: {} as any };
  }
  latencies.push(performance.now() - started);
  if (response.status >= 500 || response.status === 429) {
    problems.push(`${method} ${path} answered ${response.status}`);
  }
  return { status: response.status, body: body as any };
}

function moveTowards(from: Point, to: Point, km: number): Point {
  const lat = (to.lat - from.lat) * 111;
  const lng = (to.lng - from.lng) * 111;
  const distance = Math.hypot(lat, lng);
  if (distance <= km) return to;
  return {
    lat: from.lat + (lat * km) / distance / 111,
    lng: from.lng + (lng * km) / distance / 111,
  };
}

const acceptedBy = new Map<string, string>();
const readyAt = new Map<string, number>();
const waits: number[] = [];
let delivered = 0;
let lateAccepts = 0;
let followed = 0;
const sideJobs: Promise<void>[] = [];
let finished = false;

/** Accepts an offer after its time has run out, which must not work. */
async function acceptTooLate(path: string, token: string): Promise<void> {
  await sleep(TOO_LATE_MS);
  const { status } = await call('POST', path, { token });
  if (status === 409) lateAccepts += 1;
  else problems.push(`An accept after the timeout answered ${status}`);
}

/** Reads an order's live stream until the server ends it. */
async function follow(orderId: string, token: string): Promise<void> {
  try {
    const response = await fetch(`${base}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(GIVE_UP_AFTER_MS),
    });
    const text = await response.text();
    if (text.includes('"status":"DELIVERED"')) followed += 1;
    else problems.push(`The live stream of ${orderId} ended before the delivery`);
  } catch (err) {
    problems.push(`The live stream of ${orderId} failed: ${String(err)}`);
  }
}

async function runCustomer(customer: Actor, restaurant: Actor): Promise<void> {
  await sleep(Math.random() * spreadMs);
  const order = {
    restaurant_id: restaurant.id,
    items: [{ name: 'Biryani', quantity: 1 + Math.floor(Math.random() * 3), price: 180 }],
    drop: near(2),
  };
  const headers = { 'idempotency-key': randomUUID() };
  // Sent twice, like an app that retries on a bad connection.
  const [first, second] = await Promise.all([
    call('POST', '/api/orders', { token: customer.token, body: order, headers }),
    call('POST', '/api/orders', { token: customer.token, body: order, headers }),
  ]);
  if (first.status !== 201) {
    problems.push(`An order was refused: ${JSON.stringify(first.body)}`);
    return;
  }
  const { id, total } = first.body;
  if (second.body.id !== id) problems.push(`A repeated request made a second order: ${id}`);

  if (Math.random() < 0.1) sideJobs.push(follow(id, customer.token));

  const event = JSON.stringify({
    id: `evt_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: id, amount: total },
  });
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', args.secret).update(`${t}.${event}`).digest('hex');
  const paid = await call('POST', '/api/payments/webhook', {
    body: JSON.parse(event),
    headers: { 'x-signature': `t=${t},v1=${signature}` },
  });
  if (paid.status !== 200) problems.push(`A payment was refused: ${JSON.stringify(paid.body)}`);

  await sleep(1_000 + Math.random() * 4_000);
  const body = { status: 'READY' };
  await call('POST', `/api/orders/${id}/status`, { token: restaurant.token, body });
  readyAt.set(id, Date.now());
}

async function runRider(rider: Actor): Promise<void> {
  const { id, token } = rider;
  const jobs: Job[] = [];
  const ignored = new Set<string>();
  let position = near(3);
  let nextPing = 0;
  await sleep(Math.random() * 1_000);

  while (!finished) {
    if (Date.now() >= nextPing) {
      nextPing = Date.now() + PING_EVERY_MS;
      await call('POST', `/api/riders/${id}/location`, { token, body: position });
    }

    const { body } = await call('GET', `/api/riders/${id}/offers`, { token });
    for (const { offer_id: offerId, order_id: orderId } of body.offers ?? []) {
      if (ignored.has(offerId)) continue;
      // Now and then a rider looks at the phone too late, or says no.
      if (Math.random() < 0.03) {
        ignored.add(offerId);
        sideJobs.push(acceptTooLate(`/api/riders/${id}/offers/${offerId}/accept`, token));
        continue;
      }
      const answer = Math.random() < 0.1 ? 'reject' : 'accept';
      const { status } = await call('POST', `/api/riders/${id}/offers/${offerId}/${answer}`, {
        token,
      });
      if (answer === 'reject') continue;
      if (status !== 200) {
        problems.push(`Accepting an open offer answered ${status}`);
        continue;
      }
      if (acceptedBy.has(orderId)) problems.push(`Two riders got order ${orderId}`);
      acceptedBy.set(orderId, id);
      waits.push(Date.now() - (readyAt.get(orderId) ?? Date.now()));
      const order = (await call('GET', `/api/orders/${orderId}`, { token })).body;
      if (!order.id) continue;
      jobs.push({ id: orderId, pickup: order.pickup, drop: order.drop, collected: false });
      if (jobs.length > rider.capacity) problems.push(`Rider ${id} carries ${jobs.length} orders`);
    }

    // Collects everything first, then delivers.
    const job = jobs.find((one) => !one.collected) ?? jobs[0];
    if (job) {
      const goal = job.collected ? job.drop : job.pickup;
      position = moveTowards(position, goal, (KM_PER_SECOND * POLL_EVERY_MS) / 1000);
      if (position === goal) {
        const status = job.collected ? 'DELIVERED' : 'PICKED_UP';
        const moved = await call('POST', `/api/orders/${job.id}/status`, {
          token,
          body: { status },
        });
        if (moved.status !== 200) problems.push(`${job.id} could not become ${status}`);
        if (job.collected) {
          jobs.splice(jobs.indexOf(job), 1);
          delivered += 1;
        }
        job.collected = true;
      }
    }
    await sleep(POLL_EVERY_MS);
  }
}

const actors = await call('POST', '/api/eval/actors', {
  body: { riders: riderCount, restaurants: 10, customers: 50, near: centre, rider_capacity: 2 },
});
if (actors.status !== 200) {
  console.error('Could not create actors. Is EVAL_ROUTES_ENABLED=true on the server?', actors.body);
  process.exit(1);
}
const { riders, restaurants, customers } = actors.body as Record<string, Actor[]>;
console.log(`${riderCount} riders and ${orderCount} orders against ${base}`);

const started = Date.now();
const riderRuns = (riders ?? []).map(runRider);
const customerRuns = Array.from({ length: orderCount }, () =>
  runCustomer(pick(customers ?? []), pick(restaurants ?? [])),
);

while (delivered < orderCount && Date.now() - started < GIVE_UP_AFTER_MS) {
  await sleep(5_000);
  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(
    `${seconds}s: ${readyAt.size} ready, ${acceptedBy.size} assigned, ${delivered} delivered`,
  );
}
finished = true;
await Promise.all([...riderRuns, ...customerRuns]);
await Promise.all(sideJobs);

const percentile = (list: number[], share: number) =>
  list.sort((a, b) => a - b)[Math.floor((list.length - 1) * share)] ?? 0;
console.log(`
Delivered:            ${delivered} of ${orderCount}
Ready to accepted:    ${(percentile(waits, 0.5) / 1000).toFixed(1)}s typical, ${(percentile(waits, 0.95) / 1000).toFixed(1)}s for the slowest 5%
Late accepts refused: ${lateAccepts}
Live streams:         ${followed} followed to the end
Requests:             ${latencies.length}, ${percentile(latencies, 0.5).toFixed(0)}ms typical, ${percentile(latencies, 0.99).toFixed(0)}ms for the slowest 1%`);

if (delivered < orderCount) problems.push(`${orderCount - delivered} orders were not delivered`);
if (problems.length > 0) {
  console.error(`\n${problems.length} problems, for example:`);
  for (const problem of problems.slice(0, 10)) console.error(`- ${problem}`);
  process.exit(1);
}
console.log('\nNo order had two riders, and no rider carried more than they can.');
process.exit(0);
