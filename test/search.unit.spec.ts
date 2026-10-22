import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PaginationQuery, resolvePage } from '../src/core/http/pagination';
import { normalizeSearch } from '../src/core/util/normalize';
import { db } from '../src/core/prisma/db';
import { PrismaService } from '../src/core/prisma/prisma.service';
import { MembersService } from '../src/domain/members/members.service';
import { PaymentsService } from '../src/domain/payments/payments.service';
import { AuditService } from '../src/core/audit/audit.service';
import { PaymentEvents } from '../src/domain/payments/payment-events';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('search normalization and bounds', () => {
  it.each([undefined, null, '', ' \t\n '])('omits empty search %s', (value) => {
    expect(normalizeSearch(value)).toBeUndefined();
  });

  it('collapses whitespace and preserves casing, Unicode and literal wildcards', () => {
    expect(normalizeSearch('  Sara\t  SMITH\n ')).toBe('Sara SMITH');
    expect(normalizeSearch('  سارة   أحمد  ')).toBe('سارة أحمد');
    expect(normalizeSearch('  50%_\\  ')).toBe('50%_\\');
  });

  it('normalizes q at the HTTP boundary without coercing invalid types', async () => {
    expect(plainToInstance(PaginationQuery, { q: '  Sara\t Smith  ' }).q).toBe('Sara Smith');
    expect(plainToInstance(PaginationQuery, { q: '  ' }).q).toBeUndefined();
    for (const q of [42, ['Sara'], { name: 'Sara' }, 'a'.repeat(121)]) {
      expect(await validate(plainToInstance(PaginationQuery, { q }))).not.toHaveLength(0);
    }
  });

  it('keeps pages bounded even for callers that bypass DTO validation', () => {
    expect(resolvePage({})).toEqual({ page: 1, pageSize: 25, skip: 0 });
    expect(resolvePage({ page: 2, pageSize: 1000 })).toEqual({ page: 2, pageSize: 100, skip: 100 });
    expect(resolvePage({ page: -1, pageSize: 0 })).toEqual({ page: 1, pageSize: 1, skip: 0 });
    expect(resolvePage({ page: NaN, pageSize: Infinity })).toEqual({ page: 1, pageSize: 25, skip: 0 });
  });
});

/** Exercise real Prisma query construction while replacing execution entirely. */
function searchHarness() {
  const plans: {
    ast: { where?: unknown; limit?: number; offset?: number; orderBy?: unknown[] };
    params: readonly unknown[];
    sql: string;
  }[] = [];
  const adapter = db.stack.adapter.create(db.stack);
  jest.spyOn(db.runtime(), 'query').mockImplementation((plan) => {
    const lowered = adapter.lower(plan.ast, { contract: db.contract, params: plan.params });
    plans.push({ ...plan, sql: lowered.sql } as typeof plans[number]);
    const isCount = JSON.stringify(plan.ast).includes('aggregate');
    // ORM reads are thenable; no query reaches the driver or a database.
    const result = Promise.resolve(isCount ? [{ total: 601 }] : []);
    return { then: result.then.bind(result), toArray: () => result } as never;
  });
  const prisma = new PrismaService();
  return {
    plans,
    members: new MembersService(prisma, {} as never),
    payments: new PaymentsService(prisma, new AuditService(prisma), new PaymentEvents()),
  };
}

describe('database search filters', () => {
  it.each(['members', 'payments'] as const)('omits the %s search predicate when q is blank', async (kind) => {
    const harness = searchHarness();
    const query = { page: 1, pageSize: 25, skip: 0, q: ' \t ' };
    if (kind === 'members') await harness.members.list(query);
    else await harness.payments.listForAdmin(query);
    expect(harness.plans).toHaveLength(2);
    for (const plan of harness.plans) {
      expect(plan.ast.where).toBeUndefined();
      expect(plan.sql).not.toMatch(/ILIKE|LIKE/);
      expect(plan.params).not.toContain('%%');
    }
  });

  it('keeps member candidates in PostgreSQL and counts beyond 500 matches', async () => {
    const harness = searchHarness();
    const page = await harness.members.list({ page: 7, pageSize: 1000, skip: 0, q: '  Sara\t 50%_  ' });
    expect(page).toMatchObject({ page: 7, pageSize: 100, total: 601, hasMore: true });
    expect(harness.plans).toHaveLength(2);
    expect(harness.plans.find((plan) => plan.ast.limit)?.ast).toMatchObject({ limit: 100, offset: 600 });
    for (const plan of harness.plans) {
      const ast = JSON.stringify(plan.ast);
      expect(ast).toContain('phone_normalized');
      expect(ast).toContain('SELECT u.id');
      expect(ast).not.toContain('LIMIT 500');
      expect(plan.sql).toContain('IN (');
      expect(plan.sql).toContain('SELECT u.id');
      expect(plan.sql).not.toContain('LIMIT 500');
      expect(plan.params).toContain('Sara 50\\%\\_');
    }
  });

  it('normalizes and escapes payment filters in both the page and count', async () => {
    const harness = searchHarness();
    const page = await harness.payments.listForAdmin({ page: 2, pageSize: 1000, skip: 0, q: ' Sara\t 50%_ ' });
    expect(page).toMatchObject({ page: 2, pageSize: 100, total: 601 });
    expect(harness.plans).toHaveLength(2);
    expect(harness.plans.find((plan) => plan.ast.limit)?.ast).toMatchObject({ limit: 100, offset: 100 });
    for (const plan of harness.plans) {
      expect(plan.params).toContain('%Sara 50\\%\\_%');
      expect(plan.params).not.toContain('%%');
    }
  });
});
