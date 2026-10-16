/**
 * The business phone number, and the social links beside it.
 *
 * Both rules here are enforced twice — by the DTO on the way in and by the
 * service on the way to the column — so getting one wrong twice is the failure
 * mode this suite exists to prevent. They are pure functions with no database
 * and no container, which is why they can be pinned this precisely.
 *
 * The cases that matter are the ones a real desk would produce: a number typed
 * with the trunk zero and one typed without it are THE SAME NUMBER and must
 * produce THE SAME LINK, and a Facebook address must not be accepted as an
 * Instagram one.
 */

import { isOptionalSocialUrl, isSocialUrl, toWhatsAppUrl } from '../src/domain/content/social';

describe('the WhatsApp link derived from the business phone number', () => {
  it('treats the local number with and without its trunk zero as one number', () => {
    // 03 123 456 is how the number is written locally; +961 3 123 456 is what it
    // is abroad. Both are the same subscriber, so both must open the same chat.
    const written = [
      '03 123 456',
      '03123456',
      '3 123 456',
      '3123456',
      '(03) 123-456',
      '03.123.456',
    ];

    for (const phone of written) {
      expect(toWhatsAppUrl(phone)).toBe('https://wa.me/9613123456');
    }
  });

  it('normalises a local number given without a leading zero', () => {
    expect(toWhatsAppUrl('1234567')).toBe('https://wa.me/9611234567');
  });

  it('accepts an eight-digit local number as well as a seven-digit one', () => {
    expect(toWhatsAppUrl('12345678')).toBe('https://wa.me/96112345678');
  });

  it('preserves the country code of an international number written with +', () => {
    expect(toWhatsAppUrl('+961 3 123 456')).toBe('https://wa.me/9613123456');
    expect(toWhatsAppUrl('+44 7700 900123')).toBe('https://wa.me/447700900123');
    expect(toWhatsAppUrl('+1 (555) 010-9999')).toBe('https://wa.me/15550109999');
  });

  it('preserves the country code of an international number written with 00', () => {
    expect(toWhatsAppUrl('00961 3 123 456')).toBe('https://wa.me/9613123456');
    expect(toWhatsAppUrl('0044 7700 900123')).toBe('https://wa.me/447700900123');
  });

  it('strips the formatting and nothing else', () => {
    // A pasted number arrives with whatever the source used. None of it is
    // information, and a link that kept a bracket would not resolve.
    expect(toWhatsAppUrl(' +961-3-123-456 ')).toBe('https://wa.me/9613123456');
  });

  it('derives nothing from an empty field', () => {
    // "No number" must be distinguishable from "a link to nowhere": the public
    // footer decides whether to draw the WhatsApp icon from exactly this.
    expect(toWhatsAppUrl('')).toBeNull();
    expect(toWhatsAppUrl('   ')).toBeNull();
    expect(toWhatsAppUrl(null)).toBeNull();
    expect(toWhatsAppUrl(undefined)).toBeNull();
  });

  it('derives nothing from a value with no digits in it', () => {
    for (const value of ['-', '()', 'call the desk', '+', '00']) {
      expect(toWhatsAppUrl(value)).toBeNull();
    }
  });
});

describe('a social link is checked against its own platform', () => {
  it.each([
    ['instagram', 'https://instagram.com/b2ladiesgym'],
    ['instagram', 'https://www.instagram.com/b2ladiesgym'],
    ['instagram', 'https://instagr.am/b2ladiesgym'],
    ['facebook', 'https://facebook.com/b2ladiesgym'],
    ['facebook', 'https://www.facebook.com/b2ladiesgym'],
    ['facebook', 'https://m.facebook.com/b2ladiesgym'],
    ['facebook', 'https://fb.com/b2ladiesgym'],
    ['tiktok', 'https://tiktok.com/@b2ladiesgym'],
    ['tiktok', 'https://www.tiktok.com/@b2ladiesgym'],
    ['tiktok', 'https://vm.tiktok.com/ZM1234567/'],
  ] as const)('accepts a %s link on %s', (platform, url) => {
    expect(isSocialUrl(platform, url)).toBe(true);
  });

  it('accepts http as well as https', () => {
    expect(isSocialUrl('instagram', 'http://instagram.com/b2ladiesgym')).toBe(true);
  });

  it('rejects a link that belongs to a different platform', () => {
    // The failure this prevents is a button that goes somewhere else, which a
    // visitor reads as a broken site rather than as a typo.
    expect(isSocialUrl('instagram', 'https://facebook.com/b2ladiesgym')).toBe(false);
    expect(isSocialUrl('facebook', 'https://instagram.com/b2ladiesgym')).toBe(false);
    expect(isSocialUrl('tiktok', 'https://youtube.com/@b2ladiesgym')).toBe(false);
  });

  it('rejects a host that merely ENDS with the platform domain', () => {
    // A suffix match would accept every one of these, which is the whole attack.
    expect(isSocialUrl('instagram', 'https://instagram.com.evil.example/b2')).toBe(false);
    expect(isSocialUrl('facebook', 'https://facebook.com.evil.example/b2')).toBe(false);
    expect(isSocialUrl('tiktok', 'https://tiktok.com.evil.example/@b2')).toBe(false);
  });

  it('rejects a platform domain hidden in the path of another host', () => {
    expect(isSocialUrl('instagram', 'https://evil.example/instagram.com/b2')).toBe(false);
  });

  it('rejects the platform front door, which is not the gym', () => {
    // `https://facebook.com` as a "Facebook page" takes the visitor off the site
    // and lands them nowhere. A page has a path.
    expect(isSocialUrl('facebook', 'https://facebook.com')).toBe(false);
    expect(isSocialUrl('facebook', 'https://facebook.com/')).toBe(false);
    expect(isSocialUrl('instagram', 'https://www.instagram.com')).toBe(false);
  });

  it('rejects anything that is not a URL at all', () => {
    for (const value of ['instagram.com/b2', 'not a link', 'javascript:alert(1)', '//instagram.com/b2']) {
      expect(isSocialUrl('instagram', value)).toBe(false);
    }
  });

  it('rejects a non-http protocol on the right host', () => {
    expect(isSocialUrl('instagram', 'ftp://instagram.com/b2')).toBe(false);
  });

  it('ignores the case of the host', () => {
    expect(isSocialUrl('instagram', 'https://WWW.Instagram.COM/b2ladiesgym')).toBe(true);
  });
});

describe('an optional social link', () => {
  it('accepts absent and blank — the gym may simply not have that account', () => {
    expect(isOptionalSocialUrl('instagram', undefined)).toBe(true);
    expect(isOptionalSocialUrl('instagram', null)).toBe(true);
    expect(isOptionalSocialUrl('instagram', '')).toBe(true);
    expect(isOptionalSocialUrl('instagram', '   ')).toBe(true);
  });

  it('still refuses a wrong domain', () => {
    expect(isOptionalSocialUrl('instagram', 'https://facebook.com/b2')).toBe(false);
    expect(isOptionalSocialUrl('instagram', 'nonsense')).toBe(false);
  });

  it('accepts a link that is filled in', () => {
    expect(isOptionalSocialUrl('tiktok', 'https://www.tiktok.com/@b2ladiesgym')).toBe(true);
  });
});
