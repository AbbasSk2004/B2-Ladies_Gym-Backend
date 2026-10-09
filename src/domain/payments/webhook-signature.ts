import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * HMAC-SHA256 webhook signature verification.
 *
 * Two details matter more than the algorithm:
 *
 *  1. The signature covers the RAW BYTES. Anything that re-serialises the parsed
 *     body — `JSON.stringify`, a validation pipe, a framework body parser —
 *     produces different bytes and would make every genuine signature fail, or
 *     worse, tempt someone to "fix" it by trusting the parsed body alone.
 *
 *  2. The comparison is constant-time. A plain `===` on a signature leaks, byte
 *     by byte through timing, how much of a forged signature was correct, which
 *     is enough to forge one given enough attempts.
 */
export function signHmacSha256(rawBody: Buffer, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/**
 * True only when `provided` is a valid hex HMAC-SHA256 of `rawBody` under
 * `secret`. Never throws — a malformed signature is simply not valid.
 */
export function verifyHmacSha256(
  rawBody: Buffer,
  secret: string,
  provided: string | string[] | undefined,
): boolean {
  const header = Array.isArray(provided) ? provided[0] : provided;
  if (typeof header !== 'string' || header.length === 0) return false;

  // A `sha256=<hex>` prefix is a common convention; accept it, but the digest
  // itself is what gets compared.
  const hex = header.includes('=') ? header.slice(header.indexOf('=') + 1) : header;

  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(hex.trim(), 'hex');

  // timingSafeEqual throws on a length mismatch, and an empty buffer is what
  // Buffer.from returns for malformed hex — so this check is load-bearing, not
  // just an optimisation.
  if (actual.length !== expected.length) return false;

  return timingSafeEqual(expected, actual);
}

/**
 * A stable fingerprint for a callback whose signature did not verify.
 *
 * The event's own id cannot be trusted on an unverified payload, and refusing to
 * record the attempt would mean the only evidence of a forged webhook is a log
 * line. Hashing the bytes gives a deterministic id, so a replay of the same
 * forged payload collapses onto the same `payment_events` row instead of filling
 * the table.
 */
export function unverifiedFingerprint(rawBody: Buffer): string {
  return `unverified:${createHmac('sha256', 'unverified').update(rawBody).digest('hex').slice(0, 48)}`;
}
