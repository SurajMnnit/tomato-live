import { existsSync } from 'node:fs';
import { z } from 'zod';

const envSchema = z.object({
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  JWT_SECRET: z.string().min(32),
  PAYMENT_WEBHOOK_SECRET: z.string().min(16),
  // Off means this process only serves the API and another one runs the worker.
  DISPATCH_WORKER_ENABLED: z.stringbool().default(true),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().max(50).default(10),
  OFFER_TIMEOUT_SECONDS: z.coerce.number().positive().default(30),
  // Without a key, support answers are written by rules instead of AI.
  GEMINI_API_KEY: z
    .string()
    .trim()
    .transform((key) => key || undefined)
    .optional(),
  // Tried in this order: the quickest first, because a customer is waiting.
  GEMINI_MODELS: z
    .string()
    .default('gemini-3.5-flash-lite,gemini-3.6-flash,gemini-3.8-flash')
    .transform((names) => names.split(',').map((name) => name.trim()).filter(Boolean)),
  // Requests a minute: orders and questions per person, logins per address.
  RATE_LIMIT_ORDERS: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_SUPPORT: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_LOGIN: z.coerce.number().int().positive().default(60),
  // How many proxies stand in front of the app. Needed to see real addresses.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  // Turns on the test-only routes under /api/eval.
  EVAL_ROUTES_ENABLED: z.stringbool().default(false),
  // When both are set, this admin account is created at startup.
  ADMIN_EMAIL: z.email().optional(),
  ADMIN_PASSWORD: z.string().min(8).max(128).optional(),
});

export type Config = z.infer<typeof envSchema>;

/** Checks the environment once at startup, so a bad setting fails fast. */
export function parseConfig(env: NodeJS.ProcessEnv): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    // Only names and reasons are printed. Values can hold passwords.
    const problems = result.error.issues.map(
      (issue) => `  - ${issue.path.join('.')}: ${issue.message}`,
    );
    throw new Error(`Invalid environment settings:\n${problems.join('\n')}`);
  }
  return result.data;
}

export function loadConfig(): Config {
  // Variables already set in the environment win over the .env file.
  if (existsSync('.env')) process.loadEnvFile('.env');
  return parseConfig(process.env);
}
