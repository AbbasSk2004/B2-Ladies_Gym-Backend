import { normalizeName, normalizePhone } from '../src/core/util/normalize';

describe('member identity normalization', () => {
  it.each([
    '71 234 567',
    '+96171234567',
    '+961 (71) 234-567',
    '0096171234567',
    '96171234567',
  ])('canonicalizes %s', (value) => {
    expect(normalizePhone(value)).toBe('+96171234567');
  });
  it('normalizes the Lebanese trunk zero and preserves international country codes', () => {
    expect(normalizePhone('03 123 456')).toBe('+9613123456');
    expect(normalizePhone('+961 03 123 456')).toBe('+9613123456');
    expect(normalizePhone('+44 20 7946 0958')).toBe('+442079460958');
    expect(normalizePhone('not a phone')).toBeNull();
  });
  it('collapses whitespace while preserving spelling and Arabic names', () => {
    expect(normalizeName('  Al\t  Sayed ')).toBe('Al Sayed');
    expect(normalizeName('  سارة   أحمد  ')).toBe('سارة أحمد');
  });
});
