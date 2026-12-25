import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { testConfig } from './test-config.js';

/** Creates the test database the first time, then brings it up to date. */
export default async function setup(): Promise<void> {
  const testUrl = testConfig().DATABASE_URL;
  const name = decodeURIComponent(new URL(testUrl).pathname.slice(1));

  const client = new pg.Client({ connectionString: loadConfig().DATABASE_URL });
  await client.connect();
  try {
    const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (found.rowCount === 0) await client.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`);
  } finally {
    await client.end();
  }
  await runMigrations(testUrl);
}
