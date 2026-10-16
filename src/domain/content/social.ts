/**
 * The business phone number, and the social accounts that sit beside it.
 *
 * Two rules live here and nowhere else, because both are enforced twice — once
 * by the DTO on the way in and once by the service on the way to the column —
 * and a second copy of either would eventually disagree with the first.
 *
 *   • The WhatsApp link is DERIVED. The coach types one number, the one the
 *     website prints, and the chat link is built from it. There is no field for
 *     the link itself: two fields would let the site show one number and open a
 *     conversation with another.
 *
 *   • A social link must be a real link to THAT platform. A Facebook address in
 *     the Instagram field is not a typo a visitor forgives — it is a button that
 *     goes somewhere else, which reads as a broken site.
 */

/* -------------------------------------------------------------------------- */
/* Social links                                                                */
/* -------------------------------------------------------------------------- */

export type SocialPlatform = 'instagram' | 'facebook' | 'tiktok';

/**
 * The hostnames a link may use, per platform.
 *
 * Exact, not a suffix match: `endsWith('instagram.com')` would accept
 * `instagram.com.evil.example`, which is the whole attack. Only these hosts are
 * ever a platform page, and this is the list they are checked against.
 */
export const SOCIAL_HOSTS: Record<SocialPlatform, readonly string[]> = {
  instagram: ['instagram.com', 'www.instagram.com', 'instagr.am'],
  facebook: ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.com'],
  tiktok: ['tiktok.com', 'www.tiktok.com', 'vm.tiktok.com'],
};

/**
 * True when `value` is an http(s) URL on one of `platform`'s own hosts and
 * points at something other than the platform's front door.
 *
 * The path is required to be non-root because `https://facebook.com` as a
 * "Facebook page" is a link to Facebook, not to the gym: the visitor leaves the
 * site and arrives nowhere.
 */
export function isSocialUrl(platform: SocialPlatform, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;

  const host = url.hostname.toLowerCase();
  if (!SOCIAL_HOSTS[platform].includes(host)) return false;

  // A path of "/" (or "") is the platform's home page, not an account.
  const path = url.pathname.replace(/\/+$/, '');
  return path !== '' && path !== '/';
}

/** An empty value is allowed — the gym may simply not have that account. */
export function isOptionalSocialUrl(platform: SocialPlatform, value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string' && value.trim() === '') return true;
  return isSocialUrl(platform, value);
}

/* -------------------------------------------------------------------------- */
/* The phone number, and the chat link derived from it                         */
/* -------------------------------------------------------------------------- */

/** Lebanon's country calling code. The gym is in Hadath. */
const LEBANON_CALLING_CODE = '961';

/**
 * The number as the digits a `wa.me` link carries, or null when there are none.
 *
 * Three shapes are recognised, and the order they are tried in is the rule:
 *
 *   +961 3 123 456   an international number written the way a person writes
 *                    one. The country code is whatever was typed, preserved.
 *
 *   00961 3 123 456  the same number written the way a switchboard writes one.
 *                    The `00` is the international prefix and is dropped.
 *
 *   03 123 456       a LOCAL Lebanese number. Its leading `0` is a trunk prefix
 *                    that is never dialled internationally, so it is dropped and
 *                    the 961 is added. `3 123 456` and `03 123 456` are the same
 *                    number and must produce the same link.
 *
 * Spaces, dashes, parentheses and dots are formatting and carry no information,
 * so every branch strips them before deciding.
 *
 * An empty field yields null rather than an empty link: "no number" has to be
 * distinguishable from "a link to nowhere", because the footer decides whether
 * to draw the WhatsApp icon from exactly that difference.
 */
export function toWhatsAppUrl(phone: string | null | undefined): string | null {
  const raw = (phone ?? '').trim();
  if (raw === '') return null;

  if (raw.startsWith('+')) {
    const digits = onlyDigits(raw);
    return digits === '' ? null : `https://wa.me/${digits}`;
  }

  if (raw.startsWith('00')) {
    // `00` is itself digits, so it is removed after the formatting is stripped
    // rather than before — otherwise "00 961…" would keep the zeroes.
    const digits = onlyDigits(raw).replace(/^0+/, '');
    return digits === '' ? null : `https://wa.me/${digits}`;
  }

  const digits = onlyDigits(raw).replace(/^0+/, '');
  if (digits === '') return null;
  return `https://wa.me/${LEBANON_CALLING_CODE}${digits}`;
}

/** Every digit in the string, in order, and nothing else. */
function onlyDigits(value: string): string {
  return value.replace(/\D/g, '');
}
