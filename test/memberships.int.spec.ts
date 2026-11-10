import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import { Temporal } from 'temporal-polyfill';
import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { and } from '@prisma/orm-postgres/orm-client';
import { hashPassword } from '../src/core/auth/password';
import { asTimestamp, asVarchar, type JsonValue } from '../src/core/prisma/types';
import { MembershipsService } from '../src/domain/memberships/memberships.service';
import { ClassPricingService } from '../src/domain/classes/class-pricing.service';
import { activationPeriod, isSubscriptionUsable } from '../src/domain/memberships/subscription-period';
import { GYM_TIME_ZONE } from '../src/core/util/dates';
import { CSRF_HEADERS, createTestApp, resetDatabase, type TestContext } from './helpers/test-app';

const API = '/api/v1';
// This purchase crosses Beirut's autumn DST change before its expiration date.
const PURCHASE_TIME = new Date('2026-10-10T14:00:00.000Z');
const DAY = 86_400_000;

function beirutDate(instant: Date | string): string {
  return Temporal.Instant.from(new Date(instant).toISOString())
    .toZonedDateTimeISO(GYM_TIME_ZONE).toPlainDate().toString();
}

function midnightAfter(expiresOn: string): Date {
  return new Date(Temporal.PlainDate.from(expiresOn).add({ days: 1 })
    .toZonedDateTime({ timeZone: GYM_TIME_ZONE, plainTime: { hour: 0 } }).toInstant().toString());
}

type StoredPeriod = {
  status: string; startsAt: string | null; endsAt: string | null;
  paidPeriodStartsAt: string | null; durationDaysAtPurchase: number;
};

function expectExpiration(period: StoredPeriod, expiresOn: string) {
  const boundary = midnightAfter(expiresOn);
  expect(new Date(period.endsAt!).toISOString()).toBe(boundary.toISOString());
  expect(beirutDate(new Date(boundary.getTime() - 1))).toBe(expiresOn);
  expect(isSubscriptionUsable(period, new Date(boundary.getTime() - 1))).toBe(true);
  expect(isSubscriptionUsable(period, boundary)).toBe(false);
}

function calendarExtension(period: StoredPeriod, fromDate: string): number {
  const expiresOn = beirutDate(new Date(Date.parse(period.endsAt!) - 1));
  return Temporal.PlainDate.from(expiresOn).since(fromDate).days;
}

