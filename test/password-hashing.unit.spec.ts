/**
 * Password hashing compatibility.
 *
 * `@node-rs/argon2` was replaced by `hash-wasm` for deployment reasons — a
 * native addon cannot be inlined into the single-file bundle the deployment
 * target requires. That change is only safe if it is invisible to members, so
 * this suite pins the property that matters: hashes written by the OLD library
 * still verify, and hashes written by the new one are real Argon2id.
 *
 * THE VECTORS BELOW WERE NOT INVENTED. Each was produced by `@node-rs/argon2`
 * v2.2.2 before it was removed from the project, using the exact parameters
 * recorded beside it. They are the migration's regression evidence: if a future
 * change to the hashing layer breaks them, every existing member password has
 * silently stopped working.
 *
 * Do not regenerate these from the current implementation — doing so would make
 * the test agree with whatever the code does, which is the one thing it must
 * not do.
 */

import {
  DEFAULT_ARGON2_PARAMS,
  hashPassword,
  needsRehash,
  verifyPassword,
} from '../src/core/auth/password';

/** Produced by @node-rs/argon2 2.2.2. Verified by hash-wasm 4.12.0. */
const LEGACY_VECTORS: { plaintext: string; hash: string; params: string }[] = [
  {
    plaintext: 'CorrectHorseBattery9!',
    params: 'm=19456,t=2,p=1',
    hash: '$argon2id$v=19$m=19456,t=2,p=1$6OUNj4pKD2TkBwclzVQ+LA$/nULSiAyQdxK1vKDLRaD0cIWchi28WY3+ungDX/1FHc',
  },
  {
    plaintext: 'Layla-Gym-2026#',
    params: 'm=19456,t=2,p=1',
    hash: '$argon2id$v=19$m=19456,t=2,p=1$fxHnU9U0OfCHqz337WD7Rw$iTgk8UeyuiIPKMctbqCDxY9EFTiwGe+TmbkLIO2yvm4',
  },
  {
    // Spaces and non-Latin text: the password reaches Argon2 as UTF-8 bytes,
    // and a re-encoding difference would show up here and nowhere else.
    plaintext: 'p@ss word with spaces & unicode: مرحبا',
    params: 'm=19456,t=2,p=1',
    hash: '$argon2id$v=19$m=19456,t=2,p=1$d4x2hGsXB006zTNeYxJAfw$3Lb+Xa6KcmoP2om/NkExx88x/vreIHr4+lPOXufwRFA',
  },
  {
    // Different cost parameters, proving the parameters inside the PHC string
    // are what verification uses — not the current configuration.
    plaintext: 'legacy-params-case',
    params: 'm=4096,t=3,p=1',
    hash: '$argon2id$v=19$m=4096,t=3,p=1$plT+7ClPEr/M5OljBi0rfg$bTBQrK1zw6yWgQ7dDMVvtvFk+GKnlGiNgxSBfRG6IZ8',
  },
  {
    plaintext: 'a',
    params: 'm=19456,t=2,p=1',
    hash: '$argon2id$v=19$m=19456,t=2,p=1$dcjHzi1y9zpN+MaHhEJGgQ$/umKUmM/9csYdjhvtUcpTxwZ3KMw2rJfyX+kmuw26XI',
  },
];

describe('password hashing — compatibility with hashes written by @node-rs/argon2', () => {
  it.each(LEGACY_VECTORS)(
    'verifies the stored hash for $plaintext ($params)',
    async ({ plaintext, hash }) => {
      await expect(verifyPassword(hash, plaintext)).resolves.toBe(true);
    },
  );

  it.each(LEGACY_VECTORS)(
    'rejects a wrong password for the stored hash of $plaintext',
    async ({ hash }) => {
      await expect(verifyPassword(hash, 'not-the-password')).resolves.toBe(false);
    },
  );

  it('does not report legacy hashes as needing a rehash when params match', () => {
    const atDefaultParams = LEGACY_VECTORS.find((v) => v.params === 'm=19456,t=2,p=1')!;
    const atLegacyParams = LEGACY_VECTORS.find((v) => v.params === 'm=4096,t=3,p=1')!;

    expect(needsRehash(atDefaultParams.hash, DEFAULT_ARGON2_PARAMS)).toBe(false);
    // 4096/t=3 is not the configured cost, so this one SHOULD want an upgrade.
    expect(needsRehash(atLegacyParams.hash, DEFAULT_ARGON2_PARAMS)).toBe(true);
  });
});

describe('password hashing — newly generated hashes', () => {
  it('produces an Argon2id PHC string carrying the configured parameters', async () => {
    const { hash, params } = await hashPassword('BrandNewPassword1!');

    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(params).toEqual(DEFAULT_ARGON2_PARAMS);
  });

  it('round-trips: the new hash verifies, and a wrong password does not', async () => {
    const { hash } = await hashPassword('BrandNewPassword1!');

    await expect(verifyPassword(hash, 'BrandNewPassword1!')).resolves.toBe(true);
    await expect(verifyPassword(hash, 'BrandNewPassword2!')).resolves.toBe(false);
  });

  it('salts every hash, so the same password never produces the same string', async () => {
    const first = await hashPassword('Same-password-twice');
    const second = await hashPassword('Same-password-twice');

    expect(first.hash).not.toEqual(second.hash);
    // Both must still verify — different salts, same password.
    await expect(verifyPassword(first.hash, 'Same-password-twice')).resolves.toBe(true);
    await expect(verifyPassword(second.hash, 'Same-password-twice')).resolves.toBe(true);
  });

  it('treats a malformed stored hash as a failed sign-in, not a crash', async () => {
    // A corrupted row must not become a 500, and must not be distinguishable
    // from an ordinary wrong password.
    for (const malformed of ['', 'not-a-hash', '$argon2id$broken', '$2b$10$abcdefghijklmnopqrstuv']) {
      await expect(verifyPassword(malformed, 'anything')).resolves.toBe(false);
    }
  });

  it('honours non-default parameters and reports them for rehash detection', async () => {
    const stronger = { memoryKib: 47104, timeCost: 3, parallelism: 2 };
    const { hash } = await hashPassword('Raise-the-cost-later', stronger);

    expect(hash).toMatch(/^\$argon2id\$v=19\$m=47104,t=3,p=2\$/);
    await expect(verifyPassword(hash, 'Raise-the-cost-later')).resolves.toBe(true);
    expect(needsRehash(hash, DEFAULT_ARGON2_PARAMS)).toBe(true);
    expect(needsRehash(hash, stronger)).toBe(false);
  });
});
