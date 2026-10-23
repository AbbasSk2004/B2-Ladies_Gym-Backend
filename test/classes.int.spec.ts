import request from 'supertest';
import { hashPassword } from '../src/core/auth/password';
import {
  asTimestamp,
  asVarchar,
  type ClassEnrollment,
  type ClassSession,
  type InputJsonValue,
  type MembershipStatus,
  type Subscription,
} from '../src/core/prisma/types';
import { MOCK_SIGNATURE_HEADER, MockPaymentProvider } from '../src/domain/payments/providers/mock-payment.provider';
import { ClassesService } from '../src/domain/classes/classes.service';
import { CSRF_HEADERS, createTestApp, resetDatabase, type TestContext } from './helpers/test-app';

const API = '/api/v1';
const DAY = 86_400_000;

interface PlanInput {
  entitlementMode: 'INCLUDED' | 'PAY_PER_CLASS' | 'NONE';
  includedPerCycle: number | null;
  perClassPriceMinor: bigint | null;
  priceMinor?: bigint;
  currencyCode?: string;
  period?: 'DAILY' | 'MONTHLY';
}

/** `findUniqueOrThrow`'s contract: the row is required to be there. */
function mustExist<T>(row: T | null, label: string): T {
  if (row === null) throw new Error(`expected ${label} to exist`);
  return row;
}

