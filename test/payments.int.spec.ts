import request from 'supertest';
import { jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { and } from '@prisma/orm-postgres/orm-client';
import { hashPassword } from '../src/core/auth/password';
import { asTimestamp, asVarchar, type JsonValue } from '../src/core/prisma/types';
import { PaymentReconciliationService } from '../src/domain/payments/payment-reconciliation.service';
import { MembershipsService } from '../src/domain/memberships/memberships.service';
import {
  MOCK_SIGNATURE_HEADER,
  MockPaymentProvider,
} from '../src/domain/payments/providers/mock-payment.provider';
import { CSRF_HEADERS, createTestApp, resetDatabase, type TestContext } from './helpers/test-app';

const API = '/api/v1';

interface SubscriptionBody {
  id: string;
  status: string;
  paymentId: string;
}

describe('payments (integration)', () => {
  let ctx: TestContext;
  let mock: MockPaymentProvider;
  let reconciliation: PaymentReconciliationService;
  let planId: string;

  const PLAN_PRICE_USD = 5500n; // $55.00
  const PLAN_DAYS = 30;

  beforeAll(async () => {
    ctx = await createTestApp();
    mock = ctx.app.get(MockPaymentProvider);
    reconciliation = ctx.app.get(PaymentReconciliationService);
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    // The mock's ledger is in memory and survives a table truncate.
    mock.reset();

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
    expect(user).not.toBeNull();

    return { memberId: user!.members!.id, cookies: response.headers['set-cookie'] as unknown as string[] };
  }

  /** Requests a membership and returns the subscription the obligation hangs off. */
  async function requestMembership(
    cookies: string[],
    method: 'CASH' | 'WHISH' = 'WHISH',
    idempotencyKey?: string,
  ): Promise<SubscriptionBody> {
    const req = request(ctx.app.getHttpServer())
      .post(`${API}/me/subscriptions`)
      .set(CSRF_HEADERS)
      .set('Cookie', cookies);
    if (idempotencyKey) req.set('Idempotency-Key', idempotencyKey);

    const response = await req.send({ planId, method });
    expect(response.status).toBe(201);
    return response.body as SubscriptionBody;
  }

  function initiate(cookies: string[], paymentId: string, body?: Record<string, unknown>) {
    const req = request(ctx.app.getHttpServer())
      .post(`${API}/me/payments/${paymentId}/initiate`)
      .set(CSRF_HEADERS)
      .set('Cookie', cookies);
    if (body) req.send(body);
    return req;
  }

  /** Starts an online payment and returns the provider's reference for it. */
  async function startOnline(cookies: string[]) {
    const subscription = await requestMembership(cookies, 'WHISH');
    const response = await initiate(cookies, subscription.paymentId);
    expect(response.status).toBe(200);
    return {
      subscription,
      reference: response.body.providerReference as string,
      attemptId: response.body.attemptId as string,
    };
  }

  function webhookBody(reference: string, overrides: Record<string, unknown> = {}) {
    return {
      eventId: `evt_${randomUUID()}`,
      type: 'payment.settled',
      reference,
      status: 'PAID',
      amountMinor: PLAN_PRICE_USD.toString(),
      currency: 'USD',
      ...overrides,
    };
  }

  /**
   * Delivers a callback exactly as the provider would.
   *
   * The body is sent as the raw string that was signed. Sending the object and
   * letting supertest re-serialise it would be testing a coincidence of key
   * ordering rather than the signature check.
   */
  function postWebhook(
    body: Record<string, unknown>,
    options: { signature?: string; provider?: string } = {},
  ) {
    return request(ctx.app.getHttpServer())
      .post(`${API}/webhooks/payments/${options.provider ?? 'mock'}`)
      .set('Content-Type', 'application/json')
      .set(MOCK_SIGNATURE_HEADER, options.signature ?? mock.sign(body))
      .send(JSON.stringify(body));
  }

  /* ================================================================== */
  /* The happy path                                                      */
  /* ================================================================== */

  describe('online settlement', () => {
    it('rolls payment and activation back on listener failure and retries the same open callback', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);
      const body = webhookBody(reference);
      const memberships = ctx.app.get(MembershipsService);
      const activate = memberships.activate.bind(memberships);
      const interrupted = jest.spyOn(memberships, 'activate').mockImplementationOnce(async (...args) => {
        await activate(...args);
        throw new Error('Simulated interruption after activation');
      });
      try {
        expect((await postWebhook(body)).status).toBe(500);
      } finally {
        interrupted.mockRestore();
      }
      expect((await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId }))!.status).toBe('PENDING');
      expect((await ctx.prisma.orm.public.Subscriptions.first({ id: subscription.id }))!.status).toBe('PENDING_PAYMENT');
      const openEvent = await ctx.prisma.orm.public.PaymentEvents
        .where({ providerEventId: asVarchar<128>(String(body.eventId)) }).select('status').first();
      expect(openEvent!.status).toBe('RECEIVED');
      expect(await ctx.prisma.orm.public.AuditLog
        .where((row) => and(row.action.eq('PAYMENT_ONLINE_SETTLED'), row.entityId.eq(subscription.paymentId))).all()).toHaveLength(0);

      const retry = await postWebhook(body);
      expect(retry.status).toBe(200);
      expect(retry.body.outcome).toBe('settled');
      expect((await ctx.prisma.orm.public.Subscriptions.first({ id: subscription.id }))!.status).toBe('ACTIVE');
      expect((await postWebhook(body)).body.outcome).toBe('duplicate');
    });

    it('settles a signed callback and activates the membership', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference, attemptId } = await startOnline(member.cookies);

      // Nothing is paid merely because the member came back from a redirect.
      const before = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(before).not.toBeNull();
      expect(before!.status).toBe('PENDING');

      mock.settle(reference);

      const response = await postWebhook(webhookBody(reference));
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe('settled');

      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PAID');
      expect(payment!.paidAt).not.toBeNull();
      expect(payment!.provider).toBe('mock');
      // The reference recorded is the one that actually settled it.
      expect(payment!.providerReference).toBe(reference);

      const activated = await ctx.prisma.orm.public.Subscriptions.first({ id: subscription.id });
      expect(activated).not.toBeNull();
      expect(activated!.status).toBe('ACTIVE');
      expect(activated!.endsAt).not.toBeNull();
      expect(activated!.startsAt).not.toBeNull();

      const attempt = await ctx.prisma.orm.public.PaymentAttempts.first({ id: attemptId });
      expect(attempt).not.toBeNull();
      expect(attempt!.status).toBe('SUCCEEDED');
      expect(attempt!.completedAt).not.toBeNull();

      const event = await ctx.prisma.orm.public.PaymentEvents
        .where((row) => row.provider.eq(asVarchar<32>('mock')))
        .first();
      expect(event).not.toBeNull();
      expect(event!.status).toBe('PROCESSED');
      expect(event!.signatureValid).toBe(true);
      expect(event!.processedAt).not.toBeNull();

      const audit = await ctx.prisma.orm.public.AuditLog
        .where((row) => and(row.action.eq('PAYMENT_ONLINE_SETTLED'), row.entityId.eq(subscription.paymentId)))
        .first();
      expect(audit).not.toBeNull();
    });

    it('does not settle on a webhook the provider does not confirm', async () => {
      // The callback is correctly signed and says PAID, but the provider's own
      // record says the money was never taken. A claim is not proof.
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);

      const response = await postWebhook(webhookBody(reference));
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe('unresolved');

      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PENDING');
    });
  });

  /* ================================================================== */
  /* Duplicate delivery                                                  */
  /* ================================================================== */

  describe('webhook dedupe', () => {
    it('retains processed event history when an open duplicate finishes with an older provider result', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);
      const body = webhookBody(reference);
      const verify = mock.verify.bind(mock);
      let releaseLookup!: () => void;
      let enterLookup!: () => void;
      const lookupEntered = new Promise<void>((resolve) => { enterLookup = resolve; });
      const heldLookup = new Promise<void>((resolve) => { releaseLookup = resolve; });
      const delayedLookup = jest.spyOn(mock, 'verify').mockImplementationOnce(async (input) => {
        enterLookup();
        await heldLookup;
        return { ...await verify(input), status: 'PENDING' as const };
      });
      const first = postWebhook(body).then((response) => response);
      try {
        await lookupEntered;
        const completed = await postWebhook(body);
        expect(completed.status).toBe(200);
        expect(completed.body.outcome).toBe('settled');
        releaseLookup();
        expect((await first).body.outcome).toBe('unresolved');
        const event = await ctx.prisma.orm.public.PaymentEvents
          .where({ providerEventId: asVarchar<128>(String(body.eventId)) }).select('status').first();
        expect(event!.status).toBe('PROCESSED');
        expect((await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId }))!.status).toBe('PAID');
      } finally {
        releaseLookup();
        await first;
        delayedLookup.mockRestore();
      }
    });

    it('processes a replayed callback once and ignores the second', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference, attemptId } = await startOnline(member.cookies);
      mock.settle(reference);

      const body = webhookBody(reference);

      const first = await postWebhook(body);
      expect(first.body.outcome).toBe('settled');

      const second = await postWebhook(body);
      expect(second.status).toBe(200);
      expect(second.body.outcome).toBe('duplicate');

      expect(
        (await ctx.prisma.orm.public.PaymentEvents
          .where((row) => row.provider.eq(asVarchar<32>('mock')))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(1);

      const attempt = await ctx.prisma.orm.public.PaymentAttempts.first({ id: attemptId });
      expect(attempt).not.toBeNull();
      expect(attempt!.status).toBe('SUCCEEDED');

      // One settlement, one activation — not two periods.
      const activated = await ctx.prisma.orm.public.Subscriptions.first({ id: subscription.id });
      expect(activated).not.toBeNull();
      expect(activated!.status).toBe('ACTIVE');
      expect(
        (await ctx.prisma.orm.public.AuditLog
          .where((row) => and(row.action.eq('PAYMENT_ONLINE_SETTLED'), row.entityId.eq(subscription.paymentId)))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(1);
    });

    it('is harmless when a second callback arrives under a different event id', async () => {
      // A provider that re-sends the same settlement as a new event defeats the
      // event-id index. The guarded payment UPDATE is the second line of defence.
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);

      await postWebhook(webhookBody(reference));

      const again = await postWebhook(webhookBody(reference));
      expect(again.status).toBe(200);
      expect(again.body.outcome).toBe('already_settled');

      expect(
        (await ctx.prisma.orm.public.PaymentEvents
          .where((row) => row.provider.eq(asVarchar<32>('mock')))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(2);
      const activated = await ctx.prisma.orm.public.Subscriptions.first({ id: subscription.id });
      expect(activated).not.toBeNull();
      expect(activated!.status).toBe('ACTIVE');
    });
  });

  /* ================================================================== */
  /* Signature                                                           */
  /* ================================================================== */

  describe('signature verification', () => {
    it('rejects a forged callback and settles nothing', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);

      const response = await postWebhook(webhookBody(reference), {
        signature: 'f'.repeat(64),
      });
      expect(response.status).toBe(403);

      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PENDING');

      // The forgery is still recorded — flagged, and with no payment attached,
      // because nothing on an unverified payload can be believed.
      const event = await ctx.prisma.orm.public.PaymentEvents
        .where((row) => row.signatureValid.eq(false))
        .first();
      expect(event).not.toBeNull();
      expect(event!.status).toBe('REJECTED');
      expect(event!.paymentId).toBeNull();
      expect(event!.providerEventId).toMatch(/^unverified:/);
    });

    it('rejects a callback whose body was altered after signing', async () => {
      const member = await signUpMember('+96171111111');
      const { reference } = await startOnline(member.cookies);
      mock.settle(reference);

      const signed = webhookBody(reference);
      const signature = mock.sign(signed);

      // Same event id, different amount — the signature no longer covers it.
      const tampered = { ...signed, amountMinor: '1' };

      const response = await postWebhook(tampered, { signature });
      expect(response.status).toBe(403);
    });

    it('does not expose a provider this deployment is not configured for', async () => {
      const member = await signUpMember('+96171111111');
      const { reference } = await startOnline(member.cookies);

      const response = await postWebhook(webhookBody(reference), { provider: 'whish' });
      expect(response.status).toBe(404);
    });
  });

  /* ================================================================== */
  /* The obligation is authoritative                                     */
  /* ================================================================== */

  describe('amount and currency', () => {
    it('refuses a callback claiming a lower amount', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);

      const response = await postWebhook(webhookBody(reference, { amountMinor: '1' }));
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe('rejected_amount');

      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PENDING');

      const event = await ctx.prisma.orm.public.PaymentEvents
        .where((row) => row.provider.eq(asVarchar<32>('mock')))
        .first();
      expect(event).not.toBeNull();
      expect(event!.status).toBe('REJECTED');
      expect(event!.rejectionReason).toBe('rejected_amount');
    });

    it('refuses a callback claiming a different currency', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);

      const response = await postWebhook(webhookBody(reference, { currency: 'LBP' }));
      expect(response.body.outcome).toBe('rejected_currency');

      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PENDING');
    });

    it('refuses a callback with no amount at all', async () => {
      const member = await signUpMember('+96171111111');
      const { reference } = await startOnline(member.cookies);
      mock.settle(reference);

      const response = await postWebhook(webhookBody(reference, { amountMinor: null }));
      expect(response.body.outcome).toBe('rejected_amount');
    });

    it('refuses when the provider itself confirms a different amount', async () => {
      // The callback agrees with us; the provider's own ledger does not. That
      // disagreement is exactly what this check exists to catch.
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference, { amountMinor: 1n });

      const response = await postWebhook(webhookBody(reference));
      expect(response.body.outcome).toBe('rejected_amount');

      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PENDING');
    });

    it('records a callback for a transaction it does not know', async () => {
      await signUpMember('+96171111111');

      const response = await postWebhook(webhookBody('mock_never_issued'));
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe('unresolved');

      const event = await ctx.prisma.orm.public.PaymentEvents
        .where((row) => row.provider.eq(asVarchar<32>('mock')))
        .first();
      expect(event).not.toBeNull();
      expect(event!.status).toBe('IGNORED');
      expect(event!.paymentId).toBeNull();
    });
  });

  /* ================================================================== */
  /* Starting a payment                                                  */
  /* ================================================================== */

  describe('initiation', () => {
    it('reuses an attempt already in flight rather than opening a second', async () => {
      const member = await signUpMember('+96171111111');
      const subscription = await requestMembership(member.cookies, 'WHISH');

      const first = await initiate(member.cookies, subscription.paymentId);
      expect(first.status).toBe(200);

      const second = await initiate(member.cookies, subscription.paymentId);
      expect(second.status).toBe(200);
      expect(second.body.reused).toBe(true);
      expect(second.body.providerReference).toBe(first.body.providerReference);

      expect(
        (await ctx.prisma.orm.public.PaymentAttempts
          .where((row) => row.paymentId.eq(subscription.paymentId))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(1);
    });

    it('opens a new attempt after the previous one failed', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);

      mock.fail(reference);
      const failed = await postWebhook(webhookBody(reference, { status: 'FAILED' }));
      expect(failed.body.outcome).toBe('failed');

      const afterFailure = await ctx.prisma.orm.public.Payments.first({
        id: subscription.paymentId,
      });
      expect(afterFailure).not.toBeNull();
      expect(afterFailure!.status).toBe('FAILED');

      const retry = await initiate(member.cookies, subscription.paymentId);
      expect(retry.status).toBe(200);
      expect(retry.body.reused).toBe(false);
      expect(retry.body.providerReference).not.toBe(reference);

      // The failed attempt is preserved, not overwritten.
      expect(
        (await ctx.prisma.orm.public.PaymentAttempts
          .where((row) => row.paymentId.eq(subscription.paymentId))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(2);
      expect(
        (await ctx.prisma.orm.public.PaymentAttempts
          .where((row) => and(row.paymentId.eq(subscription.paymentId), row.status.eq('FAILED')))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(1);
    });

    it('refuses to start an online payment for a cash obligation', async () => {
      const member = await signUpMember('+96171111111');
      const subscription = await requestMembership(member.cookies, 'CASH');

      const response = await initiate(member.cookies, subscription.paymentId);
      expect(response.status).toBe(409);
    });

    it('refuses to start a payment that is already settled', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);
      await postWebhook(webhookBody(reference));

      const response = await initiate(member.cookies, subscription.paymentId);
      expect(response.status).toBe(409);
    });

    it('does not let a member start a payment for someone else', async () => {
      const rita = await signUpMember('+96171111111');
      const nadia = await signUpMember('+96172222222');
      const subscription = await requestMembership(rita.cookies, 'WHISH');

      // NOT_FOUND, not FORBIDDEN: a stranger's payment id and a nonexistent one
      // must be indistinguishable, or this endpoint enumerates ids.
      const response = await initiate(nadia.cookies, subscription.paymentId);
      expect(response.status).toBe(404);
    });

    it('refuses a request that tries to supply an amount', async () => {
      // The mass-assignment defence: there is no field for it, so a body that
      // carries one is rejected rather than silently ignored.
      const member = await signUpMember('+96171111111');
      const subscription = await requestMembership(member.cookies, 'WHISH');

      const response = await initiate(member.cookies, subscription.paymentId, {
        amountMinor: '1',
      });
      expect(response.status).toBe(422);
    });

    it('refuses a returnUrl on an origin that is not allowed', async () => {
      const member = await signUpMember('+96171111111');
      const subscription = await requestMembership(member.cookies, 'WHISH');

      const response = await initiate(member.cookies, subscription.paymentId, {
        returnUrl: 'https://evil.example/steal',
      });
      expect(response.status).toBe(422);
    });

    it('accepts a returnUrl on an allowed origin', async () => {
      const member = await signUpMember('+96171111111');
      const subscription = await requestMembership(member.cookies, 'WHISH');

      const allowed = process.env['CORS_ALLOWED_ORIGINS']?.split(',')[0] ?? 'http://127.0.0.1:3000';
      const response = await initiate(member.cookies, subscription.paymentId, {
        returnUrl: `${allowed}/portal/return`,
      });
      expect(response.status).toBe(200);
      expect(response.body.redirectUrl).toContain(allowed);
    });

    it('does not expose a member\'s payments to another member', async () => {
      const rita = await signUpMember('+96171111111');
      const nadia = await signUpMember('+96172222222');
      await requestMembership(rita.cookies, 'WHISH');

      const response = await request(ctx.app.getHttpServer())
        .get(`${API}/me/payments`)
        .set('Cookie', nadia.cookies);

      expect(response.status).toBe(200);
      expect(response.body).toEqual([]);
    });
  });

  /* ================================================================== */
  /* Idempotency                                                         */
  /* ================================================================== */

  describe('Idempotency-Key', () => {
    it('returns the original result for a repeated key', async () => {
      const member = await signUpMember('+96171111111');
      const key = randomUUID();

      const first = await requestMembership(member.cookies, 'WHISH', key);
      const second = await requestMembership(member.cookies, 'WHISH', key);

      expect(second.id).toBe(first.id);
      expect(second.paymentId).toBe(first.paymentId);

      // One obligation, not two.
      expect(
        (await ctx.prisma.orm.public.Payments
          .where((row) => row.memberId.eq(member.memberId))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(1);
      expect(
        (await ctx.prisma.orm.public.Subscriptions
          .where((row) => row.memberId.eq(member.memberId))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(1);
    });

    it('treats two different keys as two distinct requests', async () => {
      const member = await signUpMember('+96171111111');

      const first = await requestMembership(member.cookies, 'CASH', randomUUID());
      expect(first.status).toBe('PENDING_APPROVAL');

      // The second is refused by the one-pending-per-member index, which is the
      // invariant that makes a duplicate obligation impossible regardless of key.
      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/me/subscriptions`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .set('Idempotency-Key', randomUUID())
        .send({ planId, method: 'CASH' });

      expect(response.status).toBe(409);
      expect(
        (await ctx.prisma.orm.public.Payments
          .where((row) => row.memberId.eq(member.memberId))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(1);
    });

    it('refuses an over-long key rather than letting the database reject it', async () => {
      const member = await signUpMember('+96171111111');

      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/me/subscriptions`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .set('Idempotency-Key', 'k'.repeat(65))
        .send({ planId, method: 'CASH' });

      expect(response.status).toBe(422);
    });
  });

  /* ================================================================== */
  /* Reconciliation                                                      */
  /* ================================================================== */

  describe('reconciliation', () => {
    it('settles a payment the provider took but never called back about', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);

      mock.settle(reference);
      // No webhook is delivered at all — the callback was lost.

      const report = await reconciliation.reconcilePayment(subscription.paymentId);
      expect(report.outcome).toBe('settled');

      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PAID');
      expect(payment!.providerReference).toBe(reference);

      const activated = await ctx.prisma.orm.public.Subscriptions.first({ id: subscription.id });
      expect(activated).not.toBeNull();
      expect(activated!.status).toBe('ACTIVE');
    });

    it('leaves a payment alone while the provider still says pending', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription } = await startOnline(member.cookies);

      const report = await reconciliation.reconcilePayment(subscription.paymentId);
      expect(report).toMatchObject({ outcome: 'pending', retryable: true });

      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PENDING');
    });

    it('refuses to settle when the provider collected a different amount', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);

      mock.settle(reference, { amountMinor: 1n });

      const report = await reconciliation.reconcilePayment(subscription.paymentId);
      expect(report).toMatchObject({ outcome: 'rejected_amount', retryable: false });

      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment).not.toBeNull();
      expect(payment!.status).toBe('PENDING');
    });

    it('activates a membership that was paid but never activated', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);
      await postWebhook(webhookBody(reference));

      // Reproduce a crash between the payment commit and the activation.
      await ctx.prisma.orm.public.Subscriptions.where({ id: subscription.id }).update({
        status: 'PENDING_PAYMENT',
        startsAt: null,
        endsAt: null,
      });

      const report = await reconciliation.reconcilePayment(subscription.paymentId);
      expect(report.outcome).toBe('already_settled');

      const activated = await ctx.prisma.orm.public.Subscriptions.first({ id: subscription.id });
      expect(activated).not.toBeNull();
      expect(activated!.status).toBe('ACTIVE');
      expect(activated!.endsAt).not.toBeNull();
    });

    it('is safe to run repeatedly', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);

      await reconciliation.reconcilePayment(subscription.paymentId);
      const second = await reconciliation.reconcilePayment(subscription.paymentId);

      expect(second.outcome).toBe('already_settled');
      expect(
        (await ctx.prisma.orm.public.AuditLog
          .where((row) => and(row.action.eq('PAYMENT_ONLINE_SETTLED'), row.entityId.eq(subscription.paymentId)))
          .aggregate((aggregate) => ({ n: aggregate.count() }))).n,
      ).toBe(1);
    });

    it('checks only the selected payment and leaves unrelated attempts alone', async () => {
      const firstMember = await signUpMember('+96171111111');
      const secondMember = await signUpMember('+96171111112');
      const first = await startOnline(firstMember.cookies);
      const second = await startOnline(secondMember.cookies);
      mock.settle(first.reference);
      mock.settle(second.reference);

      expect((await reconciliation.reconcilePayment(first.subscription.paymentId)).outcome).toBe('settled');
      expect((await ctx.prisma.orm.public.Payments.first({ id: second.subscription.paymentId }))!.status).toBe('PENDING');
      expect((await ctx.prisma.orm.public.PaymentAttempts.first({ id: second.attemptId }))!.status).toBe('STARTED');
    });
  });

  /* ================================================================== */
  /* Admin                                                               */
  /* ================================================================== */

  describe('admin access', () => {
    async function adminCookies(): Promise<string[]> {
      const { hash, params } = await hashPassword('AdminPass!2345678');
      await ctx.prisma.runInTransaction(async (tx) => {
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
      });

      const login = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/auth/login`)
        .set(CSRF_HEADERS)
        .send({ email: 'admin@test.example', password: 'AdminPass!2345678' });
      expect(login.status).toBe(200);
      return login.headers['set-cookie'] as unknown as string[];
    }

    it('shows an admin the provider trail for a payment', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference, attemptId } = await startOnline(member.cookies);
      mock.settle(reference);
      await postWebhook(webhookBody(reference));

      const cookies = await adminCookies();
      const response = await request(ctx.app.getHttpServer())
        .get(`${API}/admin/payments/${subscription.paymentId}`)
        .set('Cookie', cookies);

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('PAID');
      expect(response.body.attempts).toHaveLength(1);
      expect(response.body.attempts[0].id).toBe(attemptId);
      expect(response.body.attempts[0].status).toBe('SUCCEEDED');
      expect(response.body.events).toHaveLength(1);
      expect(response.body.subscriptionStatus).toBe('ACTIVE');
      expect(response.body.member.phone).toBe('+96171111111');
    });

    it('requires an admin session to read payments', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription } = await startOnline(member.cookies);

      const response = await request(ctx.app.getHttpServer())
        .get(`${API}/admin/payments/${subscription.paymentId}`)
        .set('Cookie', member.cookies);

      // 401, not 403: admin routes read the ADMIN cookie, so a member's cookie
      // is simply not a credential here. The two audiences never resolve to each
      // other even if the cookie names were somehow confused.
      expect(response.status).toBe(401);
    });

    it.each(['CASH', 'WHISH'] as const)('records a %s refund and stops the membership', async (method) => {
      const member = await signUpMember('+96171111111');
      const cookies = await adminCookies();
      let subscription: SubscriptionBody;
      if (method === 'CASH') {
        subscription = await requestMembership(member.cookies, 'CASH');
        const paid = await request(ctx.app.getHttpServer())
          .post(`${API}/admin/payments/${subscription.paymentId}/cash-confirm`)
          .set(CSRF_HEADERS).set('Cookie', cookies);
        expect(paid.status).toBe(204);
      } else {
        const online = await startOnline(member.cookies);
        subscription = online.subscription;
        mock.settle(online.reference);
        expect((await postWebhook(webhookBody(online.reference))).status).toBe(200);
      }

      const refund = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${subscription.paymentId}/refund`)
        .set(CSRF_HEADERS).set('Cookie', cookies).send({ reason: 'Returned at the desk' });
      expect(refund.status).toBe(204);
      const payment = await ctx.prisma.orm.public.Payments.first({ id: subscription.paymentId });
      expect(payment!.status).toBe('REFUNDED');
      expect(payment!.refundedAt).not.toBeNull();
      expect(payment!.refundAmountMinor).toBe(PLAN_PRICE_USD);
      expect(payment!.refundReason).toBe('Returned at the desk');
      const stopped = await ctx.prisma.orm.public.Subscriptions.first({ id: subscription.id });
      expect(stopped!.status).toBe('CANCELLED');
      const view = await request(ctx.app.getHttpServer())
        .get(`${API}/admin/payments/${subscription.paymentId}`).set('Cookie', cookies);
      expect(view.body).toMatchObject({ status: 'REFUNDED', subscriptionStatus: 'CANCELLED' });
      const audit = await ctx.prisma.orm.public.AuditLog
        .where((row) => row.entityId.eq(subscription.paymentId))
        .where((row) => row.action.eq('PAYMENT_REFUNDED')).all();
      expect(audit).toHaveLength(1);
      expect(audit[0]!.actorId).not.toBeNull();
      // Reconciliation must never reinstate the refunded membership.
      await reconciliation.reconcilePayment(subscription.paymentId);
      expect((await ctx.prisma.orm.public.Subscriptions.first({ id: subscription.id }))!.status).toBe('CANCELLED');
    });

    it('allows only one concurrent refund and rejects unpaid or member requests', async () => {
      const member = await signUpMember('+96171111111');
      const cookies = await adminCookies();
      const subscription = await requestMembership(member.cookies, 'CASH');
      const refund = (session: string[]) => request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${subscription.paymentId}/refund`)
        .set(CSRF_HEADERS).set('Cookie', session).send({});
      expect((await refund(member.cookies)).status).toBe(401);
      expect((await refund(cookies)).status).toBe(409);
      await request(ctx.app.getHttpServer())
        .post(`${API}/admin/payments/${subscription.paymentId}/cash-confirm`)
        .set(CSRF_HEADERS).set('Cookie', cookies).expect(204);
      const responses = await Promise.all([refund(cookies), refund(cookies)]);
      expect(responses.map((response) => response.status).sort()).toEqual([204, 409]);
      const audits = await ctx.prisma.orm.public.AuditLog
        .where((row) => row.entityId.eq(subscription.paymentId))
        .where((row) => row.action.eq('PAYMENT_REFUNDED')).all();
      expect(audits).toHaveLength(1);
    });
  });
});
