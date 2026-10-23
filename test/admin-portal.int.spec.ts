import request from 'supertest';
import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { hashPassword } from '../src/core/auth/password';
import { db } from '../src/core/prisma/db';
import { asTimestamp, asVarchar, type InputJsonValue } from '../src/core/prisma/types';
import { importCanonicalContent } from '../prisma/content/import-content';
import { CANONICAL_PLANS } from '../prisma/content/public-content';
import { CSRF_HEADERS, createTestApp, resetDatabase, type TestContext } from './helpers/test-app';

const API = '/api/v1';

/** A `Date` as the branded timestamptz text the contract's write payload takes. */
const ts = (value: Date | string): TimestamptzString<6> =>
  asTimestamp<TimestamptzString<6>>(value);

/**
 * Phase 10.2 — the endpoints the admin portal needed and did not have.
 *
 * The screens are ordinary listings and one form. What is worth proving is the
 * four things that would be wrong quietly:
 *
 *   1. A listing that is ADMIN-only but is not. The audit trail names people and
 *      the subscription list names whose membership is unpaid.
 *   2. A filter applied in the browser instead of the database. With paginated
 *      lists that is a wrong answer, not a slow one — the test asserts the
 *      filter narrows the TOTAL, which it can only do server-side.
 *   3. A phone change that skips the normalised column. Sign-in resolves an
 *      account by that column, so a change that updates only `phone` locks the
 *      member out while looking like it worked.
 *   4. A birth year that leaves a full birth date behind. The database allows
 *      one or the other and not both.
 */
