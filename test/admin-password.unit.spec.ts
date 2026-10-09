import { assertAdminPassword } from '../prisma/seed';

/**
 * The production bootstrap must not be able to stand up a predictable
 * administrator account.
 *
 * The admin has full authority over payments, member data and the website, and
 * there is no second factor unless TOTP is configured — so a guessable password
 * is the whole security boundary.
 */
describe('admin password policy', () => {
  describe('production', () => {
    it.each([
      'password',
      'Password123',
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
    ])('refuses the well-known default %p', (candidate) => {
      expect(() => assertAdminPassword(candidate, 'production')).toThrow(/well-known default/i);
    });

    it('refuses anything shorter than 16 characters', () => {
      expect(() => assertAdminPassword('Sh0rt!Pass', 'production')).toThrow(/at least 16/i);
    });

    it('refuses a single character class', () => {
      expect(() => assertAdminPassword('abcdefghijklmnopqrst', 'production')).toThrow(
        /character classes/i,
      );
    });

    it('accepts a strong, unique secret', () => {
      expect(() =>
        assertAdminPassword('Nadi-2026-Kh0ury!x7', 'production'),
      ).not.toThrow();
    });
  });

  describe('development', () => {
    it('still refuses the obvious defaults', () => {
      expect(() => assertAdminPassword('password', 'development')).toThrow(/well-known default/i);
    });

    it('requires at least 12 characters', () => {
      expect(() => assertAdminPassword('abc123456', 'development')).toThrow(/at least 12/i);
    });

    it('accepts a reasonable local password', () => {
      expect(() => assertAdminPassword('local-dev-pass-1', 'development')).not.toThrow();
    });
  });
});
