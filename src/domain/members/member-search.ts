import type { PrismaService } from '../../core/prisma/prisma.service';
import { normalizePhone, normalizeSearch } from '../../core/util/normalize';
import { escapeLikePattern } from '../../core/util/sql';

type MemberIdQuery = ReturnType<ReturnType<PrismaService['raw']['sql']>['returnsRow']>;

/** Keep matching IDs in PostgreSQL so filtering and counts see the same rows. */
export function matchingMemberIds(db: Pick<PrismaService, 'raw'>, query?: string, includePhone = false): MemberIdQuery | null {
  const term = normalizeSearch(query);
  if (!term) return null;
  const escaped = escapeLikePattern(term);
  // Bind the escape character so JavaScript cannot cook a SQL backslash literal.
  const escape = '\\';
  const digits = includePhone ? normalizePhone(term) : null;
  return db.raw.sql`
    SELECT m.id FROM members m JOIN users u ON u.id = m.user_id
    WHERE
      lower(u.first_name || ' ' || u.father_name || ' ' || u.family_name)
        LIKE '%' || lower(${escaped}) || '%' ESCAPE ${escape}
      OR (u.display_name IS NOT NULL AND lower(u.display_name)
        LIKE '%' || lower(${escaped}) || '%' ESCAPE ${escape})
      OR (${digits !== null} AND u.phone_normalized LIKE ${digits ?? ''} || '%')
  `.returnsRow({ id: 'pg/uuid@1' });
}