describe('admin portal endpoints (integration)', () => {
  let ctx: TestContext;
  let adminCookies: string[];

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);

    const { hash, params } = await hashPassword('AdminPass!2345678');
    const admin = await ctx.prisma.orm.public.Users.create({
      role: 'ADMIN',
      firstName: asVarchar<80>('Studio'),
      fatherName: asVarchar<80>(''),
      familyName: asVarchar<80>('Owner'),
      email: asVarchar<254>('admin@test.example'),
      emailNormalized: asVarchar<254>('admin@test.example'),
      phone: asVarchar<32>('+96170000000'),
      phoneNormalized: asVarchar<20>('+96170000000'),
      updatedAt: ts(new Date()),
    });
    await ctx.prisma.orm.public.Credentials.create({
      userId: admin.id,
      passwordHash: asVarchar<255>(hash),
      params: params as unknown as InputJsonValue,
      updatedAt: ts(new Date()),
    });

    const login = await request(ctx.app.getHttpServer())
      .post(`${API}/admin/auth/login`)
      .set(CSRF_HEADERS)
      .send({ email: 'admin@test.example', password: 'AdminPass!2345678' });
    expect(login.status).toBe(200);
    adminCookies = login.headers['set-cookie'] as unknown as string[];

    await importCanonicalContent(db, { overwrite: true });
  });

  const asAdmin = (method: 'get' | 'post' | 'patch', path: string) =>
    request(ctx.app.getHttpServer())
      [method](`${API}${path}`)
      .set('Cookie', adminCookies)
      .set(CSRF_HEADERS);

  /** A member, created the way the desk creates one. */
  async function createMember(overrides: Record<string, unknown> = {}) {
    const response = await asAdmin('post', '/admin/members').send({
      firstName: 'Layla',
      fatherName: 'Ahmad',
      familyName: 'Haddad',
      phone: '+96170123456',
      password: 'MemberPass!23',
      confirmPassword: 'MemberPass!23',
      ...overrides,
    });
    expect(response.status).toBe(201);
    return response.body as { id: string; userId: string };
  }

  it('creates a working login while preserving the administrator session', async () => {
    const before = await asAdmin('get', '/admin/profile').expect(200);
    const created = await asAdmin('post', '/admin/members').send({
      firstName: 'Abbas', fatherName: 'Hassan', familyName: 'Skaiki', phone: '71 234 567',
      password: 'MemberPass!23', confirmPassword: 'MemberPass!23',
    }).expect(201);
    expect(created.body).toMatchObject({ hasLogin: true, displayName: 'Abbas Hassan Skaiki', phone: '+96171234567', email: null });
    expect(created.headers['set-cookie']).toBeUndefined();
    const after = await asAdmin('get', '/admin/profile').expect(200);
    expect(after.body.id).toBe(before.body.id);
    const login = await request(ctx.app.getHttpServer()).post(API + '/auth/login').set(CSRF_HEADERS)
      .send({ identifier: '+961 71 234 567', password: 'MemberPass!23' }).expect(200);
    const profile = await request(ctx.app.getHttpServer()).get(API + '/me').set('Cookie', login.headers['set-cookie'] as unknown as string[]).expect(200);
    expect(profile.body.phone).toBe('+96171234567');
  });

  it('rejects normalized duplicate names across signup and admin creation, but permits different name parts', async () => {
    await createMember({ firstName: 'Abbas', fatherName: 'Al Hassan', familyName: 'Skaiki' });
    const input = { firstName: ' abbas ', fatherName: ' al   HASSAN ', familyName: 'SKAIKI', phone: '71 888 777', password: 'MemberPass!23', confirmPassword: 'MemberPass!23' };
    for (const endpoint of ['/admin/members', '/auth/signup']) {
      const conflict = await asAdmin('post', endpoint).send(input).expect(409);
      expect(conflict.body.error.code).toBe('MEMBER_NAME_ALREADY_USED');
    }
    await createMember({ firstName: 'Abbas', fatherName: 'Alex', familyName: 'Skaiki', phone: '71 888 778' });
    await createMember({ firstName: 'Abbas', fatherName: 'Al Hassan', familyName: 'Johnson', phone: '71 888 779' });
  });

  it('rejects differently formatted duplicate phones in both creation flows', async () => {
    await createMember({ phone: '71 234 567' });
    for (const endpoint of ['/admin/members', '/auth/signup']) {
      const conflict = await asAdmin('post', endpoint).send({ firstName: 'Sara', fatherName: 'Ali', familyName: 'Salem', phone: '+961 (71) 234-567', password: 'MemberPass!23', confirmPassword: 'MemberPass!23' }).expect(409);
      expect(conflict.body.error.code).toBe('PHONE_ALREADY_USED');
    }
  });

  it('checks uniqueness on edits, excludes the current member and derives the updated name', async () => {
    const first = await createMember();
    const second = await createMember({ firstName: 'Sara', fatherName: 'Ali', familyName: 'Salem', phone: '71 888 777' });
    await asAdmin('patch', '/admin/members/' + first.id).send({ firstName: ' Layla ', fatherName: 'Ahmad', familyName: 'Haddad', phone: '+961 70 123 456' }).expect(200);
    const nameConflict = await asAdmin('patch', '/admin/members/' + second.id).send({ firstName: 'layla', fatherName: 'AHMAD', familyName: 'haddad' }).expect(409);
    expect(nameConflict.body.error.code).toBe('MEMBER_NAME_ALREADY_USED');
    const phoneConflict = await asAdmin('patch', '/admin/members/' + second.id).send({ phone: '70 123 456' }).expect(409);
    expect(phoneConflict.body.error.code).toBe('PHONE_ALREADY_USED');
    const changed = await asAdmin('patch', '/admin/members/' + second.id).send({ fatherName: 'Omar' }).expect(200);
    expect(changed.body.displayName).toBe('Sara Omar Salem');
  });

  it('applies the same identity rules to member profile changes', async () => {
    await createMember();
    await createMember({ firstName: 'Sara', fatherName: 'Ali', familyName: 'Salem', phone: '71 888 777' });
    const login = await request(ctx.app.getHttpServer()).post(API + '/auth/login').set(CSRF_HEADERS).send({ identifier: '71 888 777', password: 'MemberPass!23' }).expect(200);
    const edit = (input: object) => request(ctx.app.getHttpServer()).post(API + '/me/profile').set(CSRF_HEADERS).set('Cookie', login.headers['set-cookie'] as unknown as string[]).send(input);
    expect((await edit({ firstName: 'Layla', fatherName: 'Ahmad', familyName: 'Haddad' }).expect(409)).body.error.code).toBe('MEMBER_NAME_ALREADY_USED');
    expect((await edit({ phone: '70 123 456' }).expect(409)).body.error.code).toBe('PHONE_ALREADY_USED');
    await edit({ phone: '71 888 777', fatherName: 'Omar', email: '' }).expect(201);
  });

  it('enforces name uniqueness in the database under concurrent creation', async () => {
    const input = { firstName: 'Sara', fatherName: 'Ali', familyName: 'Salem', password: 'MemberPass!23', confirmPassword: 'MemberPass!23' };
    const responses = await Promise.all(['71 111 222', '71 333 444'].map(phone => asAdmin('post', '/admin/members').send({ ...input, phone })));
    expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
    expect(responses.find(r => r.status === 409)?.body.error.code).toBe('MEMBER_NAME_ALREADY_USED');
  });

  /* ====================================================================== */
  /* Admin sign-in                                                           */
  /* ====================================================================== */

  /**
   * Sign-in is email and password only — there is no second factor. That makes
   * the password check and the CSRF header the whole boundary in front of an
   * account with authority over payments and member data, so both are asserted
   * here rather than assumed. A login that quietly stopped enforcing either
   * would still answer 200 to the happy path.
   */
  it('issues an admin session for the right password, and that session works', async () => {
    const login = await request(ctx.app.getHttpServer())
      .post(`${API}/admin/auth/login`)
      .set(CSRF_HEADERS)
      .send({ email: 'admin@test.example', password: 'AdminPass!2345678' });

    expect(login.status).toBe(200);

    const cookies = login.headers['set-cookie'] as unknown as string[];
    const session = cookies.find((entry) => entry.includes('gym_admin='));
    expect(session).toBeDefined();
    // HttpOnly: a script running in the portal cannot read the session it
    // authenticates with.
    expect(session).toMatch(/HttpOnly/i);

    // A working session, not merely a Set-Cookie header.
    const profile = await request(ctx.app.getHttpServer())
      .get(`${API}/admin/profile`)
      .set('Cookie', cookies);
    expect(profile.status).toBe(200);
  });

  it('refuses a wrong password, and an unknown account, identically', async () => {
    const attempt = (email: string, password: string) =>
      request(ctx.app.getHttpServer())
        .post(`${API}/admin/auth/login`)
        .set(CSRF_HEADERS)
        .send({ email, password });

    const wrongPassword = await attempt('admin@test.example', 'not-the-password');
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body.error.code).toBe('INVALID_CREDENTIALS');

    // The same answer for an account that does not exist, so the endpoint
    // cannot be used to discover who the administrator is.
    const unknownAccount = await attempt('nobody@test.example', 'not-the-password');
    expect(unknownAccount.status).toBe(401);
    expect(unknownAccount.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('still refuses a login that omits the CSRF header', async () => {
    const response = await request(ctx.app.getHttpServer())
      .post(`${API}/admin/auth/login`)
      .send({ email: 'admin@test.example', password: 'AdminPass!2345678' });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('FORBIDDEN');
  });

  it('no longer accepts a second-factor field at all', async () => {
    // The field is gone from the DTO, and the global validation pipe rejects
    // undeclared properties outright — so a stale client still sending `totp`
    // fails loudly here rather than having it silently ignored.
    const response = await request(ctx.app.getHttpServer())
      .post(`${API}/admin/auth/login`)
      .set(CSRF_HEADERS)
      .send({ email: 'admin@test.example', password: 'AdminPass!2345678', totp: '123456' });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION');
  });

  /* ====================================================================== */
  /* Authorization                                                           */
  /* ====================================================================== */

  it('refuses every new listing without an admin session', async () => {
    const attempts = [
      () => request(ctx.app.getHttpServer()).get(`${API}/admin/audit-log`),
      () => request(ctx.app.getHttpServer()).get(`${API}/admin/subscriptions`),
      () => request(ctx.app.getHttpServer()).get(`${API}/admin/enrollments`),
      () => request(ctx.app.getHttpServer()).get(`${API}/admin/profile`),
      () => request(ctx.app.getHttpServer()).patch(`${API}/admin/members/00000000-0000-4000-8000-0000000009ff`).set(CSRF_HEADERS).send({ note: 'x' }),
    ];
    for (const attempt of attempts) {
      expect((await attempt()).status).toBe(401);
    }
  });

  it('lets the administrator edit only their own account', async () => {
    // The id comes from the session: there is no field in the body that could
    // point this at another account.
    const response = await asAdmin('post', '/admin/profile').send({
      name: 'Unrelated Administrator',
    });
    expect(response.status).toBe(200);
    expect(response.body.name).toBe('Unrelated Administrator');

    const admin = (await ctx.prisma.orm.public.Users
      .where((row) => row.role.eq('ADMIN'))
      .first())!;
    expect(admin.displayName).toBe('Unrelated Administrator');
    // The three name parts are untouched: the portal has one field, and writing
    // it into a part column would mean splitting a string to fill columns
    // nothing reads separately.
    expect(admin.firstName).toBe('Studio');
  });

  /* ====================================================================== */
  /* The audit trail                                                         */
  /* ====================================================================== */

  it('pages the audit trail and filters by action in the database', async () => {
    // Something to find. The sign-in above already wrote one SIGN_IN.
    await createMember();

    const all = await asAdmin('get', '/admin/audit-log');
    expect(all.status).toBe(200);
    expect(all.body.total).toBeGreaterThan(1);
    expect(all.body.pageSize).toBeGreaterThan(0);

    const signIns = await asAdmin('get', '/admin/audit-log?action=SIGN_IN');
    expect(signIns.status).toBe(200);
    expect(signIns.body.items.length).toBeGreaterThan(0);
    expect(
      (signIns.body.items as { action: string }[]).every((row) => row.action === 'SIGN_IN'),
    ).toBe(true);
    // The filter narrowed the TOTAL, which is the one thing a browser-side
    // filter on a paginated list can never do.
    expect(signIns.body.total).toBeLessThan(all.body.total);

    const bogus = await asAdmin('get', '/admin/audit-log?action=NOT_AN_ACTION');
    expect(bogus.status).toBe(422);

    // The log carries no IP, user agent or metadata.
    const serialised = JSON.stringify(all.body);
    expect(serialised).not.toContain('userAgent');
    expect(serialised).not.toContain('"ip"');
  });

  /* ====================================================================== */
  /* Memberships                                                             */
  /* ====================================================================== */

  it('pages member account statuses and normalized names/phones without truncating the total', async () => {
    const ids: string[] = [];
    for (let index = 0; index < 13; index += 1) {
      ids.push((await createMember({ firstName: 'Sara', familyName: `Family${String.fromCharCode(65 + index)}`, phone: `+96171000${String(index).padStart(3, '0')}` })).id);
    }
    await asAdmin('patch', `/admin/members/${ids[12]}/status`).send({ status: 'SUSPENDED' }).expect(204);
    const archived = await createMember({ firstName: 'سارة', fatherName: 'أحمد', familyName: 'حداد', phone: '+96172000111' });
    await asAdmin('patch', `/admin/members/${archived.id}/status`).send({ status: 'ARCHIVED' }).expect(204);
    const first = await asAdmin('get', '/admin/members').query({ status: 'active', q: '  sArA\t ' }).expect(200);
    const second = await asAdmin('get', '/admin/members').query({ status: 'ACTIVE', q: 'Sara', page: 2 }).expect(200);
    expect(first.body).toMatchObject({ page: 1, pageSize: 10, total: 12, hasMore: true });
    expect(first.body.items).toHaveLength(10);
    expect(second.body.items).toHaveLength(2);
    expect(new Set([...first.body.items, ...second.body.items].map((row: { id: string }) => row.id)).size).toBe(12);
    const all = await asAdmin('get', '/admin/members').query({ pageSize: 100 }).expect(200);
    expect(all.body.items).toHaveLength(14);
    const suspended = await asAdmin('get', '/admin/members').query({ status: 'SUSPENDED' }).expect(200);
    expect(suspended.body.items.map((row: { id: string }) => row.id)).toEqual([ids[12]]);
    const arabic = await asAdmin('get', '/admin/members').query({ q: ' سارة\t أحمد ', status: 'ARCHIVED' }).expect(200);
    expect(arabic.body.items.map((row: { id: string }) => row.id)).toEqual([archived.id]);
    const phone = await asAdmin('get', '/admin/members').query({ q: '+961 (72) 000-111' }).expect(200);
    expect(phone.body.items.map((row: { id: string }) => row.id)).toEqual([archived.id]);
  });

  it('combines membership name, status, plan and member filters before ten-row pagination', async () => {
    const planId = CANONICAL_PLANS[0]!.id;
    const ids: string[] = [];
    let firstMemberId = '';
    for (let index = 0; index < 13; index += 1) {
      const member = await createMember({ firstName: 'Sara', familyName: `Family${String.fromCharCode(65 + index)}`, phone: `+96173000${String(index).padStart(3, '0')}` });
      if (index === 0) firstMemberId = member.id;
      const bought = await asAdmin('post', '/admin/subscriptions').send({ memberId: member.id, planId, method: 'CASH' }).expect(201);
      ids.push(bought.body.id);
    }
    const first = await asAdmin('get', '/admin/subscriptions').query({ status: 'pending_approval', planId, q: ' sArA\t ' }).expect(200);
    const second = await asAdmin('get', '/admin/subscriptions').query({ status: 'PENDING_APPROVAL', planId, q: 'Sara', page: 2 }).expect(200);
    expect(first.body).toMatchObject({ page: 1, pageSize: 10, total: 13, hasMore: true });
    expect(first.body.items).toHaveLength(10);
    expect(second.body.items).toHaveLength(3);
    expect(new Set([...first.body.items, ...second.body.items].map((row: { id: string }) => row.id)).size).toBe(13);
    const memberOnly = await asAdmin('get', '/admin/subscriptions').query({ memberId: firstMemberId }).expect(200);
    expect(memberOnly.body.items.map((row: { id: string }) => row.id)).toEqual([ids[0]]);
    const otherPlan = await asAdmin('get', '/admin/subscriptions').query({ planId: CANONICAL_PLANS[1]!.id }).expect(200);
    expect(otherPlan.body.total).toBe(0);
    const payment = first.body.items[0].paymentId;
    await asAdmin('post', `/admin/payments/${payment}/cash-confirm`).expect(204);
    const active = await asAdmin('get', '/admin/subscriptions').query({ status: 'ACTIVE', q: 'Sara', planId }).expect(200);
    expect(active.body.total).toBe(1);
    await asAdmin('post', `/admin/subscriptions/${active.body.items[0].id}/cancel`).expect(204);
    const cancelled = await asAdmin('get', '/admin/subscriptions').query({ status: 'CANCELLED', q: 'Sara', planId }).expect(200);
    expect(cancelled.body.total).toBe(1);
    const pending = await asAdmin('get', '/admin/subscriptions').query({ status: 'PENDING_APPROVAL', q: 'Sara', page: 2 }).expect(200);
    expect(pending.body).toMatchObject({ total: 12, pageSize: 10 });
  });

  it.each(['%', '_', '\\'])('searches literal %s in member and membership names without wildcard matches', async (literal) => {
    const match = await createMember({ firstName: 'Sara', familyName: 'Club', phone: '+96174000111' });
    const other = await createMember({ firstName: 'Sara', fatherName: 'Other', familyName: 'Club', phone: '+96174000222' });
    // Artificial legacy data proves wildcard escaping independently of name validation.
    await ctx.prisma.orm.public.Users.where({ id: match.userId }).update({ displayName: asVarchar<160>(`Sara ${literal} Club`) });
    await asAdmin('post', '/admin/subscriptions').send({ memberId: match.id, planId: CANONICAL_PLANS[0]!.id, method: 'CASH' }).expect(201);
    await asAdmin('post', '/admin/subscriptions').send({ memberId: other.id, planId: CANONICAL_PLANS[0]!.id, method: 'CASH' }).expect(201);
    for (const endpoint of ['members', 'subscriptions']) {
      const response = await asAdmin('get', `/admin/${endpoint}`).query({ q: literal }).expect(200);
      expect(response.body.total).toBe(1);
    }
    const phoneOnly = await asAdmin('get', '/admin/subscriptions').query({ q: '+96174000111' }).expect(200);
    expect(phoneOnly.body.total).toBe(0);
  });

  it('matches membership names stored as separate Arabic name parts and validates list filters', async () => {
    const member = await createMember({ firstName: 'سارة', fatherName: 'أحمد', familyName: 'حداد' });
    await asAdmin('post', '/admin/subscriptions').send({ memberId: member.id, planId: CANONICAL_PLANS[0]!.id, method: 'CASH' }).expect(201);
    const response = await asAdmin('get', '/admin/subscriptions').query({ q: ' سارة\t أحمد ' }).expect(200);
    expect(response.body.total).toBe(1);
    for (const endpoint of ['members', 'subscriptions']) {
      for (const query of [{ status: 'UNKNOWN' }, { page: 0 }, { pageSize: 101 }, { q: 'x'.repeat(121) }]) {
        await asAdmin('get', `/admin/${endpoint}`).query(query).expect(422);
      }
    }
    await asAdmin('get', '/admin/subscriptions').query({ planId: 'invalid' }).expect(422);
  });

  it('lists every subscription with whose it is, and filters by status', async () => {
    const member = await createMember();
    const bought = await asAdmin('post', '/admin/subscriptions').send({
      memberId: member.id,
      planId: CANONICAL_PLANS[0]!.id,
      method: 'CASH',
    });
    expect(bought.status).toBe(201);

    const list = await asAdmin('get', '/admin/subscriptions');
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);

    const row = (list.body.items as { memberName: string; priceAtPurchaseMinor: string; currencyExponent: number }[])[0]!;
    // The member's name travels with the row, so the list needs no second
    // request per line.
    expect(row.memberName).toBe('Layla Ahmad Haddad');
    // 400,000 LBP, in pounds, at the exponent the response itself carries.
    expect(row.priceAtPurchaseMinor).toBe('400000');
    expect(row.currencyExponent).toBe(0);

    const pending = await asAdmin('get', '/admin/subscriptions?status=PENDING_APPROVAL');
    expect(pending.body.total).toBe(1);
    const none = await asAdmin('get', '/admin/subscriptions?status=CANCELLED');
    expect(none.body.total).toBe(0);
  });

  /**
   * The Memberships screen's "Accept and activate" must be able to take a cash
   * membership from PENDING_APPROVAL to ACTIVE on its own. The Payments screen
   * settles the same obligation through `cash-confirm`; reaching approval from
   * the other screen used to answer 409 because only an already-PAID payment
   * was accepted. This exercises the newer branch directly: the payment starts
   * PENDING_CASH and is deliberately not touched before the approve call.
   */
  it('approves a cash membership by settling its pending payment, with both audit entries', async () => {
    const member = await createMember();
    const sold = await asAdmin('post', '/admin/subscriptions').send({
      memberId: member.id,
      planId: CANONICAL_PLANS[0]!.id,
      method: 'CASH',
    });
    expect(sold.status).toBe(201);

    // Prove the regression path is the one running, not the already-PAID branch.
    const paymentBefore = (await ctx.prisma.orm.public.Payments.first({ memberId: member.id }))!;
    const subscriptionBefore = (await ctx.prisma.orm.public.Subscriptions.first({
      id: sold.body.id,
    }))!;
    expect(paymentBefore.status).toBe('PENDING_CASH');
    expect(subscriptionBefore.status).toBe('PENDING_APPROVAL');

    const approved = await asAdmin('post', `/admin/subscriptions/${sold.body.id}/approve`);
    expect(approved.status).toBe(204);

    const admin = (await ctx.prisma.orm.public.Users
      .where((row) => row.role.eq('ADMIN'))
      .first())!;
    const payment = (await ctx.prisma.orm.public.Payments.first({ id: paymentBefore.id }))!;
    const subscription = (await ctx.prisma.orm.public.Subscriptions.first({
      id: sold.body.id,
    }))!;

    // The payment and the membership move together, by the acting admin.
    expect(payment.status).toBe('PAID');
    expect(payment.paidAt).not.toBeNull();
    expect(payment.settledById).toBe(admin.id);
    expect(subscription.status).toBe('ACTIVE');
    expect(subscription.approvedAt).not.toBeNull();
    expect(subscription.approvedById).toBe(admin.id);

    const paymentAudit = await ctx.prisma.orm.public.AuditLog
      .where((row) => row.action.eq('PAYMENT_CASH_MARKED_PAID'))
      .where((row) => row.entityId.eq(payment.id))
      .first();
    expect(paymentAudit).not.toBeNull();
    expect(paymentAudit?.entity).toBe('PAYMENT');
    expect(paymentAudit?.actorId).toBe(admin.id);

    const membershipAudit = await ctx.prisma.orm.public.AuditLog
      .where((row) => row.action.eq('MEMBERSHIP_APPROVED'))
      .where((row) => row.entityId.eq(sold.body.id))
      .first();
    expect(membershipAudit).not.toBeNull();
    expect(membershipAudit?.entity).toBe('MEMBERSHIP');
    expect(membershipAudit?.actorId).toBe(admin.id);
  });

  /* ====================================================================== */
  /* The member form                                                         */
  /* ====================================================================== */

  it('writes a corrected phone to both columns, so sign-in still resolves', async () => {
    const member = await createMember();

    const updated = await asAdmin('patch', `/admin/members/${member.id}`).send({
      firstName: 'Layla',
      fatherName: 'Ahmad',
      familyName: 'Haddad',
      phone: '+961 71 999 888',
    });
    expect(updated.status).toBe(200);

    const user = (await ctx.prisma.orm.public.Users.first({ id: member.userId }))!;
    expect(user.phone).toBe('+96171999888');
    // The normalised column is what sign-in looks an account up by. A change
    // that updated only `phone` would strand her.
    expect(user.phoneNormalized).not.toBe('+96170123456');
    expect(user.phoneNormalized).toContain('96171999888');
  });

  it('refuses a phone another account already holds', async () => {
    await createMember();
    const second = await createMember({ phone: '+96170333444', firstName: 'Nadia', familyName: 'Salem' });

    const clash = await asAdmin('patch', `/admin/members/${second.id}`).send({
      phone: '+96170123456',
    });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('PHONE_ALREADY_USED');
  });

  it('clears a full birth date when the desk records a bare year', async () => {
    const member = await createMember();

    // The database allows a date or a year and not both, so this is the write
    // that would fail if the year were set without clearing the date.
    await ctx.prisma.orm.public.Members.where({ id: member.id }).update({
      birthDate: '1994-03-02',
    });

    const updated = await asAdmin('patch', `/admin/members/${member.id}`).send({
      birthYear: 1994,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.birthYear).toBe(1994);

    const row = (await ctx.prisma.orm.public.Members.first({ id: member.id }))!;
    expect(row.birthYear).toBe(1994);
    expect(row.birthDate).toBeNull();
  });

  it('derives the display name from all three stored name parts', async () => {
    // The columns hold parts, but the desk types one string. A name that does
    // not split must not come back mangled.
    const created = await createMember({
      firstName: 'Madonna',
      fatherName: 'Ahmad',
      familyName: 'Madonna',
      phone: '+96170555666',
    });

    const list = await asAdmin('get', '/admin/members?q=Madonna');
    const row = (list.body.items as { id: string; displayName: string }[]).find(
      (item) => item.id === created.id,
    );
    expect(row?.displayName).toBe('Madonna Ahmad Madonna');
  });

  it('leaves the fields a partial correction did not mention', async () => {
    const member = await createMember();
    await asAdmin('patch', `/admin/members/${member.id}`).send({ note: 'Prefers mornings' });

    const before = (await ctx.prisma.orm.public.Users.first({ id: member.userId }))!;
    await asAdmin('patch', `/admin/members/${member.id}`).send({ emergencyContact: '+96170000001' });

    const after = (await ctx.prisma.orm.public.Users.first({ id: member.userId }))!;
    expect(after.phone).toBe(before.phone);
    expect(after.displayName).toBe(before.displayName);

    const row = (await ctx.prisma.orm.public.Members.first({ id: member.id }))!;
    expect(row.note).toBe('Prefers mornings');
    expect(row.emergencyContact).toBe('+96170000001');
  });

  /* ====================================================================== */
  /* Enrollments                                                             */
  /* ====================================================================== */

  it('lists every place across classes, and narrows to one class on request', async () => {
    const first = await asAdmin('post', '/admin/classes').send({
      title: { en: 'Pilates', ar: 'بيلاتس' },
      description: { en: 'Mat work.', ar: 'تمارين أرضية.' },
      coachLabel: { en: 'Coach', ar: 'مدرّبة' },
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
      durationMinutes: 60,
      enrollmentDeadline: new Date(Date.now() + 43_200_000).toISOString(),
      minParticipants: 1,
      maxParticipants: 8,
      priceMinor: '1500',
      currencyCode: 'USD',
    });
    expect(first.status).toBe(201);

    const second = await asAdmin('post', '/admin/classes').send({
      title: { en: 'Boxing', ar: 'ملاكمة' },
      description: { en: 'Pads.', ar: 'وسائد.' },
      coachLabel: { en: 'Coach', ar: 'مدرّبة' },
      startsAt: new Date(Date.now() + 172_800_000).toISOString(),
      durationMinutes: 45,
      enrollmentDeadline: new Date(Date.now() + 86_400_000).toISOString(),
      minParticipants: 1,
      maxParticipants: 8,
      priceMinor: '1500',
      currencyCode: 'USD',
    });
    expect(second.status).toBe(201);

    // Two classes published so a place can be taken.
    for (const id of [first.body.id, second.body.id]) {
      await asAdmin('post', `/admin/classes/${id}/status`).send({ status: 'OPEN' });
    }

    // A place needs an entitlement. The $55 plan includes every class, so the
    // desk sells it first and the two reservations below are plan-covered — and
    // therefore raise no fee, which is the rule this also exercises.
    const member = await createMember();
    const sold = await asAdmin('post', '/admin/subscriptions').send({
      memberId: member.id,
      planId: CANONICAL_PLANS[5]!.id,
      method: 'CASH',
    });
    expect(sold.status).toBe(201);
    await ctx.prisma.orm.public.Payments
      .where({ memberId: member.id })
      .updateAll({ status: 'PAID', paidAt: ts(new Date()) });
    const approved = await asAdmin('post', `/admin/subscriptions/${sold.body.id}/approve`);
    // Approve answers 204: the activation succeeded and there is no body to return.
    expect(approved.status).toBe(204);

    for (const id of [first.body.id, second.body.id]) {
      const placed = await asAdmin('post', `/admin/classes/${id}/enrollments`).send({
        memberId: member.id,
      });
      expect(placed.status).toBe(201);
    }

    const all = await asAdmin('get', '/admin/enrollments');
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);

    const oneClass = await asAdmin('get', `/admin/enrollments?sessionId=${first.body.id}`);
    expect(oneClass.body.total).toBe(1);
    expect((oneClass.body.items as { sessionId: string }[])[0]!.sessionId).toBe(first.body.id);

    // A place is ACCEPTED the moment it is reserved. The obsolete PENDING and
    // APPROVED values are gone, and nothing reintroduces them.
    expect(
      (all.body.items as { status: string }[]).every((row) => row.status === 'ACCEPTED'),
    ).toBe(true);
  });

  /* ====================================================================== */
  /* Currencies                                                              */
  /* ====================================================================== */

  it('serves the currency exponents through the same endpoint both portals read', async () => {
    const response = await request(ctx.app.getHttpServer()).get(`${API}/currencies`);
    expect(response.status).toBe(200);

    const byCode = Object.fromEntries(
      (response.body as { code: string; exponent: number }[]).map((row) => [row.code, row.exponent]),
    );
    // What the fee schedule needs: 400,000 LBP has no decimal places, $55 has
    // two. No rate table is kept anywhere else.
    expect(byCode['LBP']).toBe(0);
    expect(byCode['USD']).toBe(2);
  });
});