describe('memberships (integration)', () => {
  let ctx: TestContext;
  let memberships: MembershipsService;
  let planId: string;
  let adminCookies: string[];

  const PLAN_PRICE_USD = 5500n; // $55.00
  const PLAN_DAYS = 30;

  beforeAll(async () => {
    ctx = await createTestApp();
    memberships = ctx.app.get(MembershipsService);
  });

  afterAll(async () => {
    await ctx.close();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  beforeEach(async () => {
    // Freeze only Date: real PostgreSQL/HTTP/timer callbacks must keep running.
    jest.useFakeTimers({
      now: PURCHASE_TIME,
      doNotFake: [
        'hrtime', 'nextTick', 'performance', 'queueMicrotask',
        'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
        'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
      ],
    });
    await resetDatabase(ctx.prisma);

    const plan = await ctx.prisma.orm.public.MembershipPlans.create({
      name: { en: 'Special Offer', ar: 'عرض خاص' },
      description: { en: 'Everything', ar: 'كل شيء' },
      period: 'MONTHLY',
      durationDays: PLAN_DAYS,
      priceMinor: PLAN_PRICE_USD,
      currencyCode: asVarchar<3>('USD'),
      entitlementMode: 'INCLUDED',
      includedPerCycle: null,
      benefits: [],
      limitations: [],
      featured: true,
      status: 'PUBLISHED',
      updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
    });
    planId = plan.id;

    // The admin account has no signup endpoint; it is created directly, as the
    // seed does.
    const { hash, params } = await hashPassword('AdminPass!2345678');
    const admin = await ctx.prisma.runInTransaction(async (tx) => {
      const user = await tx.orm.public.Users.create({
        role: 'ADMIN',
        firstName: asVarchar<80>('Studio'),
        fatherName: asVarchar<80>(''),
        familyName: asVarchar<80>('Owner'),
        email: asVarchar<254>('admin@test.example'),
        emailNormalized: asVarchar<254>('admin@test.example'),
        phone: asVarchar<32>('+96170000000'),
        phoneNormalized: asVarchar<20>('+96170000000'),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });
      await tx.orm.public.Credentials.create({
        userId: user.id,
        passwordHash: asVarchar<255>(hash),
        params: params as unknown as JsonValue,
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });
      return user;
    });
    expect(admin.role).toBe('ADMIN');

    const login = await request(ctx.app.getHttpServer())
      .post(`${API}/admin/auth/login`)
      .set(CSRF_HEADERS)
      .send({ email: 'admin@test.example', password: 'AdminPass!2345678' });
    expect(login.status).toBe(200);
    adminCookies = login.headers['set-cookie'] as unknown as string[];
  });

  /** Registers a member through the real signup path and returns her session. */
  async function signUpMember(phone: string) {
    const response = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/signup`)
      .set(CSRF_HEADERS)
      .send({
        firstName: 'Rita',
        fatherName: `Elias ${phone.replace(/\D/g, '').replace(/\d/g, digit => String.fromCharCode(65 + Number(digit)))}`,
        familyName: 'Khoury',
        phone,
        password: 'Str0ngPass!23',
        confirmPassword: 'Str0ngPass!23',
      });
    expect(response.status).toBe(201);

    const user = await ctx.prisma.orm.public.Users
      .where((row) => row.phoneNormalized.eq(asVarchar<20>(phone)))
      .include('members')
      .first();
    expect(user).not.toBeNull();

    return {
      memberId: user!.members!.id,
      cookies: response.headers['set-cookie'] as unknown as string[],
    };
  }

  function requestMembership(cookies: string[], method: 'CASH' | 'WHISH' = 'CASH') {
    return request(ctx.app.getHttpServer())
      .post(`${API}/me/subscriptions`)
      .set(CSRF_HEADERS)
      .set('Cookie', cookies)
      .send({ planId, method });
  }

  function additionalPlan(name = 'Pilates', durationDays = PLAN_DAYS) {
    return ctx.prisma.orm.public.MembershipPlans.create({
      name: { en: name, ar: name }, description: { en: '', ar: '' }, period: 'MONTHLY',
      durationDays, priceMinor: 5500n, currencyCode: asVarchar<3>('USD'), entitlementMode: 'NONE',
      benefits: [], limitations: [], status: 'PUBLISHED', updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
    });
  }

  function expectImmediatePeriod(period: StoredPeriod) {
    expect(new Date(period.startsAt!)).toEqual(PURCHASE_TIME);
    expect(new Date(period.paidPeriodStartsAt!)).toEqual(PURCHASE_TIME);
    expect(beirutDate(period.startsAt!)).toBe('2026-10-10');
    expect(period.durationDaysAtPurchase).toBe(PLAN_DAYS);
    expect(calendarExtension(period, beirutDate(period.paidPeriodStartsAt!))).toBe(PLAN_DAYS);
    expectExpiration(period, '2026-11-09');
    expect(new Date(period.endsAt!).toISOString()).toBe('2026-11-09T22:00:00.000Z');
  }

  /* ================================================================== */
  /* Historical snapshots                                                */
  /* ================================================================== */

  describe('historical snapshots', () => {
    it('records what was bought, at the price it was bought for', async () => {
      const member = await signUpMember('+96171111111');

      const response = await requestMembership(member.cookies);
      expect(response.status).toBe(201);

      expect(response.body.isRenewal).toBe(false);
      expect(response.body.priceAtPurchaseMinor).toBe(PLAN_PRICE_USD.toString());
      expect(response.body.currencyAtPurchase).toBe('USD');
      expect(response.body.durationDaysAtPurchase).toBe(PLAN_DAYS);
      expect(response.body.planNameSnapshot).toEqual({ en: 'Special Offer', ar: 'عرض خاص' });
      expect(response.body.entitlementSnapshot).toMatchObject({ mode: 'INCLUDED' });
    });

    it('does NOT let a later plan edit rewrite what a member already bought', async () => {
      const member = await signUpMember('+96171111112');
      const created = await requestMembership(member.cookies);
      const subscriptionId = created.body.id as string;

      // The gym reissues the catalogue: 45 days for $99.
      await ctx.prisma.orm.public.MembershipPlans.where({ id: planId }).update({
        durationDays: 45,
        priceMinor: 9900n,
        name: { en: 'Renamed', ar: 'مُعاد' },
      });

      const stored = await ctx.prisma.orm.public.Subscriptions.first({ id: subscriptionId });
      expect(stored).not.toBeNull();

      expect(stored!.durationDaysAtPurchase).toBe(PLAN_DAYS);
      expect(stored!.priceAtPurchaseMinor).toBe(PLAN_PRICE_USD);
      expect(stored!.planNameSnapshot).toEqual({ en: 'Special Offer', ar: 'عرض خاص' });
    });

    it('activates with the SNAPSHOT duration, not the live plan duration', async () => {
      const member = await signUpMember('+96171111113');
      const created = await requestMembership(member.cookies);
      const subscriptionId = created.body.id as string;

      const payment = await ctx.prisma.orm.public.Payments
        .where((row) => row.subscriptionId.eq(subscriptionId))
        .first();
      expect(payment).not.toBeNull();

      // The plan changes to 45 days BEFORE the cash is confirmed.
      await ctx.prisma.orm.public.MembershipPlans.where({ id: planId }).update({
        durationDays: 45,
      });

      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${payment!.id}/cash-confirm`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .expect(204);

      const activated = await ctx.prisma.orm.public.Subscriptions.first({ id: subscriptionId });
      expect(activated).not.toBeNull();

      expect(activated!.status).toBe('ACTIVE');
      // The snapshot adds 30 calendar dates, with the entire final date included.
      expectImmediatePeriod(activated!);
    });

    it('keeps the entitlement snapshot even after the plan entitlement changes', async () => {
      const member = await signUpMember('+96171111114');
      const created = await requestMembership(member.cookies);

      await ctx.prisma.orm.public.MembershipPlans.where({ id: planId }).update({
        entitlementMode: 'NONE',
        includedPerCycle: 3,
      });

      const stored = await ctx.prisma.orm.public.Subscriptions.first({ id: created.body.id });
      expect(stored).not.toBeNull();
      expect(stored!.entitlementSnapshot).toMatchObject({
        mode: 'INCLUDED',
        includedPerCycle: null,
      });
    });
  });

  /* ================================================================== */
  /* Renewal                                                             */
  /* ================================================================== */

  describe('renewal', () => {
    it('activates a second plan without expiring or chaining from the first plan', async () => {
      const member = await signUpMember('+96171111999');
      const first = await requestMembership(member.cookies);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${first.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const firstActive = await ctx.prisma.orm.public.Subscriptions.first({ id: first.body.id });
      const secondPlan = await additionalPlan();
      const second = await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies)
        .send({ memberId: member.memberId, planId: secondPlan.id, method: 'CASH' }).expect(201);
      expect(second.body.isRenewal).toBe(false);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${second.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const active = await ctx.prisma.orm.public.Subscriptions.where({ memberId: member.memberId })
        .where((row) => row.status.eq('ACTIVE')).all();
      expect(active).toHaveLength(2);
      const secondActive = active.find((row) => row.id === second.body.id)!;
      expect(new Date(secondActive.startsAt!).getTime()).toBeLessThan(new Date(firstActive!.endsAt!).getTime());
      expect(new Date(active.find((row) => row.id === first.body.id)!.endsAt!).getTime()).toBe(new Date(firstActive!.endsAt!).getTime());
    });

    it('extends an early same-plan renewal without losing today’s check-in eligibility', async () => {
      const member = await signUpMember('+96171111121');

      // First membership, paid at the desk.
      const first = await requestMembership(member.cookies);
      const firstPayment = await ctx.prisma.orm.public.Payments
        .where((row) => row.subscriptionId.eq(first.body.id))
        .first();
      expect(firstPayment).not.toBeNull();
      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${firstPayment!.id}/cash-confirm`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .expect(204);

      const oldPeriod = activationPeriod(new Date(PURCHASE_TIME.getTime() - 25 * DAY), PLAN_DAYS, null, null);
      await ctx.prisma.orm.public.Subscriptions.where({ id: first.body.id }).update({
        startsAt: asTimestamp<TimestamptzString<6>>(oldPeriod.startsAt),
        endsAt: asTimestamp<TimestamptzString<6>>(oldPeriod.endsAt),
        paidPeriodStartsAt: asTimestamp<TimestamptzString<6>>(oldPeriod.paidPeriodStartsAt),
      });
      const firstActive = await ctx.prisma.orm.public.Subscriptions.first({ id: first.body.id });
      expect(firstActive).not.toBeNull();
      expect(firstActive!.status).toBe('ACTIVE');

      // Renew while the first is still running.
      const renewal = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/subscriptions`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies)
        .send({ memberId: member.memberId, planId, method: 'CASH' });
      expect(renewal.status).toBe(201);
      expect(renewal.body.isRenewal).toBe(true);

      const renewalPayment = await ctx.prisma.orm.public.Payments
        .where((row) => row.subscriptionId.eq(renewal.body.id))
        .first();
      expect(renewalPayment).not.toBeNull();
      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${renewalPayment!.id}/cash-confirm`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .expect(204);

      const renewalActive = await ctx.prisma.orm.public.Subscriptions.first({ id: renewal.body.id });
      const firstAfter = await ctx.prisma.orm.public.Subscriptions.first({ id: first.body.id });
      expect(renewalActive).not.toBeNull();
      expect(firstAfter).not.toBeNull();

      // The replacement carries current access; the purchased days extend the end.
      expect(new Date(renewalActive!.startsAt!).getTime()).toBe(new Date(firstActive!.startsAt!).getTime());
      expect(new Date(renewalActive!.paidPeriodStartsAt!)).toEqual(oldPeriod.endsAt);
      expectExpiration(renewalActive!, '2026-11-14');
      expect(calendarExtension(renewalActive!, beirutDate(new Date(oldPeriod.endsAt.getTime() - 1)))).toBe(PLAN_DAYS);
      // ...and the previous one is no longer ACTIVE, so the partial unique
      // index holds and the member never has two live memberships.
      expect(firstAfter!.status).toBe('EXPIRED');

      const activeCount = (await ctx.prisma.orm.public.Subscriptions
        .where((row) => and(row.memberId.eq(member.memberId), row.status.eq('ACTIVE')))
        .aggregate((aggregate) => ({ n: aggregate.count() }))).n;
      expect(activeCount).toBe(1);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/attendance/check-in`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies)
        .send({ memberId: member.memberId, subscriptionId: renewalActive!.id }).expect(201);

      // A delayed callback for the superseded period must not replace the
      // current renewal or restart the old period.
      expect(await ctx.prisma.runInTransaction((tx) =>
        memberships.activate(tx, first.body.id as string, null),
      )).toBe(false);
      const currentAfterReplay = await ctx.prisma.orm.public.Subscriptions.first({ id: renewal.body.id });
      const oldAfterReplay = await ctx.prisma.orm.public.Subscriptions.first({ id: first.body.id });
      expect(currentAfterReplay!.status).toBe('ACTIVE');
      expect(currentAfterReplay!.startsAt).toBe(renewalActive!.startsAt);
      expect(currentAfterReplay!.endsAt).toBe(renewalActive!.endsAt);
      expect(oldAfterReplay!.status).toBe('EXPIRED');

      // Another early renewal adds exactly the purchased calendar dates again.
      // It must not add an extra expiration day on each replacement.
      const third = await requestMembership(member.cookies).expect(201);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${third.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const thirdActive = await ctx.prisma.orm.public.Subscriptions.first({ id: third.body.id });
      expect(thirdActive!.durationDaysAtPurchase).toBe(PLAN_DAYS);
      expect(new Date(thirdActive!.startsAt!)).toEqual(oldPeriod.startsAt);
      expect(new Date(thirdActive!.paidPeriodStartsAt!)).toEqual(new Date(renewalActive!.endsAt!));
      expectExpiration(thirdActive!, '2026-12-14');
      expect(calendarExtension(thirdActive!, beirutDate(new Date(oldPeriod.endsAt.getTime() - 1)))).toBe(2 * PLAN_DAYS);
    });

    it.each(['ADMIN', 'MEMBER'] as const)('schedules a different plan through %s and keeps the current plan usable', async (audience) => {
      const member = await signUpMember('+96171111888');
      const first = await requestMembership(member.cookies);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${first.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const firstActive = await ctx.prisma.orm.public.Subscriptions.first({ id: first.body.id });
      const secondPlan = await additionalPlan();
      const second = await request(ctx.app.getHttpServer())
        .post(`${API}/${audience === 'ADMIN' ? 'admin' : 'me'}/subscriptions`)
        .set(CSRF_HEADERS).set('Cookie', audience === 'ADMIN' ? adminCookies : member.cookies)
        .send({ ...(audience === 'ADMIN' ? { memberId: member.memberId } : {}), planId: secondPlan.id, method: 'CASH', startTiming: 'AFTER_CURRENT' })
        .expect(201);
      expect(second.body.isRenewal).toBe(false);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${second.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const scheduled = await ctx.prisma.orm.public.Subscriptions.first({ id: second.body.id });
      const previous = await ctx.prisma.orm.public.Subscriptions.first({ id: first.body.id });
      expect(previous!.status).toBe('ACTIVE');
      expect(previous!.endsAt).toBe(firstActive!.endsAt);
      expect(scheduled!.status).toBe('ACTIVE');
      expect(new Date(scheduled!.startsAt!).getTime()).toBe(new Date(previous!.endsAt!).getTime());
      expect(new Date(scheduled!.paidPeriodStartsAt!)).toEqual(new Date(scheduled!.startsAt!));
      expect(scheduled!.durationDaysAtPurchase).toBe(PLAN_DAYS);
      expectExpiration(scheduled!, '2026-12-09');
      expect(calendarExtension(scheduled!, beirutDate(new Date(Date.parse(previous!.endsAt!) - 1)))).toBe(PLAN_DAYS);
      expect((await memberships.currentForMember(member.memberId))!.id).toBe(previous!.id);
      const pricing = ctx.app.get(ClassPricingService);
      expect((await pricing.resolveForMember(ctx.prisma, member.memberId, { priceMinor: 1500n, currencyCode: 'USD' })).access.mode).toBe('INCLUDED');
      const checkIn = (subscriptionId: string) => request(ctx.app.getHttpServer()).post(`${API}/admin/attendance/check-in`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).send({ memberId: member.memberId, subscriptionId });
      const premature = await checkIn(scheduled!.id);
      expect(premature.status).toBe(409);
      expect(premature.body.error.code).toBe('MEMBERSHIP_NOT_ACTIVE');
      const visit = await checkIn(previous!.id).expect(201);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/attendance/${visit.body.id}/check-out`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).send({}).expect(200);
      expect(await memberships.expireDue()).toBe(0);

      // Advance to the actual exclusive boundary without modifying either paid cycle.
      const boundary = new Date(previous!.endsAt!);
      jest.setSystemTime(new Date(boundary.getTime() - 1));
      expect((await memberships.currentForMember(member.memberId))!.id).toBe(previous!.id);
      expect(await memberships.expireDue()).toBe(0);
      jest.setSystemTime(boundary);
      // The previous admin session has naturally expired during this month.
      const login = await request(ctx.app.getHttpServer()).post(`${API}/admin/auth/login`)
        .set(CSRF_HEADERS).send({ email: 'admin@test.example', password: 'AdminPass!2345678' }).expect(200);
      adminCookies = login.headers['set-cookie'] as unknown as string[];
      expect((await memberships.currentForMember(member.memberId))!.id).toBe(scheduled!.id);
      expect((await pricing.resolveForMember(ctx.prisma, member.memberId, { priceMinor: 1500n, currencyCode: 'USD' })).access.mode).toBe('NONE');
      await checkIn(previous!.id).expect(409);
      await checkIn(scheduled!.id).expect(201);
      expect(await memberships.expireDue()).toBe(1);
      expect((await ctx.prisma.orm.public.Subscriptions.first({ id: scheduled!.id }))!.status).toBe('ACTIVE');
    });

    it.each([false, true])('preserves the current class allowance on early renewal and resets it at the paid-cycle boundary (legacy: %s)', async (legacy) => {
      const member = await signUpMember('+96171111890');
      await ctx.prisma.orm.public.MembershipPlans.where({ id: planId }).update({ includedPerCycle: 1 });
      const first = await requestMembership(member.cookies).expect(201);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${first.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const now = Date.now();
      const oldPeriod = activationPeriod(new Date(now - 25 * DAY), PLAN_DAYS, null, null);
      // A real legacy row keeps a time-of-day end and a null paid snapshot.
      // Its next Beirut midnight must still link to the new renewal's cycle.
      const storedEnd = legacy ? new Date('2026-10-15T14:00:00.000Z') : oldPeriod.endsAt;
      await ctx.prisma.orm.public.Subscriptions.where({ id: first.body.id }).update({
        startsAt: asTimestamp<TimestamptzString<6>>(oldPeriod.startsAt),
        endsAt: asTimestamp<TimestamptzString<6>>(storedEnd),
        paidPeriodStartsAt: legacy ? null : asTimestamp<TimestamptzString<6>>(oldPeriod.paidPeriodStartsAt),
      });
      const session = await ctx.prisma.orm.public.ClassSessions.create({
        title: { en: 'Pilates', ar: 'بيلاتس' }, description: { en: '', ar: '' }, coachLabel: { en: 'Coach', ar: 'مدربة' },
        startsAt: asTimestamp<TimestamptzString<6>>(new Date(now + 86_400_000)), durationMinutes: 60,
        enrollmentDeadline: asTimestamp<TimestamptzString<6>>(new Date(now + 3_600_000)),
        minParticipants: 1, maxParticipants: 10, status: 'CONFIRMED', priceMinor: 1500n, currencyCode: asVarchar<3>('USD'),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });
      await ctx.prisma.orm.public.ClassEnrollments.create({
        memberId: member.memberId, sessionId: session.id, status: 'ACCEPTED', coveredByPlan: true, source: 'MEMBER',
        requestedAt: asTimestamp<TimestamptzString<6>>(new Date(now - 86_400_000)),
      });
      // The renewal buys a different allowance, but the old cycle still governs today.
      await ctx.prisma.orm.public.MembershipPlans.where({ id: planId }).update({ includedPerCycle: 2 });
      const renewal = await requestMembership(member.cookies).expect(201);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${renewal.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const pricing = ctx.app.get(ClassPricingService);
      const resolve = () => pricing.resolveForMember(ctx.prisma, member.memberId, { priceMinor: 1500n, currencyCode: 'USD' });
      const beforeBoundary = await resolve();
      expect(beforeBoundary.access.remaining).toBe(0);
      expect(beforeBoundary.coveredByPlan).toBe(false);
      const renewed = await ctx.prisma.orm.public.Subscriptions.first({ id: renewal.body.id });
      expect(renewed!.entitlementSnapshot).toMatchObject({ includedPerCycle: 2 });
      expect(new Date(renewed!.paidPeriodStartsAt!)).toEqual(oldPeriod.endsAt);
      jest.setSystemTime(new Date(oldPeriod.endsAt.getTime() - 1));
      expect((await resolve()).access.remaining).toBe(0);
      jest.setSystemTime(oldPeriod.endsAt);
      const nextCycle = await resolve();
      expect(nextCycle.access.remaining).toBe(2);
      expect(nextCycle.coveredByPlan).toBe(true);
    });

    it('chains a different plan from the latest of multiple active plans', async () => {
      const member = await signUpMember('+96171111891');
      const first = await requestMembership(member.cookies).expect(201);
      const approve = (id: string) => request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      await approve(first.body.id as string);
      const laterPlan = await additionalPlan('Yoga', 45);
      const later = await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies)
        .send({ memberId: member.memberId, planId: laterPlan.id, method: 'CASH' }).expect(201);
      await approve(later.body.id as string);
      const laterActive = await ctx.prisma.orm.public.Subscriptions.first({ id: later.body.id });
      const nextPlan = await additionalPlan();
      const next = await request(ctx.app.getHttpServer()).post(`${API}/me/subscriptions`)
        .set(CSRF_HEADERS).set('Cookie', member.cookies)
        .send({ planId: nextPlan.id, method: 'CASH', startTiming: 'AFTER_CURRENT' }).expect(201);
      await approve(next.body.id as string);
      const scheduled = await ctx.prisma.orm.public.Subscriptions.first({ id: next.body.id });
      expect(new Date(scheduled!.startsAt!).getTime()).toBe(new Date(laterActive!.endsAt!).getTime());
      expect((await ctx.prisma.orm.public.Subscriptions.where({ memberId: member.memberId }).where((s) => s.status.eq('ACTIVE')).all())).toHaveLength(3);
    });

    it('starts immediately when after-current is requested without an active plan', async () => {
      const member = await signUpMember('+96171111889');
      const created = await request(ctx.app.getHttpServer()).post(`${API}/me/subscriptions`)
        .set(CSRF_HEADERS).set('Cookie', member.cookies)
        .send({ planId, method: 'CASH', startTiming: 'AFTER_CURRENT' }).expect(201);
      expect(created.body.startsAt).toBeNull();
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${created.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const active = await ctx.prisma.orm.public.Subscriptions.first({ id: created.body.id });
      expectImmediatePeriod(active!);
    });

    it('starts a fresh period after an expired subscription and preserves its history', async () => {
      const member = await signUpMember('+96171111125');
      const first = await requestMembership(member.cookies);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${first.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const oldEnd = midnightAfter('2026-10-09');
      const oldStart = new Date(PURCHASE_TIME.getTime() - 31 * DAY);
      await ctx.prisma.orm.public.Subscriptions.where({ id: first.body.id }).update({
        status: 'EXPIRED',
        startsAt: asTimestamp<TimestamptzString<6>>(oldStart),
        endsAt: asTimestamp<TimestamptzString<6>>(oldEnd),
        paidPeriodStartsAt: asTimestamp<TimestamptzString<6>>(oldStart),
      });

      const next = await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies)
        .send({ memberId: member.memberId, planId, method: 'CASH' }).expect(201);
      expect(next.body.isRenewal).toBe(false);
      await request(ctx.app.getHttpServer()).post(`${API}/admin/subscriptions/${next.body.id}/approve`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).expect(204);
      const current = await ctx.prisma.orm.public.Subscriptions.first({ id: next.body.id });
      const previous = await ctx.prisma.orm.public.Subscriptions.first({ id: first.body.id });
      expect(current!.status).toBe('ACTIVE');
      expectImmediatePeriod(current!);
      expect(previous!.status).toBe('EXPIRED');
      expect(new Date(previous!.endsAt!).getTime()).toBe(oldEnd.getTime());
    });

    it('applies concurrent activation callbacks only once', async () => {
      const member = await signUpMember('+96171111126');
      const created = await requestMembership(member.cookies);
      const applied = await Promise.all([
        ctx.prisma.runInTransaction((tx) => memberships.activate(tx, created.body.id as string, null)),
        ctx.prisma.runInTransaction((tx) => memberships.activate(tx, created.body.id as string, null)),
      ]);
      expect(applied.filter(Boolean)).toHaveLength(1);
      const notifications = await ctx.prisma.orm.public.Notifications
        .where((row) => and(row.memberId.eq(member.memberId), row._type.eq('MEMBERSHIP_APPROVED')))
        .all();
      expect(notifications).toHaveLength(1);
      const approvals = await ctx.prisma.orm.public.AuditLog
        .where({ entityId: created.body.id as string, action: 'MEMBERSHIP_APPROVED' }).all();
      expect(approvals).toHaveLength(1);
    });

    it('allows one ACTIVE membership plus one pending request', async () => {
      const member = await signUpMember('+96171111122');
      const first = await requestMembership(member.cookies);
      const payment = await ctx.prisma.orm.public.Payments
        .where((row) => row.subscriptionId.eq(first.body.id))
        .first();
      expect(payment).not.toBeNull();
      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${payment!.id}/cash-confirm`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .expect(204);

      await requestMembership(member.cookies).expect(201);
    });

    it('refuses a second pending request while one is in flight', async () => {
      const member = await signUpMember('+96171111123');
      await requestMembership(member.cookies).expect(201);

      const second = await requestMembership(member.cookies);
      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe('CONFLICT');
    });

    it('is idempotent: activating an already-active membership changes nothing', async () => {
      const member = await signUpMember('+96171111124');
      const created = await requestMembership(member.cookies);
      const payment = await ctx.prisma.orm.public.Payments
        .where((row) => row.subscriptionId.eq(created.body.id))
        .first();
      expect(payment).not.toBeNull();

      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${payment!.id}/cash-confirm`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .expect(204);

      const before = await ctx.prisma.orm.public.Subscriptions.first({ id: created.body.id });
      expect(before).not.toBeNull();
      // A duplicate settlement callback must not extend the period again.
      const applied = await ctx.prisma.runInTransaction((tx) =>
        memberships.activate(tx, created.body.id as string, null),
      );
      expect(applied).toBe(false);

      const after = await ctx.prisma.orm.public.Subscriptions.first({ id: created.body.id });
      expect(after).not.toBeNull();
      expect(new Date(after!.endsAt!).getTime()).toBe(new Date(before!.endsAt!).getTime());
    });
  });

  /* ================================================================== */
  /* Expiry                                                              */
  /* ================================================================== */

  describe('expiry job', () => {
    async function makeActiveMembership(phone: string, expiresOn: string, normalized = false) {
      const member = await signUpMember(phone);
      const created = await requestMembership(member.cookies);
      const subscriptionId = created.body.id as string;
      const expiration = Temporal.PlainDate.from(expiresOn);
      const start = new Date(expiration.subtract({ days: PLAN_DAYS })
        .toZonedDateTime({ timeZone: GYM_TIME_ZONE, plainTime: { hour: 12 } }).toInstant().toString());
      // A null snapshot preserves a legacy inclusive expiration date, even if
      // its old time of day has passed. New rows store the exclusive midnight.
      const end = normalized ? midnightAfter(expiresOn) : new Date(expiration
        .toZonedDateTime({ timeZone: GYM_TIME_ZONE, plainTime: { hour: 12 } }).toInstant().toString());

      await ctx.prisma.orm.public.Subscriptions.where({ id: subscriptionId }).update({
        status: 'ACTIVE',
        startsAt: asTimestamp<TimestamptzString<6>>(start),
        endsAt: asTimestamp<TimestamptzString<6>>(end),
        paidPeriodStartsAt: normalized ? asTimestamp<TimestamptzString<6>>(start) : null,
      });
      return { ...member, subscriptionId };
    }

    it('lapses a membership whose period has ended', async () => {
      const { subscriptionId } = await makeActiveMembership(
        '+96171111131',
        '2026-10-09',
      );

      const affected = await memberships.expireDue();
      expect(affected).toBe(1);

      const after = await ctx.prisma.orm.public.Subscriptions.first({ id: subscriptionId });
      expect(after).not.toBeNull();
      expect(after!.status).toBe('EXPIRED');
    });

    it('leaves a membership valid throughout its legacy expiration date', async () => {
      const { subscriptionId } = await makeActiveMembership('+96171111132', '2026-10-10');
      const stored = await ctx.prisma.orm.public.Subscriptions.first({ id: subscriptionId });
      expect(new Date(stored!.endsAt!).getTime()).toBeLessThan(Date.now());
      expect(isSubscriptionUsable(stored!)).toBe(true);

      expect(await memberships.expireDue()).toBe(0);
    });

    it('is idempotent — a second run changes nothing', async () => {
      await makeActiveMembership('+96171111133', '2026-10-09');

      expect(await memberships.expireDue()).toBe(1);
      expect(await memberships.expireDue()).toBe(0);
    });

    it('emits exactly one expiry notification however many times it runs', async () => {
      const { memberId } = await makeActiveMembership(
        '+96171111134',
        '2026-10-09',
      );

      await memberships.expireDue();
      await memberships.expireDue();
      await memberships.expireDue();

      const notifications = (await ctx.prisma.orm.public.Notifications
        .where((row) => and(row.memberId.eq(memberId), row._type.eq('MEMBERSHIP_EXPIRED')))
        .aggregate((aggregate) => ({ n: aggregate.count() }))).n;
      expect(notifications).toBe(1);
    });

    it.each([false, true])('reports lapse exactly at Beirut midnight before the job runs (paid snapshot: %s)', async (normalized) => {
      const { cookies, subscriptionId } = await makeActiveMembership(
        '+96171111135',
        '2026-10-10',
        normalized,
      );
      const boundary = midnightAfter('2026-10-10');
      const current = () => request(ctx.app.getHttpServer())
        .get(`${API}/me/subscriptions/current`).set('Cookie', cookies).expect(200);

      const duringFinalDate = await current();
      expect(duringFinalDate.body.expiresOn).toBe('2026-10-10');
      expect(duringFinalDate.body.endsAt).toBe(boundary.toISOString());
      expect(duringFinalDate.body.isLapsed).toBe(false);
      expect(await memberships.expireDue()).toBe(0);

      jest.setSystemTime(new Date(boundary.getTime() - 1));
      expect((await current()).body.isLapsed).toBe(false);
      expect(await memberships.expireDue()).toBe(0);

      // The job has NOT run. The stored status still says ACTIVE.
      jest.setSystemTime(boundary);
      const response = await current();

      expect(response.body.status).toBe('ACTIVE');
      // ...but the derived flag tells the truth, so the UI cannot mislead.
      expect(response.body.isLapsed).toBe(true);
      expect(response.body.daysRemaining).toBe(0);
      const stored = await ctx.prisma.orm.public.Subscriptions.first({ id: subscriptionId });
      expect(isSubscriptionUsable(stored!, boundary)).toBe(false);
      expect(await memberships.expireDue()).toBe(1);
      expect(await memberships.expireDue()).toBe(0);
    });

    it('warns a member whose membership is about to end', async () => {
      const { memberId } = await makeActiveMembership(
        '+96171111136',
        '2026-10-12',
      );

      expect(await memberships.remindExpiring()).toBe(1);

      const notifications = (await ctx.prisma.orm.public.Notifications
        .where((row) => and(row.memberId.eq(memberId), row._type.eq('MEMBERSHIP_EXPIRING')))
        .aggregate((aggregate) => ({ n: aggregate.count() }))).n;
      expect(notifications).toBe(1);

      // Re-running does not duplicate it.
      await memberships.remindExpiring();
      expect(
        (await ctx.prisma.orm.public.Notifications
          .where((row) => and(row.memberId.eq(memberId), row._type.eq('MEMBERSHIP_EXPIRING')))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(1);
    });
  });

  /* ================================================================== */
  /* Cash settlement                                                     */
  /* ================================================================== */

  describe('cash settlement', () => {
    it('settles and activates in one step', async () => {
      const member = await signUpMember('+96171111141');
      const created = await requestMembership(member.cookies);

      const payment = await ctx.prisma.orm.public.Payments
        .where((row) => row.subscriptionId.eq(created.body.id))
        .first();
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PENDING_CASH');

      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${payment!.id}/cash-confirm`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .expect(204);

      const settled = await ctx.prisma.orm.public.Payments.first({ id: payment!.id });
      const activated = await ctx.prisma.orm.public.Subscriptions.first({ id: created.body.id });
      expect(settled).not.toBeNull();
      expect(activated).not.toBeNull();

      expect(settled!.status).toBe('PAID');
      expect(settled!.paidAt).not.toBeNull();
      expect(activated!.status).toBe('ACTIVE');
    });

    it('refuses a second cash confirmation with 409', async () => {
      const member = await signUpMember('+96171111142');
      const created = await requestMembership(member.cookies);
      const payment = await ctx.prisma.orm.public.Payments
        .where((row) => row.subscriptionId.eq(created.body.id))
        .first();
      expect(payment).not.toBeNull();

      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${payment!.id}/cash-confirm`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .expect(204);

      const second = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${payment!.id}/cash-confirm`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies);

      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe('PAYMENT_ALREADY_SETTLED');
    });
  });

  /* ================================================================== */
  /* Authorization                                                       */
  /* ================================================================== */

  describe('authorization', () => {
    it('refuses an anonymous caller', async () => {
      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/me/subscriptions`)
        .set(CSRF_HEADERS)
        .send({ planId, method: 'CASH' });
      expect(response.status).toBe(401);
    });

    it('refuses a member calling an admin endpoint', async () => {
      const member = await signUpMember('+96171111151');
      const created = await requestMembership(member.cookies);
      const payment = await ctx.prisma.orm.public.Payments
        .where((row) => row.subscriptionId.eq(created.body.id))
        .first();
      expect(payment).not.toBeNull();

      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${payment!.id}/cash-confirm`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies);

      expect(response.status).toBe(401);

      // And nothing changed.
      const still = await ctx.prisma.orm.public.Payments.first({ id: payment!.id });
      expect(still).not.toBeNull();
      expect(still!.status).toBe('PENDING_CASH');
    });

    it('never reads a member id from the request body', async () => {
      const attacker = await signUpMember('+96171111152');
      const victim = await signUpMember('+96171111153');

      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/me/subscriptions`)
        .set(CSRF_HEADERS)
        .set('Cookie', attacker.cookies)
        .send({ planId, method: 'CASH', memberId: victim.memberId });

      // The extra field is rejected outright rather than silently ignored.
      expect(response.status).toBe(422);
      expect(
        (await ctx.prisma.orm.public.Subscriptions
          .where((row) => row.memberId.eq(victim.memberId))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(0);
    });

    it('refuses an unknown plan', async () => {
      const member = await signUpMember('+96171111154');
      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/me/subscriptions`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ planId: randomUUID(), method: 'CASH' });

      expect(response.status).toBe(404);
    });

    it('refuses a draft plan that is not for sale', async () => {
      const draft = await ctx.prisma.orm.public.MembershipPlans.create({
        name: { en: 'Draft', ar: 'مسودة' },
        description: { en: 'x', ar: 'س' },
        period: 'MONTHLY',
        durationDays: 30,
        priceMinor: 100n,
        currencyCode: asVarchar<3>('USD'),
        entitlementMode: 'NONE',
        benefits: [],
        limitations: [],
        status: 'DRAFT',
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      const member = await signUpMember('+96171111155');
      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/me/subscriptions`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ planId: draft.id, method: 'CASH' });

      expect(response.status).toBe(404);
    });
  });
});
