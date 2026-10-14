import { assertAdminPassword, weakAdminPasswordReason } from '../prisma/seed';

/**
 * The administrator password guard.
 *
 * ─── WHAT THIS POLICY IS NOW ─────────────────────────────────────────────────
 *
 * Both environments enforce the same rule: refuse a well-known default, and
 * refuse anything shorter than 8 characters.
 *
 * It used to be stricter — 16 characters and two character classes in
 * production, 12 in development, with `12345678` on the denylist. All of that
 * was lowered on the operator's explicit instruction so the documented
 * administrator credentials work in every environment.
 *
 * This suite therefore asserts the policy that EXISTS, not the one that would be
 * better. It is worth being plain that the admin has full authority over
 * payments, member data and the website, and that no second factor stands behind
 * the password — so this guard, weak as it still allows the password to be, is
 * the whole security boundary. A future reader should not mistake these passing
 * tests for evidence that the account is well protected.
 *
 * The cases that pinned the stricter behaviour are kept below, marked, so
 * reinstating it fails loudly here rather than silently in production.
 */
describe('admin password policy', () => {
  describe.each([
    ['production'],
    ['development'],
  ])('%s', (env) => {
    it.each([
      'password',
      'admin',
      'admin123',
      'changeme',
      'ladiesgym',
      'ladies-gym',
      'gym123',
      'owner',
      'coach',
      'receptionist',
      'letmein',
      'welcome1',
      'qwerty123',
    ])('still refuses the well-known default %p', (candidate) => {
      expect(() => assertAdminPassword(candidate, env)).toThrow(/well-known default/i);
    });

    it('refuses anything shorter than 8 characters', () => {
      expect(() => assertAdminPassword('Ab1!xyz', env)).toThrow(/at least 8/i);
    });

    it('accepts a password of exactly 8 characters', () => {
      expect(() => assertAdminPassword('Abc12345', env)).not.toThrow();
    });

    it('accepts a strong, unique secret', () => {
      expect(() => assertAdminPassword('Nadi-2026-Kh0ury!x7', env)).not.toThrow();
    });
  });

  /**
   * The credentials the deployment documents. These pass because the policy was
   * lowered to let them — an assertion of the decision, not an endorsement of
   * it. If the stricter policy is reinstated, these two fail first, which is the
   * point: the change should not be able to slip through unnoticed.
   */
  it('accepts the documented administrator password in every environment', () => {
    expect(() => assertAdminPassword('12345678', 'production')).not.toThrow();
    expect(() => assertAdminPassword('12345678', 'development')).not.toThrow();
  });

  it('no longer enforces a length floor above 8, or a character-class rule', () => {
    // Both were removed with the policy change. Asserted so that reinstating
    // either is a deliberate edit here as well as there.
    expect(() => assertAdminPassword('abcdefgh', 'production')).not.toThrow();
    expect(() => assertAdminPassword('12345678', 'production')).not.toThrow();
  });

  /**
   * The warning behind the guard.
   *
   * The guard admits `12345678` by design, so this is the only thing that makes
   * the weakness visible instead of silent. It must never echo the password.
   */
  describe('the weakness warning', () => {
    it('flags the documented password the guard admits', () => {
      expect(weakAdminPasswordReason('12345678')).toMatch(/digits only/);
    });

    it('flags a short password even when it mixes character types', () => {
      expect(weakAdminPasswordReason('Ab1!xyz')).toMatch(/characters long/);
    });

    it('flags a long password built from one character type', () => {
      expect(weakAdminPasswordReason('abcdefghijklmno')).toMatch(/character types/);
    });

    it('says nothing about a strong, unique secret', () => {
      expect(weakAdminPasswordReason('Nadi-2026-Kh0ury!x7')).toBeNull();
    });

    it('never echoes the password it is judging', () => {
      expect(weakAdminPasswordReason('12345678')).not.toContain('12345678');
    });
  });
});
