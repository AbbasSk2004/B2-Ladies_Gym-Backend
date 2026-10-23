/**
 * Contact normalisation. Shared by signup, login and admin member creation so
 * every path stores and compares the same canonical form.
 */

/** Digits only, optional leading +, 7-15 digits. Mirrors the portal's rule. */
const PHONE_STRICT = /^\+?\d{7,15}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizePhone(raw: string): string | null {
  let stripped = raw.replace(/[\s()\-.]/g, '');
  if (stripped.startsWith('00')) stripped = `+${stripped.slice(2)}`;
  if (!PHONE_STRICT.test(stripped)) return null;
  // Lebanese local numbers (including the landline's trunk zero) have one
  // international spelling. Other international numbers retain their country code.
  if (/^0\d{8}$/.test(stripped)) return `+961${stripped.slice(1)}`;
  if (/^\d{7,8}$/.test(stripped)) return `+961${stripped.replace(/^0/, '')}`;
  if (/^961\d{7,8}$/.test(stripped)) stripped = `+${stripped}`;
  if (/^\+9610\d{7}$/.test(stripped)) stripped = `+961${stripped.slice(5)}`;
  return stripped.startsWith('+') ? stripped : `+${stripped}`;
}

export const MEMBER_NAME = /^\p{L}[\p{L}\p{M}'’\-. ]*$/u;

export function normalizeName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Empty searches omit the predicate; internal whitespace has one spelling. */
export function normalizeSearch(raw: string | null | undefined): string | undefined {
  return raw?.trim().replace(/\s+/g, ' ') || undefined;
}

export function isEmailLike(value: string): boolean {
  return EMAIL.test(value.trim());
}

/**
 * Splits a login identifier into a phone or an email. Returns null for
 * anything that is neither, so the caller can fail generically.
 */
export type Contact =
  | { kind: 'phone'; value: string }
  | { kind: 'email'; value: string };

export function classifyContact(raw: string): Contact | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (isEmailLike(trimmed)) {
    return { kind: 'email', value: normalizeEmail(trimmed) };
  }
  const phone = normalizePhone(trimmed);
  return phone ? { kind: 'phone', value: phone } : null;
}
