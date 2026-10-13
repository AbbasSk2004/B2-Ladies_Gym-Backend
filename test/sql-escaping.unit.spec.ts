/**
 * SQL LIKE wildcard escaping.
 *
 * User input containing literal `%`, `_`, or `\` must not be interpreted as SQL
 * wildcards when used in a LIKE pattern. This test ensures that member search
 * and payment search both escape those characters correctly.
 */

import { escapeLikePattern } from '../src/core/util/sql';

describe('SQL LIKE wildcard escaping', () => {
  describe('escapeLikePattern', () => {
    it('escapes percent signs', () => {
      expect(escapeLikePattern('50%')).toBe('50\\%');
      expect(escapeLikePattern('100%')).toBe('100\\%');
      expect(escapeLikePattern('%discount%')).toBe('\\%discount\\%');
    });

    it('escapes underscores', () => {
      expect(escapeLikePattern('first_name')).toBe('first\\_name');
      expect(escapeLikePattern('_hidden')).toBe('\\_hidden');
      expect(escapeLikePattern('test___value')).toBe('test\\_\\_\\_value');
    });

    it('escapes backslashes', () => {
      expect(escapeLikePattern('path\\to\\file')).toBe('path\\\\to\\\\file');
      expect(escapeLikePattern('\\')).toBe('\\\\');
    });

    it('escapes combinations of wildcards', () => {
      expect(escapeLikePattern('50%_off')).toBe('50\\%\\_off');
      expect(escapeLikePattern('%_\\')).toBe('\\%\\_\\\\');
      expect(escapeLikePattern('\\_%test%_')).toBe('\\\\\\_\\%test\\%\\_');
    });

    it('passes through safe characters unchanged', () => {
      expect(escapeLikePattern('simple')).toBe('simple');
      expect(escapeLikePattern('John Smith')).toBe('John Smith');
      expect(escapeLikePattern('user@example.com')).toBe('user@example.com');
      expect(escapeLikePattern('+96170123456')).toBe('+96170123456');
    });

    it('handles empty input', () => {
      expect(escapeLikePattern('')).toBe('');
    });

    it('handles Unicode correctly', () => {
      expect(escapeLikePattern('نادية 50%')).toBe('نادية 50\\%');
      expect(escapeLikePattern('café_100%')).toBe('café\\_100\\%');
    });

    it('handles input that is only wildcards', () => {
      expect(escapeLikePattern('%')).toBe('\\%');
      expect(escapeLikePattern('_')).toBe('\\_');
      expect(escapeLikePattern('\\')).toBe('\\\\');
      expect(escapeLikePattern('%%%')).toBe('\\%\\%\\%');
    });
  });
});