describe('classes (integration)', () => {
  let ctx: TestContext;
  let mock: MockPaymentProvider;
  let classes: ClassesService;
  let adminCookies: string[];

  beforeAll(async () => {
    ctx = await createTestApp();
    mock = ctx.app.get(MockPaymentProvider);
    classes = ctx.app.get(ClassesService);
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    mock.reset();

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
      updatedAt: asTimestamp(new Date()),
    });
    await ctx.prisma.orm.public.Credentials.create({
      userId: admin.id,
      passwordHash: asVarchar<255>(hash),
      params: params as unknown as InputJsonValue,
      updatedAt: asTimestamp(new Date()),
    });

    const login = await request(ctx.app.getHttpServer())
      .post(`${API}/admin/auth/login`)
      .set(CSRF_HEADERS)
      .send({ email: 'admin@test.example', password: 'AdminPass!2345678' });
    expect(login.status).toBe(200);
    adminCookies = login.headers['set-cookie'] as unknown as string[];
  });

  /* ================================================================== */
  /* Fixtures                                                            */
  /* ================================================================== */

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
    const profile = mustExist(user, 'signed-up user').members;
    return {
      memberId: mustExist(profile, 'signed-up member').id,
      cookies: response.headers['set-cookie'] as unknown as string[],
    };
  }

  async function createPlan(input: PlanInput) {
    return ctx.prisma.orm.public.MembershipPlans.create({
      name: { en: 'Plan', ar: 'خطة' },
      description: { en: 'Description', ar: 'وصف' },
      period: input.period ?? 'MONTHLY',
      durationDays: 30,
      priceMinor: input.priceMinor ?? 1000n,
      currencyCode: asVarchar<3>(input.currencyCode ?? 'USD'),
      entitlementMode: input.entitlementMode,
      includedPerCycle: input.includedPerCycle,
      perClassPriceMinor: input.perClassPriceMinor,
      benefits: [],
      limitations: [],
      featured: false,
      status: 'PUBLISHED',
      updatedAt: asTimestamp(new Date()),
    });
  }

  /**
   * Gives a member an active period with a precisely controlled snapshot.
   *
   * Written directly rather than through the purchase flow so the entitlement
   * under test is exact — the snapshot is the thing being tested, and building
   * it via a plan purchase would test the purchase path instead.
   */
  async function giveSubscription(
    memberId: string,
    plan: { id: string; priceMinor: bigint; currencyCode: string; durationDays: number; entitlementMode: string; includedPerCycle: number | null; perClassPriceMinor: bigint | null },
    overrides: { startsAt?: Date; endsAt?: Date; status?: MembershipStatus } = {},
  ) {
    const startsAt = overrides.startsAt ?? new Date(Date.now() - DAY);
    const endsAt = overrides.endsAt ?? new Date(Date.now() + 29 * DAY);

    return ctx.prisma.orm.public.Subscriptions.create({
      memberId,
      planId: plan.id,
      planNameSnapshot: { en: 'Plan', ar: 'خطة' },
      priceAtPurchaseMinor: plan.priceMinor,
      currencyAtPurchaseCode: asVarchar<3>(plan.currencyCode),
      durationDaysAtPurchase: plan.durationDays,
      entitlementSnapshot: {
        mode: plan.entitlementMode,
        includedPerCycle: plan.includedPerCycle,
        perClassPriceMinor: plan.perClassPriceMinor?.toString() ?? null,
      },
      status: overrides.status ?? 'ACTIVE',
      requestedAt: asTimestamp<Subscription['requestedAt']>(startsAt),
      startsAt: asTimestamp<NonNullable<Subscription['startsAt']>>(startsAt),
      endsAt: asTimestamp<NonNullable<Subscription['endsAt']>>(endsAt),
      updatedAt: asTimestamp(new Date()),
    });
  }

  async function createSession(
    overrides: {
      status?: 'DRAFT' | 'OPEN' | 'CONFIRMED' | 'CANCELLED' | 'COMPLETED';
      startsAt?: Date;
      minParticipants?: number;
      maxParticipants?: number;
      priceMinor?: bigint;
      currencyCode?: string;
      durationMinutes?: number;
    } = {},
  ) {
    const startsAt = overrides.startsAt ?? new Date(Date.now() + 2 * DAY);
    const durationMinutes = overrides.durationMinutes ?? 55;

    return ctx.prisma.orm.public.ClassSessions.create({
      title: { en: 'Reformer Pilates', ar: 'بيلاتس ريفورمير' },
      description: { en: 'Low impact', ar: 'هادئ' },
      coachLabel: { en: 'Pilates coach', ar: 'مدربة' },
      location: { en: 'Studio 1', ar: 'استوديو 1' },
      startsAt: asTimestamp<ClassSession['startsAt']>(startsAt),
      durationMinutes,
      enrollmentDeadline: asTimestamp<ClassSession['enrollmentDeadline']>(
        new Date(startsAt.getTime() - 2 * 60 * 60 * 1000),
      ),
      minParticipants: overrides.minParticipants ?? 3,
      maxParticipants: overrides.maxParticipants ?? 12,
      status: overrides.status ?? 'OPEN',
      priceMinor: overrides.priceMinor ?? 400_000n,
      currencyCode: asVarchar<3>(overrides.currencyCode ?? 'LBP'),
      updatedAt: asTimestamp(new Date()),
    });
  }

  function enroll(cookies: string[], sessionId: string) {
    return request(ctx.app.getHttpServer())
      .post(`${API}/me/enrollments`)
      .set(CSRF_HEADERS)
      .set('Cookie', cookies)
      .send({ classSessionId: sessionId });
  }

  function setStatus(sessionId: string, status: string) {
    return request(ctx.app.getHttpServer())
      .post(`${API}/admin/classes/${sessionId}/status`)
      .set(CSRF_HEADERS)
      .set('Cookie', adminCookies)
      .send({ status });
  }

  function cashConfirm(paymentId: string) {
    return request(ctx.app.getHttpServer())
      .post(`${API}/admin/payments/${paymentId}/cash-confirm`)
      .set(CSRF_HEADERS)
      .set('Cookie', adminCookies);
  }

  /** A plan that does not cover classes, so a place in one is payable. */
  const paidPlan = () =>
    createPlan({ entitlementMode: 'PAY_PER_CLASS', includedPerCycle: null, perClassPriceMinor: null });

  /* ================================================================== */
  /* §33 — the daily member flow                                         */
  /* ================================================================== */

  describe('reserving a place, then confirming the class', () => {
    it('accepts the reservation at once, and owes nothing until the class is confirmed', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN', minParticipants: 1 });

      /**
       * §2: reserving IS the acceptance. No coach approves her individually.
       *
       * There is one accepted state and it does not depend on who pays: an
       * uncovered place and a covered one are both `ACCEPTED` at this instant.
       */
      const reserved = await enroll(member.cookies, session.id);
      expect(reserved.status).toBe(201);
      expect(reserved.body.status).toBe('ACCEPTED');
      expect(reserved.body.coveredByPlan).toBe(false);
      expect(reserved.body.approvedAt).not.toBeNull();
      // She holds a seat and owes nothing: nobody has decided the class will run.
      expect(reserved.body.paymentStatus).toBe('NOT_REQUIRED');
      expect(reserved.body.paymentId).toBeNull();
      const payments = await ctx.prisma.orm.public.Payments.aggregate((a) => ({ n: a.count() }));
      expect(payments.n).toBe(0);
    });

    it('raises the obligation on confirmation, and takes the cash without regranting the place', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN', minParticipants: 1 });

      const reserved = await enroll(member.cookies, session.id);

      // 1. The coach confirms the class. Only now does the fee exist (§5).
      const confirmed = await setStatus(session.id, 'CONFIRMED');
      expect(confirmed.status).toBe(200);

      const afterConfirm = mustExist(
        await ctx.prisma.orm.public.ClassEnrollments
          .where((place) => place.id.eq(reserved.body.id))
          .include('payments')
          .first(),
        'enrollment',
      );
      // Confirming the class raises the fee and nothing else: the place was
      // already accepted, and it stays `ACCEPTED`.
      expect(afterConfirm.status).toBe('ACCEPTED');
      expect(afterConfirm.confirmedAt).not.toBeNull();
      expect(afterConfirm.payments).toHaveLength(1);
      expect(afterConfirm.payments[0]!.status).toBe('REQUIRED');
      expect(afterConfirm.payments[0]!.amountMinor).toBe(400_000n);
      expect(afterConfirm.payments[0]!.currencyCode).toBe('LBP');

      const paymentId = afterConfirm.payments[0]!.id;

      const required = await ctx.prisma.orm.public.Notifications
        .where((notice) => notice.memberId.eq(member.memberId))
        .where((notice) => notice._type.eq('PAYMENT_REQUIRED'))
        .aggregate((a) => ({ n: a.count() }));
      expect(required.n).toBe(1);

      // 2. She chooses cash. Selecting cash is not paying: the place stays
      //    reserved and the money is owed at the door.
      const chose = await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${reserved.body.id}/method`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ method: 'CASH' });
      expect(chose.status).toBe(200);
      expect(chose.body.redirectUrl).toBeNull();

      expect(
        mustExist(
          await ctx.prisma.orm.public.Payments.where((row) => row.id.eq(paymentId)).first(),
          'payment',
        ).status,
      ).toBe('PENDING_CASH');
      expect(
        mustExist(
          await ctx.prisma.orm.public.ClassEnrollments
            .where((row) => row.id.eq(reserved.body.id))
            .first(),
          'enrollment',
        ).status,
      ).toBe('ACCEPTED');

      // 3. The desk is handed the money.
      const settled = await cashConfirm(paymentId);
      expect(settled.status).toBe(204);

      const paid = mustExist(
        await ctx.prisma.orm.public.Payments.where((row) => row.id.eq(paymentId)).first(),
        'payment',
      );
      expect(paid.status).toBe('PAID');
      expect(paid.settledById).not.toBeNull();

      // 4. The money is settled and the place is untouched — it was hers before
      //    the cash arrived, and settling a fee is not what grants it (§32).
      const finalEnrollment = mustExist(
        await ctx.prisma.orm.public.ClassEnrollments
          .where((row) => row.id.eq(reserved.body.id))
          .first(),
        'enrollment',
      );
      expect(finalEnrollment.status).toBe('ACCEPTED');
      expect(finalEnrollment.confirmedAt).not.toBeNull();
    });

    it('never asks a plan-covered member for money', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'INCLUDED',
        includedPerCycle: 1,
        perClassPriceMinor: null,
        priceMinor: 400_000n,
        currencyCode: 'LBP',
        period: 'DAILY',
      });
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN', minParticipants: 1 });

      const reserved = await enroll(member.cookies, session.id);
      expect(reserved.status).toBe(201);
      // Accepted for the same reason and in the same state as everyone else —
      // the plan decides who pays, never whether she has a place.
      expect(reserved.body.status).toBe('ACCEPTED');
      expect(reserved.body.coveredByPlan).toBe(true);
      expect(reserved.body.paymentStatus).toBe('NOT_REQUIRED');

      await setStatus(session.id, 'CONFIRMED');
      const after = mustExist(
        await ctx.prisma.orm.public.ClassEnrollments
          .where((place) => place.id.eq(reserved.body.id))
          .include('payments')
          .first(),
        'enrollment',
      );
      expect(after.status).toBe('ACCEPTED');
      // §4: no zero-value obligation is manufactured for a covered place.
      expect(after.payments).toHaveLength(0);
    });

    it('refuses to let a member pay for a place her plan already covers', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'INCLUDED',
        includedPerCycle: 1,
        perClassPriceMinor: null,
      });
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'CONFIRMED', minParticipants: 1 });

      const reserved = await enroll(member.cookies, session.id);
      expect(reserved.status).toBe(201);

      // The frontend created a payment here, priced off the session — which
      // charged a covered member a second time for one class.
      const chose = await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${reserved.body.id}/method`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ method: 'CASH' });

      expect(chose.status).toBe(409);
      const payments = await ctx.prisma.orm.public.Payments
        .where((payment) => payment.enrollmentId.eq(reserved.body.id))
        .aggregate((a) => ({ n: a.count() }));
      expect(payments.n).toBe(0);
    });

    it('refuses a payment method before the class is confirmed', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN', minParticipants: 1 });

      const reserved = await enroll(member.cookies, session.id);
      // Accepted — the place is hers — but nothing is owed for it yet.
      expect(reserved.body.status).toBe('ACCEPTED');

      const chose = await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${reserved.body.id}/method`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ method: 'CASH' });

      expect(chose.status).toBe(409);
      expect(chose.body.error.code).toBe('PAYMENT_NOT_PAYABLE');
    });

    it('allows an admin to confirm a class below its advisory minimum', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN', minParticipants: 3 });

      await enroll(member.cookies, session.id);

      const confirmed = await setStatus(session.id, 'CONFIRMED');
      expect(confirmed.status).toBe(200);
      expect(
        mustExist(
          await ctx.prisma.orm.public.ClassSessions.where((row) => row.id.eq(session.id)).first(),
          'session',
        ).status,
      ).toBe('CONFIRMED');
    });

    it('confirms an empty session and records the admin decision', async () => {
      const session = await createSession({ status: 'OPEN', minParticipants: 4 });
      const listed = await request(ctx.app.getHttpServer())
        .get(`${API}/admin/classes/${session.id}`).set('Cookie', adminCookies);
      expect(listed.body).toMatchObject({ canConfirm: true, recommendation: 'CANCEL' });
      const confirmed = await setStatus(session.id, 'CONFIRMED');
      expect(confirmed.status).toBe(200);
      expect(confirmed.body).toMatchObject({ status: 'CONFIRMED', enrolledCount: 0 });
      const audit = await ctx.prisma.orm.public.AuditLog
        .where((row) => row.entityId.eq(session.id))
        .where((row) => row.action.eq('CLASS_CONFIRMED'))
        .first();
      expect(audit).not.toBeNull();
    });

    it.each(['ACCEPTED', 'ATTENDED'] as const)('refunds a class fee while handling a %s place', async (status) => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'CONFIRMED' });
      const reserved = await enroll(member.cookies, session.id);
      expect(reserved.status).toBe(201);
      const fee = await ctx.prisma.orm.public.Payments.first({ enrollmentId: reserved.body.id });
      expect(fee).not.toBeNull();
      const chose = await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${reserved.body.id}/method`)
        .set(CSRF_HEADERS).set('Cookie', member.cookies).send({ method: 'CASH' });
      expect(chose.status).toBe(200);
      expect((await cashConfirm(fee!.id)).status).toBe(204);
      if (status === 'ATTENDED') {
        await ctx.prisma.orm.public.ClassEnrollments.where({ id: reserved.body.id }).update({ status });
      }
      const refunded = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${fee!.id}/refund`)
        .set(CSRF_HEADERS).set('Cookie', adminCookies).send({});
      expect(refunded.status).toBe(204);
      expect((await ctx.prisma.orm.public.Payments.first({ id: fee!.id }))!.status).toBe('REFUNDED');
      const place = await ctx.prisma.orm.public.ClassEnrollments.first({ id: reserved.body.id });
      expect(place!.status).toBe(status === 'ACCEPTED' ? 'CANCELLED' : 'ATTENDED');
    });

    it('confirms once the minimum is reached, counting places nobody has paid for yet', async () => {
      const plan = await paidPlan();
      const rita = await signUpMember('+96171111111');
      const nadia = await signUpMember('+96172222222');
      await giveSubscription(rita.memberId, plan);
      await giveSubscription(nadia.memberId, plan);

      const session = await createSession({ status: 'OPEN', minParticipants: 2 });
      await enroll(rita.cookies, session.id);
      await enroll(nadia.cookies, session.id);

      // Neither has paid — the class was never confirmed, so neither was asked.
      // Accepted places are what counts toward the minimum (§3).
      expect((await setStatus(session.id, 'CONFIRMED')).status).toBe(200);
    });

    it('does not raise a second obligation, or a second notice, on a retried confirmation', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN', minParticipants: 1 });

      const reserved = await enroll(member.cookies, session.id);

      /**
       * Two confirmations at the same moment — a double-click, or two admin
       * terminals. The session row lock serialises them and the transition table
       * refuses the second, so exactly one obligation and one notice exist.
       */
      const [first, second] = await Promise.all([
        setStatus(session.id, 'CONFIRMED'),
        setStatus(session.id, 'CONFIRMED'),
      ]);

      expect([first.status, second.status].sort()).toEqual([200, 409]);
      const obligations = await ctx.prisma.orm.public.Payments
        .where((payment) => payment.enrollmentId.eq(reserved.body.id))
        .aggregate((a) => ({ n: a.count() }));
      expect(obligations.n).toBe(1);
      const notices = await ctx.prisma.orm.public.Notifications
        .where((notice) => notice.memberId.eq(member.memberId))
        .where((notice) => notice._type.eq('PAYMENT_REQUIRED'))
        .aggregate((a) => ({ n: a.count() }));
      expect(notices.n).toBe(1);
    });
  });

  /* ================================================================== */
  /* §35 — one price resolver                                            */
  /* ================================================================== */

  describe('price precedence (spec §35)', () => {
    it('uses the plan per-class price when the plan has one', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'PAY_PER_CLASS',
        includedPerCycle: null,
        perClassPriceMinor: 25_00n,
        currencyCode: 'USD',
      });
      await giveSubscription(member.memberId, plan);
      // The session is priced in a different currency, to prove which one wins.
      const session = await createSession({ status: 'CONFIRMED', priceMinor: 400_000n, currencyCode: 'LBP' });

      const requested = await enroll(member.cookies, session.id);
      expect(requested.status).toBe(201);

      const payment = mustExist(
        await ctx.prisma.orm.public.Payments
          .where((row) => row.enrollmentId.eq(requested.body.id))
          .first(),
        'payment',
      );
      expect(payment.amountMinor).toBe(25_00n);
      expect(payment.currencyCode).toBe('USD');
    });

    it('falls back to the session price when the plan has none', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'CONFIRMED', priceMinor: 400_000n, currencyCode: 'LBP' });

      const requested = await enroll(member.cookies, session.id);

      const payment = mustExist(
        await ctx.prisma.orm.public.Payments
          .where((row) => row.enrollmentId.eq(requested.body.id))
          .first(),
        'payment',
      );
      expect(payment.amountMinor).toBe(400_000n);
      expect(payment.currencyCode).toBe('LBP');
    });

    it('charges the plan price once an included allowance is spent', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'INCLUDED',
        includedPerCycle: 1,
        perClassPriceMinor: 10_00n,
        currencyCode: 'USD',
      });
      await giveSubscription(member.memberId, plan);

      const first = await createSession({ status: 'CONFIRMED' });
      const second = await createSession({ status: 'CONFIRMED' });

      const covered = await enroll(member.cookies, first.id);
      expect(covered.body.coveredByPlan).toBe(true);
      expect(covered.body.paymentStatus).toBe('NOT_REQUIRED');

      const charged = await enroll(member.cookies, second.id);
      expect(charged.body.coveredByPlan).toBe(false);

      const payment = mustExist(
        await ctx.prisma.orm.public.Payments
          .where((row) => row.enrollmentId.eq(charged.body.id))
          .first(),
        'payment',
      );
      expect(payment.amountMinor).toBe(10_00n);
      expect(payment.currencyCode).toBe('USD');
    });

    it('reads the snapshot, so a plan edit cannot reprice an existing member', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'PAY_PER_CLASS',
        includedPerCycle: null,
        perClassPriceMinor: 25_00n,
        currencyCode: 'USD',
      });
      await giveSubscription(member.memberId, plan);

      // The desk changes the plan price after she bought her membership.
      await ctx.prisma.orm.public.MembershipPlans.where((row) => row.id.eq(plan.id)).update({
        perClassPriceMinor: 99_00n,
        entitlementMode: 'INCLUDED',
        includedPerCycle: null,
      });

      const session = await createSession({ status: 'CONFIRMED' });
      const requested = await enroll(member.cookies, session.id);

      const payment = mustExist(
        await ctx.prisma.orm.public.Payments
          .where((row) => row.enrollmentId.eq(requested.body.id))
          .first(),
        'payment',
      );
      // Still the price she bought, and still payable — the plan edit changed
      // neither what she owes nor whether she owes it.
      expect(payment.amountMinor).toBe(25_00n);
    });

    it('bounds the allowance to the period (Q17)', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'INCLUDED',
        includedPerCycle: 1,
        perClassPriceMinor: 10_00n,
        currencyCode: 'USD',
      });

      // A previous, now-expired period, in which she used her allowance.
      const previous = await giveSubscription(member.memberId, plan, {
        status: 'EXPIRED',
        startsAt: new Date(Date.now() - 60 * DAY),
        endsAt: new Date(Date.now() - 30 * DAY),
      });
      const oldSession = await createSession({
        status: 'COMPLETED',
        startsAt: new Date(Date.now() - 45 * DAY),
      });
      await ctx.prisma.orm.public.ClassEnrollments.create({
        sessionId: oldSession.id,
        memberId: member.memberId,
        status: 'ACCEPTED',
        coveredByPlan: true,
        source: 'MEMBER',
        requestedAt: asTimestamp<ClassEnrollment['requestedAt']>(new Date(Date.now() - 45 * DAY)),
      });
      expect(previous.status).toBe('EXPIRED');

      // A fresh period starts with a fresh allowance.
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'CONFIRMED' });
      const requested = await enroll(member.cookies, session.id);

      expect(requested.body.coveredByPlan).toBe(true);
      expect(requested.body.paymentStatus).toBe('NOT_REQUIRED');
    });

    it('counts a cancelled place as not consuming the allowance', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'INCLUDED',
        includedPerCycle: 1,
        perClassPriceMinor: 10_00n,
        currencyCode: 'USD',
      });
      await giveSubscription(member.memberId, plan);

      const first = await createSession({ status: 'OPEN' });
      const second = await createSession({ status: 'CONFIRMED' });

      const requested = await enroll(member.cookies, first.id);
      expect(requested.body.coveredByPlan).toBe(true);

      await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${requested.body.id}/cancel`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .expect(204);

      // Her allowance is intact, so the next place is still free.
      const next = await enroll(member.cookies, second.id);
      expect(next.body.coveredByPlan).toBe(true);
    });

    it('does not spend one included place twice under two simultaneous bookings', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'INCLUDED',
        includedPerCycle: 1,
        perClassPriceMinor: 10_00n,
        currencyCode: 'USD',
      });
      await giveSubscription(member.memberId, plan);

      /**
       * Two different classes, booked at the same instant. The session-row lock
       * does nothing here — these are different rows — so the subscription row is
       * what serialises the allowance. Without it both requests count zero used
       * and both take the single included place.
       */
      const first = await createSession({ status: 'OPEN', minParticipants: 1 });
      const second = await createSession({ status: 'OPEN', minParticipants: 1 });

      const [a, b] = await Promise.all([
        enroll(member.cookies, first.id),
        enroll(member.cookies, second.id),
      ]);

      expect([a.status, b.status]).toEqual([201, 201]);

      const covered = [a, b].filter((response) => response.body.coveredByPlan === true);
      const paid = [a, b].filter((response) => response.body.coveredByPlan === false);

      // One place is included. The other falls to the plan's per-class price.
      expect(covered).toHaveLength(1);
      expect(paid).toHaveLength(1);
      expect(paid[0]!.body.paymentStatus).toBe('NOT_REQUIRED'); // no class confirmed yet
    });
  });

  /* ================================================================== */
  /* §36/§37 — capacity and duplicates                                   */
  /* ================================================================== */

  describe('capacity and duplicates', () => {
    it('gives the last place to exactly one of two simultaneous requests', async () => {
      const plan = await paidPlan();
      const rita = await signUpMember('+96171111111');
      const nadia = await signUpMember('+96172222222');
      await giveSubscription(rita.memberId, plan);
      await giveSubscription(nadia.memberId, plan);

      const session = await createSession({ status: 'OPEN', maxParticipants: 1, minParticipants: 1 });

      // The row lock is what decides this. A count-then-insert would let both
      // requests read "0 of 1" and both insert.
      const [first, second] = await Promise.all([
        enroll(rita.cookies, session.id),
        enroll(nadia.cookies, session.id),
      ]);

      const statuses = [first.status, second.status].sort();
      expect(statuses).toEqual([201, 409]);

      const rejected = first.status === 409 ? first : second;
      expect(rejected.body.error.reason).toBe('FULL');

      const places = await ctx.prisma.orm.public.ClassEnrollments
        .where((place) => place.sessionId.eq(session.id))
        .where((place) => place.status.neq('CANCELLED'))
        .aggregate((a) => ({ n: a.count() }));
      expect(places.n).toBe(1);
    });

    it('frees the seat when a place is cancelled', async () => {
      const plan = await paidPlan();
      const rita = await signUpMember('+96171111111');
      const nadia = await signUpMember('+96172222222');
      await giveSubscription(rita.memberId, plan);
      await giveSubscription(nadia.memberId, plan);

      const session = await createSession({ status: 'OPEN', maxParticipants: 1, minParticipants: 1 });

      const first = await enroll(rita.cookies, session.id);
      expect(first.status).toBe(201);
      expect((await enroll(nadia.cookies, session.id)).status).toBe(409);

      await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${first.body.id}/cancel`)
        .set(CSRF_HEADERS)
        .set('Cookie', rita.cookies)
        .expect(204);

      expect((await enroll(nadia.cookies, session.id)).status).toBe(201);
    });

    it('refuses a second live place for the same member and session', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN' });

      expect((await enroll(member.cookies, session.id)).status).toBe(201);

      const again = await enroll(member.cookies, session.id);
      expect(again.status).toBe(409);
      expect(again.body.error.reason).toBe('ALREADY_ENROLLED');
    });

    it('lets a cancelled place be booked again', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN' });

      const first = await enroll(member.cookies, session.id);
      await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${first.body.id}/cancel`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .expect(204);

      const second = await enroll(member.cookies, session.id);
      expect(second.status).toBe(201);
      expect(second.body.id).not.toBe(first.body.id);
    });

    it('applies the same capacity rules when the desk adds a member', async () => {
      const plan = await paidPlan();
      const member = await signUpMember('+96171111111');
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN', maxParticipants: 1, minParticipants: 1 });

      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/classes/${session.id}/enrollments`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .send({ memberId: member.memberId })
        .expect(201);

      // The admin route is not a way around the capacity rule.
      const other = await signUpMember('+96172222222');
      await giveSubscription(other.memberId, plan);

      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/classes/${session.id}/enrollments`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .send({ memberId: other.memberId });

      expect(response.status).toBe(409);
      expect(response.body.error.reason).toBe('FULL');
    });
  });

  /* ================================================================== */
  /* Eligibility                                                         */
  /* ================================================================== */

  describe('eligibility', () => {
    it('previews what the class would cost before booking', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'INCLUDED',
        includedPerCycle: 2,
        perClassPriceMinor: null,
      });
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN' });

      const preview = await request(ctx.app.getHttpServer())
        .get(`${API}/me/classes/${session.id}/eligibility`)
        .set('Cookie', member.cookies);

      expect(preview.status).toBe(200);
      expect(preview.body.canJoin).toBe(true);
      expect(preview.body.coveredByPlan).toBe(true);
      expect(preview.body.amountMinor).toBe('0');
      expect(preview.body.access.mode).toBe('INCLUDED');
      expect(preview.body.access.remaining).toBe(2);
    });

    it('blocks a member with no membership at all', async () => {
      const member = await signUpMember('+96171111111');
      const session = await createSession({ status: 'OPEN' });

      const response = await enroll(member.cookies, session.id);
      expect(response.status).toBe(409);
      expect(response.body.error.reason).toBe('NO_MEMBERSHIP');
    });

    it('blocks a member whose membership is not active', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'INCLUDED',
        includedPerCycle: null,
        perClassPriceMinor: null,
      });
      await giveSubscription(member.memberId, plan, { status: 'EXPIRED' });
      const session = await createSession({ status: 'OPEN' });

      const response = await enroll(member.cookies, session.id);
      expect(response.status).toBe(409);
      expect(response.body.error.reason).toBe('NO_MEMBERSHIP');
    });

    it('blocks a plan that excludes classes', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await createPlan({
        entitlementMode: 'NONE',
        includedPerCycle: null,
        perClassPriceMinor: null,
      });
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN' });

      const response = await enroll(member.cookies, session.id);
      expect(response.status).toBe(409);
      expect(response.body.error.reason).toBe('PLAN_EXCLUDES');
    });

    it('blocks once the deadline has passed', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);

      const startsAt = new Date(Date.now() + 3 * 60 * 60 * 1000);
      const session = await createSession({ status: 'OPEN', startsAt });
      await ctx.prisma.orm.public.ClassSessions.where((row) => row.id.eq(session.id)).update({
        enrollmentDeadline: asTimestamp<ClassSession['enrollmentDeadline']>(
          new Date(Date.now() - 60_000),
        ),
      });

      const response = await enroll(member.cookies, session.id);
      expect(response.status).toBe(409);
      expect(response.body.error.reason).toBe('DEADLINE_PASSED');
    });

    it('reports STARTED rather than DEADLINE_PASSED for a class already under way', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);

      const session = await createSession({ status: 'OPEN', startsAt: new Date(Date.now() - 60_000) });

      /**
       * Both conditions are true here, and cannot be otherwise: the schema's
       * `class_sessions_deadline_before_start` CHECK guarantees the deadline is
       * at or before the start, so a session under way always has a passed
       * deadline too. The order of the checks is therefore what decides the
       * answer the member is given, and "this class has already started" is the
       * more useful of the two.
       */
      const response = await enroll(member.cookies, session.id);
      expect(response.status).toBe(409);
      expect(response.body.error.reason).toBe('STARTED');
    });

    it('blocks a session that is only a draft', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'DRAFT' });

      const response = await enroll(member.cookies, session.id);
      expect(response.status).toBe(409);
      expect(response.body.error.reason).toBe('NOT_OPEN');

      // And a draft session is not even visible.
      await request(ctx.app.getHttpServer())
        .get(`${API}/classes/${session.id}`)
        .expect(404);
    });

    it('blocks a cancelled session', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'CANCELLED' });

      const response = await enroll(member.cookies, session.id);
      expect(response.status).toBe(409);
      expect(response.body.error.reason).toBe('CANCELLED');
    });

    it('never exposes a draft in the public list', async () => {
      await createSession({ status: 'DRAFT' });
      const open = await createSession({ status: 'OPEN' });

      const response = await request(ctx.app.getHttpServer()).get(`${API}/classes`);
      expect(response.status).toBe(200);
      expect(response.body.items).toHaveLength(1);
      expect(response.body.items[0].id).toBe(open.id);
    });
  });

  /* ================================================================== */
  /* Session lifecycle (§38)                                             */
  /* ================================================================== */

  describe('session lifecycle', () => {
    it('creates a session as a draft and opens it explicitly', async () => {
      const startsAt = new Date(Date.now() + 3 * DAY);

      const created = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/classes`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .send({
          title: { en: 'Morning Yoga', ar: 'يوغا صباحية' },
          description: { en: 'Gentle flow', ar: 'تمارين هادئة' },
          coachLabel: { en: 'Yoga coach', ar: 'مدربة يوغا' },
          startsAt: startsAt.toISOString(),
          durationMinutes: 60,
          enrollmentDeadline: new Date(startsAt.getTime() - 3600_000).toISOString(),
          minParticipants: 2,
          maxParticipants: 10,
          priceMinor: '400000',
          currencyCode: 'LBP',
        });

      expect(created.status).toBe(201);
      expect(created.body.status).toBe('DRAFT');
      expect(created.body.priceMinor).toBe('400000');
      expect(created.body.enrolledCount).toBe(0);
      expect(created.body.endsAt).toBe(
        new Date(startsAt.getTime() + 60 * 60_000).toISOString(),
      );

      const opened = await setStatus(created.body.id, 'OPEN');
      expect(opened.status).toBe(200);
      expect(opened.body.status).toBe('OPEN');
      expect(opened.body.recommendation).toBe('CANCEL'); // below the minimum

      const audit = await ctx.prisma.orm.public.AuditLog
        .where((row) => row.action.eq('CLASS_OPENED'))
        .where((row) => row.entityId.eq(created.body.id))
        .first();
      expect(audit).not.toBeNull();
    });

    it('refuses a schedule the database would reject, as a field-level error', async () => {
      const startsAt = new Date(Date.now() + 3 * DAY);

      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/classes`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .send({
          title: { en: 'Bad', ar: 'خطأ' },
          description: { en: 'Bad', ar: 'خطأ' },
          coachLabel: { en: 'Coach', ar: 'مدربة' },
          startsAt: startsAt.toISOString(),
          durationMinutes: 60,
          // After the session starts.
          enrollmentDeadline: new Date(startsAt.getTime() + 3600_000).toISOString(),
          minParticipants: 5,
          maxParticipants: 2,
          priceMinor: '400000',
          currencyCode: 'LBP',
        });

      expect(response.status).toBe(422);
      expect(response.body.error.details['maxParticipants']).toBeDefined();
      expect(response.body.error.details['enrollmentDeadline']).toBeDefined();
    });

    it('refuses an unknown currency', async () => {
      const startsAt = new Date(Date.now() + 3 * DAY);

      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/classes`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .send({
          title: { en: 'Bad', ar: 'خطأ' },
          description: { en: 'Bad', ar: 'خطأ' },
          coachLabel: { en: 'Coach', ar: 'مدربة' },
          startsAt: startsAt.toISOString(),
          durationMinutes: 60,
          enrollmentDeadline: startsAt.toISOString(),
          minParticipants: 1,
          maxParticipants: 2,
          priceMinor: '400000',
          currencyCode: 'XYZ',
        });

      expect(response.status).toBe(422);
    });

    it('refuses an illegal transition', async () => {
      const session = await createSession({ status: 'DRAFT' });

      // Draft → CONFIRMED skips OPEN.
      const response = await setStatus(session.id, 'CONFIRMED');
      expect(response.status).toBe(409);

      const after = mustExist(
        await ctx.prisma.orm.public.ClassSessions.where((row) => row.id.eq(session.id)).first(),
        'session',
      );
      expect(after.status).toBe('DRAFT');
    });

    it('cancels the places when a class is cancelled', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN', minParticipants: 1 });

      const requested = await enroll(member.cookies, session.id);
      await setStatus(session.id, 'CONFIRMED');
      await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${requested.body.id}/method`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ method: 'CASH' })
        .expect(200);

      await setStatus(session.id, 'CANCELLED');

      const enrollment = mustExist(
        await ctx.prisma.orm.public.ClassEnrollments
          .where((row) => row.id.eq(requested.body.id))
          .first(),
        'enrollment',
      );
      expect(enrollment.status).toBe('CANCELLED');

      // An unpaid obligation dies with the booking.
      const payment = mustExist(
        await ctx.prisma.orm.public.Payments
          .where((row) => row.enrollmentId.eq(requested.body.id))
          .first(),
        'payment',
      );
      expect(payment.status).toBe('CANCELLED');
    });

    it('refuses to edit a completed class', async () => {
      const session = await createSession({ status: 'CONFIRMED' });
      await setStatus(session.id, 'COMPLETED');

      const response = await request(ctx.app.getHttpServer())
        .patch(`${API}/admin/classes/${session.id}`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .send({ notes: 'changed my mind' });

      expect(response.status).toBe(409);
    });

    it('refuses to shrink capacity below the places already taken', async () => {
      const plan = await paidPlan();
      const member = await signUpMember('+96171111111');
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'OPEN', maxParticipants: 5 });

      await enroll(member.cookies, session.id);

      const response = await request(ctx.app.getHttpServer())
        .patch(`${API}/admin/classes/${session.id}`)
        .set(CSRF_HEADERS)
        .set('Cookie', adminCookies)
        .send({ maxParticipants: 0 });

      // 0 fails validation before it reaches the capacity rule.
      expect([409, 422]).toContain(response.status);
    });

    it('requires an admin for every class decision', async () => {
      const member = await signUpMember('+96171111111');
      const session = await createSession({ status: 'OPEN' });

      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/classes/${session.id}/status`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ status: 'CONFIRMED' })
        .expect(401);

      const after = mustExist(
        await ctx.prisma.orm.public.ClassSessions.where((row) => row.id.eq(session.id)).first(),
        'session',
      );
      expect(after.status).toBe('OPEN');
    });

    it('recommends rather than decides', async () => {
      const plan = await paidPlan();
      const session = await createSession({ status: 'OPEN', minParticipants: 2, maxParticipants: 10 });

      for (const phone of ['+96171111111', '+96172222222']) {
        const member = await signUpMember(phone);
        await giveSubscription(member.memberId, plan);
        await enroll(member.cookies, session.id);
      }

      const view = await request(ctx.app.getHttpServer())
        .get(`${API}/admin/classes/${session.id}`)
        .set('Cookie', adminCookies);

      expect(view.body.enrolledCount).toBe(2);
      expect(view.body.recommendation).toBe('CONFIRM');

      // The recommendation changed nothing on its own.
      const after = mustExist(
        await ctx.prisma.orm.public.ClassSessions.where((row) => row.id.eq(session.id)).first(),
        'session',
      );
      expect(after.status).toBe('OPEN');
    });
  });

  /* ================================================================== */
  /* Online payment for a class place                                    */
  /* ================================================================== */

  describe('online class payment', () => {
    it('tells her the fee is settled when the provider settles it', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'CONFIRMED' });

      const requested = await enroll(member.cookies, session.id);
      expect(requested.status).toBe(201);

      const chose = await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${requested.body.id}/method`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ method: 'WHISH' });

      expect(chose.status).toBe(200);
      expect(chose.body.redirectUrl).toBeTruthy();

      const paymentId = chose.body.paymentId as string;
      const reference = mustExist(
        await ctx.prisma.orm.public.PaymentAttempts
          .where((row) => row.paymentId.eq(paymentId))
          .first(),
        'payment attempt',
      ).providerReference as string;

      // Not paid merely because she came back from the redirect.
      expect(
        mustExist(
          await ctx.prisma.orm.public.ClassEnrollments
            .where((row) => row.id.eq(requested.body.id))
            .first(),
          'enrollment',
        ).status,
      ).toBe('ACCEPTED');

      mock.settle(reference);

      const body = {
        eventId: 'evt_class_1',
        type: 'payment.settled',
        reference,
        status: 'PAID',
        amountMinor: '400000',
        currency: 'LBP',
      };

      const webhook = await request(ctx.app.getHttpServer())
        .post(`${API}/webhooks/payments/mock`)
        .set('Content-Type', 'application/json')
        .set(MOCK_SIGNATURE_HEADER, mock.sign(body))
        .send(JSON.stringify(body));

      expect(webhook.status).toBe(200);
      expect(webhook.body.outcome).toBe('settled');

      expect(
        mustExist(
          await ctx.prisma.orm.public.Payments.where((row) => row.id.eq(paymentId)).first(),
          'payment',
        ).status,
      ).toBe('PAID');

      /**
       * §32: settling the fee changes the payment and nothing else. The place
       * was already hers, so there is no enrollment transition for a settlement
       * to perform.
       */
      expect(
        mustExist(
          await ctx.prisma.orm.public.ClassEnrollments
            .where((row) => row.id.eq(requested.body.id))
            .first(),
          'enrollment',
        ).status,
      ).toBe('ACCEPTED');

      const confirmed = await ctx.prisma.orm.public.Notifications
        .where((notice) => notice.memberId.eq(member.memberId))
        .where((notice) => notice._type.eq('PAYMENT_CONFIRMED'))
        .aggregate((a) => ({ n: a.count() }));
      expect(confirmed.n).toBe(1);
    });

    it('leaves a paid place alone when the booking is later cancelled', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);
      const session = await createSession({ status: 'CONFIRMED' });

      const requested = await enroll(member.cookies, session.id);
      const payment = mustExist(
        await ctx.prisma.orm.public.Payments
          .where((row) => row.enrollmentId.eq(requested.body.id))
          .first(),
        'payment',
      );

      await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${requested.body.id}/method`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ method: 'CASH' })
        .expect(200);
      await cashConfirm(payment.id);

      await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${requested.body.id}/cancel`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .expect(204);

      // The money stays on the books until a refund is recorded.
      expect(
        mustExist(
          await ctx.prisma.orm.public.Payments.where((row) => row.id.eq(payment.id)).first(),
          'payment',
        ).status,
      ).toBe('PAID');
    });
  });

  /* ================================================================== */
  /* Completion job (Q16)                                                */
  /* ================================================================== */

  describe('completion sweep', () => {
    it('closes a session whose time has passed, and records no attendance', async () => {
      const member = await signUpMember('+96171111111');
      const plan = await paidPlan();
      await giveSubscription(member.memberId, plan);

      const session = await createSession({
        status: 'CONFIRMED',
        startsAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
        durationMinutes: 60,
      });

      const requested = await enroll(member.cookies, session.id);
      expect(requested.status).toBe(409); // STARTED — she cannot book a past class

      // Place her directly, as a booking made before the session ran.
      const enrollment = await ctx.prisma.orm.public.ClassEnrollments.create({
        sessionId: session.id,
        memberId: member.memberId,
        status: 'ACCEPTED',
        coveredByPlan: true,
        source: 'ADMIN',
        confirmedAt: asTimestamp<NonNullable<ClassEnrollment['confirmedAt']>>(
          new Date(Date.now() - 4 * 60 * 60 * 1000),
        ),
      });

      const completed = await classes.completeDue();
      expect(completed).toBe(1);

      const after = mustExist(
        await ctx.prisma.orm.public.ClassSessions.where((row) => row.id.eq(session.id)).first(),
        'session',
      );
      expect(after.status).toBe('COMPLETED');
      expect(after.completedAt).not.toBeNull();

      /**
       * §7: a session ending says the session ended, not that anyone attended.
       * Whether she turned up is reception's observation at the door, and no
       * clock can tell the difference between the woman who came and the woman
       * who paid and stayed home.
       */
      const place = mustExist(
        await ctx.prisma.orm.public.ClassEnrollments
          .where((row) => row.id.eq(enrollment.id))
          .first(),
        'enrollment',
      );
      expect(place.status).toBe('ACCEPTED');
      expect(place.status).not.toBe('ATTENDED');
      expect(place.status).not.toBe('NO_SHOW');

      // And nothing was written on her behalf.
      const visits = await ctx.prisma.orm.public.Attendance
        .where((row) => row.classSessionId.eq(session.id))
        .aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(0);
    });

    it('leaves a session that has not finished alone, and is re-runnable', async () => {
      const session = await createSession({ status: 'OPEN', startsAt: new Date(Date.now() + DAY) });

      expect(await classes.completeDue()).toBe(0);
      expect(await classes.completeDue()).toBe(0);

      const after = mustExist(
        await ctx.prisma.orm.public.ClassSessions.where((row) => row.id.eq(session.id)).first(),
        'session',
      );
      expect(after.status).toBe('OPEN');
    });
  });

  /* ================================================================== */
  /* Ownership                                                           */
  /* ================================================================== */

  describe('ownership', () => {
    it('does not let a member cancel someone else\'s place', async () => {
      const plan = await paidPlan();
      const rita = await signUpMember('+96171111111');
      const nadia = await signUpMember('+96172222222');
      await giveSubscription(rita.memberId, plan);
      await giveSubscription(nadia.memberId, plan);

      const session = await createSession({ status: 'OPEN' });
      const requested = await enroll(rita.cookies, session.id);

      await request(ctx.app.getHttpServer())
        .post(`${API}/me/enrollments/${requested.body.id}/cancel`)
        .set(CSRF_HEADERS)
        .set('Cookie', nadia.cookies)
        .expect(404);

      const after = mustExist(
        await ctx.prisma.orm.public.ClassEnrollments
          .where((row) => row.id.eq(requested.body.id))
          .first(),
        'enrollment',
      );
      expect(after.status).not.toBe('CANCELLED');
    });

    it('does not expose a member\'s places to another member', async () => {
      const plan = await paidPlan();
      const rita = await signUpMember('+96171111111');
      const nadia = await signUpMember('+96172222222');
      await giveSubscription(rita.memberId, plan);

      const session = await createSession({ status: 'OPEN' });
      await enroll(rita.cookies, session.id);

      const response = await request(ctx.app.getHttpServer())
        .get(`${API}/me/enrollments`)
        .set('Cookie', nadia.cookies);

      expect(response.status).toBe(200);
      expect(response.body).toEqual([]);
    });
  });
});
