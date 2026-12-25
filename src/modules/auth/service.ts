import { eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { restaurants, riders, users } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { hashPassword, verifyPassword } from './password.js';
import type { Role } from './tokens.js';

type Account = { id: string; role: Role; name: string; email: string | null };

type Registration = { name: string; email: string; password: string } & (
  | { role: 'customer' | 'rider' }
  | { role: 'restaurant'; location: { lat: number; lng: number } }
);

const accountColumns = { id: users.id, role: users.role, name: users.name, email: users.email };

// Checked when the email is unknown, so both failures take the same time.
const unknownUserHash = hashPassword('no such user');

export async function registerAccount(db: Database, input: Registration): Promise<Account> {
  const passwordHash = await hashPassword(input.password);

  return db.transaction(async (tx) => {
    const [account] = await tx
      .insert(users)
      .values({ role: input.role, name: input.name, email: input.email, passwordHash })
      .onConflictDoNothing()
      .returning(accountColumns);
    if (!account) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email exists.');

    if (input.role === 'rider') await tx.insert(riders).values({ userId: account.id });
    if (input.role === 'restaurant') {
      await tx.insert(restaurants).values({ userId: account.id, ...input.location });
    }
    return account;
  });
}

export async function login(db: Database, email: string, password: string): Promise<Account> {
  const [found] = await db
    .select({ ...accountColumns, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(sql`lower(${users.email})`, email.toLowerCase()));

  const valid = await verifyPassword(password, found?.passwordHash ?? (await unknownUserHash));
  if (!found?.passwordHash || !valid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'The email or password is wrong.');
  }
  const { passwordHash: _, ...account } = found;
  return account;
}

export async function getAccount(db: Database, id: string): Promise<Account | undefined> {
  const [account] = await db.select(accountColumns).from(users).where(eq(users.id, id));
  return account;
}

/** Creates the admin the first time. An existing account is left unchanged. */
export async function ensureAdmin(db: Database, email: string, password: string): Promise<void> {
  await db
    .insert(users)
    .values({ role: 'admin', name: 'Admin', email, passwordHash: await hashPassword(password) })
    .onConflictDoNothing();
}
