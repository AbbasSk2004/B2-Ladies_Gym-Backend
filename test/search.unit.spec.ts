import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PaginationQuery, resolvePage } from '../src/core/http/pagination';
import { normalizeSearch } from '../src/core/util/normalize';
import { db } from '../src/core/prisma/db';
import { PrismaService } from '../src/core/prisma/prisma.service';
import { MembersService } from '../src/domain/members/members.service';
import { MembershipsService } from '../src/domain/memberships/memberships.service';
import { AdminMemberQueryDto, AdminSubscriptionQueryDto } from '../src/domain/members/dto/member.dto';
import { PaymentsService } from '../src/domain/payments/payments.service';
import { AuditService } from '../src/core/audit/audit.service';
import { PaymentEvents } from '../src/domain/payments/payment-events';
import { LockersQuery } from '../src/domain/lockers/dto/locker.dto';
import { LockersService } from '../src/domain/lockers/lockers.service';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('search normalization and bounds', () => {
  it('normalizes member and subscription filters and rejects unsupported statuses and plans', async () => {
    for (const Dto of [AdminMemberQueryDto, AdminSubscriptionQueryDto]) {
      const query = plainToInstance<PaginationQuery, object>(Dto, { status: ' active ', q: '  سارة\t أحمد ', page: '2' });
      expect(query).toMatchObject({ status: 'ACTIVE', q: 'سارة أحمد', page: 2 });
      expect(await validate(query)).toHaveLength(0);
      for (const input of [{ status: 'UNKNOWN' }, { page: 0 }, { pageSize: 101 }, { q: 'x'.repeat(121) }]) {
        expect(await validate(plainToInstance<PaginationQuery, object>(Dto, input))).not.toHaveLength(0);
      }
    }
    expect(await validate(plainToInstance(AdminSubscriptionQueryDto, { planId: 'invalid' }))).not.toHaveLength(0);
  });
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

  it('reuses search normalization and validates locker query aliases and statuses', async () => {
    const query = plainToInstance(LockersQuery, { q: '  12  ', search: '  Locker\t 12  ', status: 'OCCUPIED' });
    expect(query).toMatchObject({ q: '12', search: 'Locker 12', status: 'IN_USE' });
    expect(await validate(query)).toHaveLength(0);
    for (const input of [{ search: 42 }, { search: ['12'] }, { status: 'UNKNOWN' }, { pageSize: 101 }]) {
      expect(await validate(plainToInstance(LockersQuery, input))).not.toHaveLength(0);
    }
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
    members: new MembersService(prisma, {} as never, {} as never, {} as never),
    memberships: new MembershipsService(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never),
    payments: new PaymentsService(prisma, new AuditService(prisma), new PaymentEvents()),
    lockers: new LockersService(prisma, {} as never, new AuditService(prisma)),
  };
}

describe('database search filters', () => {
  it('omits blank locker searches and defaults to ten rows', async () => {
    const harness = searchHarness();
    expect(await harness.lockers.board({ q: ' \t ' })).toEqual({ items: [], total: 0, page: 1, pageSize: 10, hasMore: false });
    expect(harness.plans).toHaveLength(1);
    expect(harness.plans[0]!.ast.where).toBeUndefined();
    expect(harness.plans[0]!.sql).not.toMatch(/ILIKE|LIKE/);
  });

  it('normalizes and escapes locker labels and filters status using only open assignments', async () => {
    const harness = searchHarness();
    const page = await harness.lockers.board({ search: '  Locker\t 50%_\\  ', status: 'AVAILABLE', page: 2 });
    expect(page).toMatchObject({ page: 2, pageSize: 10 });
    expect(harness.plans).toHaveLength(1);
    const plan = harness.plans[0]!;
    expect(plan.params).toContain('Locker 50\\%\\_\\\\');
    expect(plan.params).toContain('AVAILABLE');
    expect(plan.sql).toContain('LIKE');
    expect(plan.sql).toContain('EXISTS');
    expect(plan.sql).toContain('released_at IS NULL');
  });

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
    const page = await harness.members.list({ page: 7, pageSize: 1000, q: '  Sara\t 50%_  ' });
    expect(page).toMatchObject({ page: 7, pageSize: 100, total: 601, hasMore: true });
    expect(harness.plans).toHaveLength(2);
    expect(harness.plans.find((plan) => plan.ast.limit)?.ast).toMatchObject({ limit: 100, offset: 600 });
    for (const plan of harness.plans) {
      const ast = JSON.stringify(plan.ast);
      expect(ast).toContain('phone_normalized');
      expect(ast).toContain('SELECT m.id');
      expect(ast).not.toContain('LIMIT 500');
      expect(plan.sql).toContain('IN (');
      expect(plan.sql).toContain('SELECT m.id');
      expect(plan.sql).not.toContain('LIMIT 500');
      expect(plan.params).toContain('Sara 50\\%\\_');
    }
  });

  it('defaults members to ten rows and applies account status to both the page and count', async () => {
    const harness = searchHarness();
    expect(await harness.members.list({ status: 'ACTIVE', page: 2 })).toMatchObject({ page: 2, pageSize: 10, total: 601 });
    expect(harness.plans.find((plan) => plan.ast.limit)?.ast).toMatchObject({ limit: 10, offset: 10 });
    for (const plan of harness.plans) expect(plan.params).toContain('ACTIVE');
  });

  it('combines subscription name, status and plan before paging and counting', async () => {
    const harness = searchHarness();
    const planId = '00000000-0000-4000-8000-000000000001';
    await harness.memberships.listAll({ page: 2, pageSize: 10, skip: 10, status: 'ACTIVE', planId, q: ' Sara\t 50%_\\ ' });
    expect(harness.plans.find((plan) => plan.ast.limit)?.ast).toMatchObject({ limit: 10, offset: 10 });
    for (const plan of harness.plans) {
      expect(plan.params).toContain('ACTIVE');
      expect(plan.params).toContain(planId);
      expect(plan.params).toContain('Sara 50\\%\\_\\\\');
      expect(plan.params).toContain(false); // Phone matching is disabled on memberships.
      expect(plan.sql).toContain('IN (');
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
