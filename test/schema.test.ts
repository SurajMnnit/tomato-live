import pg from 'pg';
import { afterAll, beforeAll, beforeEach, afterEach, expect, test } from 'vitest';
import { testConfig } from './test-config.js';

// These rules are the last line of defence if application code has a bug.
const client = new pg.Client({ connectionString: testConfig().DATABASE_URL });

beforeAll(() => client.connect());
afterAll(() => client.end());

// Each test is rolled back, so nothing is left behind.
beforeEach(() => client.query('BEGIN'));
afterEach(() => client.query('ROLLBACK'));

async function addUser(role: string): Promise<string> {
  const result = await client.query(
    "INSERT INTO users (role, name) VALUES ($1, 'Test') RETURNING id",
    [role],
  );
  return result.rows[0].id;
}

async function addRider(): Promise<string> {
  const id = await addUser('rider');
  await client.query('INSERT INTO riders (user_id, capacity) VALUES ($1, 2)', [id]);
  return id;
}

async function addOrder(): Promise<string> {
  const customer = await addUser('customer');
  const restaurant = await addUser('restaurant');
  await client.query('INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, 12.9, 77.6)', [
    restaurant,
  ]);
  const result = await client.query(
    `INSERT INTO orders (customer_id, restaurant_id, items, total,
                         pickup_lat, pickup_lng, drop_lat, drop_lng)
     VALUES ($1, $2, '[]', 100, 12.9, 77.6, 12.95, 77.65) RETURNING id`,
    [customer, restaurant],
  );
  return result.rows[0].id;
}

test('a rider cannot go over capacity', async () => {
  const rider = await addRider();
  await client.query('UPDATE riders SET active_orders = 2 WHERE user_id = $1', [rider]);
  await expect(
    client.query('UPDATE riders SET active_orders = active_orders + 1 WHERE user_id = $1', [rider]),
  ).rejects.toMatchObject({ constraint: 'riders_within_capacity' });
});

test('an order cannot have two active offers', async () => {
  const order = await addOrder();
  const insert = `INSERT INTO offers (order_id, rider_id, expires_at)
                  VALUES ($1, $2, now() + interval '30 seconds')`;
  await client.query(insert, [order, await addRider()]);
  const secondRider = await addRider();
  await expect(client.query(insert, [order, secondRider])).rejects.toMatchObject({
    constraint: 'offers_one_active_per_order',
  });
});

test('an unpaid order cannot be accepted', async () => {
  const order = await addOrder();
  await expect(
    client.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [order]),
  ).rejects.toMatchObject({ constraint: 'orders_paid_before_accepted' });
});

test('an order cannot be picked up without a rider', async () => {
  const order = await addOrder();
  await expect(
    client.query(
      `UPDATE orders SET status = 'PICKED_UP', payment_status = 'SUCCEEDED' WHERE id = $1`,
      [order],
    ),
  ).rejects.toMatchObject({ constraint: 'orders_rider_required_after_pickup' });
});
