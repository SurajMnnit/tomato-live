import { createHmac, timingSafeEqual } from 'node:crypto';

// An older signature is refused, so a captured webhook cannot be sent again later.
const TOLERANCE_SECONDS = 5 * 60;

const nowInSeconds = () => Math.floor(Date.now() / 1000);

function digest(secret: string, timestamp: string, rawBody: string | Buffer): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
}

/** Makes an X-Signature header: t=<unix seconds>,v1=<hex HMAC-SHA256>. */
export function sign(secret: string, rawBody: string | Buffer, timestamp = nowInSeconds()): string {
  return `t=${timestamp},v1=${digest(secret, String(timestamp), rawBody).toString('hex')}`;
}

export function isValidSignature(
  secret: string,
  rawBody: Buffer,
  header: string | undefined,
): boolean {
  const match = /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i.exec(header?.trim() ?? '');
  const [, timestamp, signature] = match ?? [];
  if (!timestamp || !signature) return false;
  if (Math.abs(nowInSeconds() - Number(timestamp)) > TOLERANCE_SECONDS) return false;

  // Compares in constant time, so response times reveal nothing.
  return timingSafeEqual(Buffer.from(signature, 'hex'), digest(secret, timestamp, rawBody));
}
