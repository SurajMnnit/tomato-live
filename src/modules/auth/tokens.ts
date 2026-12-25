import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { userRole } from '../../db/schema.js';

export type Role = (typeof userRole.enumValues)[number];
export type AuthUser = { id: string; role: Role };

const ALGORITHM = 'HS256';
const LIFETIME = '24h';

const claims = z.object({ sub: z.uuid(), role: z.enum(userRole.enumValues) });

export function createTokens(secret: string) {
  const key = new TextEncoder().encode(secret);

  return {
    sign: (user: AuthUser): Promise<string> =>
      new SignJWT({ role: user.role })
        .setProtectedHeader({ alg: ALGORITHM })
        .setSubject(user.id)
        .setIssuedAt()
        .setExpirationTime(LIFETIME)
        .sign(key),

    /** Returns null for any token that is forged, expired or malformed. */
    verify: async (token: string): Promise<AuthUser | null> => {
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: [ALGORITHM],
          requiredClaims: ['exp'],
        });
        const { sub, role } = claims.parse(payload);
        return { id: sub, role };
      } catch {
        return null;
      }
    },
  };
}
