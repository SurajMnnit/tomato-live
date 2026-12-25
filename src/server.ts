import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { ensureAdmin } from './modules/auth/service.js';

const config = loadConfig();
await runMigrations(config.DATABASE_URL);

const app = await buildApp(config);
if (config.ADMIN_EMAIL && config.ADMIN_PASSWORD) {
  await ensureAdmin(app.db, config.ADMIN_EMAIL, config.ADMIN_PASSWORD);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    app.log.info(`${signal} received, shutting down`);
    await app.close();
    process.exit(0);
  });
}

await app.listen({ host: config.HOST, port: config.PORT });
