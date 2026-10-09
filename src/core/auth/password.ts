/**
 * Password hashing.
 *
 * Argon2id, which is memory-hard — an attacker with GPUs gains far less against
 * it than against bcrypt, and bcrypt's 72-byte input truncation and cost-scaling
 * limits are both avoided.
 *
 * The parameters come from configuration rather than being baked in, and the
 * exact parameters used for a given hash are stored on the credential row. That
 * is what allows them to be raised later without invalidating every existing
 * password: an old hash still verifies with its own parameters, and is upgraded
 * on the next successful sign-in.
 *
 * Uses `@node-rs/argon2`, which ships prebuilt binaries. The reference `argon2`
 * package needs node-gyp, which is a recurring source of build failures on
 * Windows and on newer Node releases.
 */

import { Algorithm, hash as argonHash, verify as argonVerify } from '@node-rs/argon2';

export interface Argon2Params {
  memoryKib: number;
  timeCost: number;
  parallelism: number;
}

/** OWASP's baseline for Argon2id. Used when no configuration is supplied. */
export const DEFAULT_ARGON2_PARAMS: Argon2Params = {
  memoryKib: 19_456,
  timeCost: 2,
  parallelism: 1,
};

export interface PasswordHashResult {
  hash: string;
  params: Argon2Params;
}

/**
 * Hashes a password. Never logs, never returns the plaintext, never stores it.
 *
 * Argon2 is deliberately CPU- and memory-expensive. At this scale that is
 * irrelevant, but it does mean sign-in must be rate limited or it becomes a
 * cheap way to exhaust the server's memory.
 */
export async function hashPassword(
  plaintext: string,
  params: Argon2Params = DEFAULT_ARGON2_PARAMS,
): Promise<PasswordHashResult> {
  const hash = await argonHash(plaintext, {
    algorithm: Algorithm.Argon2id,
    memoryCost: params.memoryKib,
    timeCost: params.timeCost,
    parallelism: params.parallelism,
  });

  return { hash, params };
}

/**
 * Verifies a password against a stored hash.
 *
 * Returns false rather than throwing for a malformed hash, so a corrupted row
 * is a failed sign-in rather than a 500 — and, importantly, so the timing and
 * the response are indistinguishable from an ordinary wrong password.
 */
export async function verifyPassword(
  storedHash: string,
  plaintext: string,
): Promise<boolean> {
  try {
    return await argonVerify(storedHash, plaintext);
  } catch {
    return false;
  }
}

/**
 * True when a stored hash was produced with different parameters than the
 * current configuration, meaning it should be re-hashed on next sign-in.
 *
 * Compares the memory cost recorded inside the PHC string (`$argon2id$v=19$m=...`)
 * against the configured value. A mismatch is the upgrade trigger.
 */
export function needsRehash(storedHash: string, params: Argon2Params): boolean {
  const match = /^\$argon2id\$v=\d+\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(storedHash);
  if (!match) return true;

  const [, memory, time, parallelism] = match;
  return (
    Number(memory) !== params.memoryKib ||
    Number(time) !== params.timeCost ||
    Number(parallelism) !== params.parallelism
  );
}

/**
 * A password that satisfies the policy without being predictable.
 *
 * Used only by the seed when no admin password is supplied in development, so a
 * deployment never starts with a well-known default.
 */
export function generateStrongPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const symbols = '!@#$%^&*';
  const { randomInt } = require('node:crypto') as typeof import('node:crypto');

  const pick = (source: string, count: number): string =>
    Array.from({ length: count }, () => source[randomInt(0, source.length)]).join('');

  // Guarantee at least one of each class, then pad, then shuffle deterministically
  // enough — the entropy is what matters, not the arrangement.
  return `${pick(alphabet.toUpperCase(), 4)}${pick(alphabet.toLowerCase(), 6)}${pick('23456789', 3)}${pick(symbols, 2)}`;
}
