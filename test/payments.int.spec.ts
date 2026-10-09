import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { hashPassword } from '../src/core/auth/password';
import { PaymentReconciliationService } from '../src/domain/payments/payment-reconciliation.service';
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

    const plan = await ctx.prisma.membershipPlan.create({
      data: {
        name: { en: 'Special Offer', ar: 'عرض خاص' },
        description: { en: 'Everything', ar: 'كل شيء' },
        period: 'MONTHLY',
        durationDays: PLAN_DAYS,
        priceMinor: PLAN_PRICE_USD,
        currencyCode: 'USD',
        entitlementMode: 'INCLUDED',
        includedPerCycle: null,
        benefits: [],
        limitations: [],
        featured: true,
        status: 'PUBLISHED',
      },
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
        fatherName: 'Elias',
        familyName: 'Khoury',
        phone,
        password: 'Str0ngPass!23',
        confirmPassword: 'Str0ngPass!23',
      });
    expect(response.status).toBe(201);

    const user = await ctx.prisma.user.findUniqueOrThrow({
      where: { phoneNormalized: phone },
      include: { member: true },
    });

    return { memberId: user.member!.id, cookies: response.headers['set-cookie'] as unknown as string[] };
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

  /** Moves a payment's creation time into the past so the sweep will consider it. */
  async function backdatePayment(paymentId: string, minutes = 10): Promise<void> {
    await ctx.prisma.payment.update({
      where: { id: paymentId },
      data: { createdAt: new Date(Date.now() - minutes * 60_000) },
    });
  }

  /* ================================================================== */
  /* The happy path                                                      */
  /* ================================================================== */

  describe('online settlement', () => {
    it('settles a signed callback and activates the membership', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference, attemptId } = await startOnline(member.cookies);

      // Nothing is paid merely because the member came back from a redirect.
      const before = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(before.status).toBe('PENDING');

      mock.settle(reference);

      const response = await postWebhook(webhookBody(reference));
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe('settled');

      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(payment.status).toBe('PAID');
      expect(payment.paidAt).not.toBeNull();
      expect(payment.provider).toBe('mock');
      // The reference recorded is the one that actually settled it.
      expect(payment.providerReference).toBe(reference);

      const activated = await ctx.prisma.subscription.findUniqueOrThrow({
        where: { id: subscription.id },
      });
      expect(activated.status).toBe('ACTIVE');
      expect(activated.endsAt).not.toBeNull();
      expect(activated.startsAt).not.toBeNull();

      const attempt = await ctx.prisma.paymentAttempt.findUniqueOrThrow({
        where: { id: attemptId },
      });
      expect(attempt.status).toBe('SUCCEEDED');
      expect(attempt.completedAt).not.toBeNull();

      const event = await ctx.prisma.paymentEvent.findFirstOrThrow({
        where: { provider: 'mock' },
      });
      expect(event.status).toBe('PROCESSED');
      expect(event.signatureValid).toBe(true);
      expect(event.processedAt).not.toBeNull();

      const audit = await ctx.prisma.auditLog.findFirst({
        where: { action: 'PAYMENT_ONLINE_SETTLED', entityId: subscription.paymentId },
      });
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

      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(payment.status).toBe('PENDING');
    });
  });

  /* ================================================================== */
  /* Duplicate delivery                                                  */
  /* ================================================================== */

  describe('webhook dedupe', () => {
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

      expect(await ctx.prisma.paymentEvent.count({ where: { provider: 'mock' } })).toBe(1);

      const attempt = await ctx.prisma.paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
      expect(attempt.status).toBe('SUCCEEDED');

      // One settlement, one activation — not two periods.
      const activated = await ctx.prisma.subscription.findUniqueOrThrow({
        where: { id: subscription.id },
      });
      expect(activated.status).toBe('ACTIVE');
      expect(
        await ctx.prisma.auditLog.count({
          where: { action: 'PAYMENT_ONLINE_SETTLED', entityId: subscription.paymentId },
        }),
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

      expect(await ctx.prisma.paymentEvent.count({ where: { provider: 'mock' } })).toBe(2);
      const activated = await ctx.prisma.subscription.findUniqueOrThrow({
        where: { id: subscription.id },
      });
      expect(activated.status).toBe('ACTIVE');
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

      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(payment.status).toBe('PENDING');

      // The forgery is still recorded — flagged, and with no payment attached,
      // because nothing on an unverified payload can be believed.
      const event = await ctx.prisma.paymentEvent.findFirstOrThrow({
        where: { signatureValid: false },
      });
      expect(event.status).toBe('REJECTED');
      expect(event.paymentId).toBeNull();
      expect(event.providerEventId).toMatch(/^unverified:/);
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

      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(payment.status).toBe('PENDING');

      const event = await ctx.prisma.paymentEvent.findFirstOrThrow({ where: { provider: 'mock' } });
      expect(event.status).toBe('REJECTED');
      expect(event.rejectionReason).toBe('rejected_amount');
    });

    it('refuses a callback claiming a different currency', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);

      const response = await postWebhook(webhookBody(reference, { currency: 'LBP' }));
      expect(response.body.outcome).toBe('rejected_currency');

      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(payment.status).toBe('PENDING');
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

      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(payment.status).toBe('PENDING');
    });

    it('records a callback for a transaction it does not know', async () => {
      await signUpMember('+96171111111');

      const response = await postWebhook(webhookBody('mock_never_issued'));
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe('unresolved');

      const event = await ctx.prisma.paymentEvent.findFirstOrThrow({ where: { provider: 'mock' } });
      expect(event.status).toBe('IGNORED');
      expect(event.paymentId).toBeNull();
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
        await ctx.prisma.paymentAttempt.count({ where: { paymentId: subscription.paymentId } }),
      ).toBe(1);
    });

    it('opens a new attempt after the previous one failed', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);

      mock.fail(reference);
      const failed = await postWebhook(webhookBody(reference, { status: 'FAILED' }));
      expect(failed.body.outcome).toBe('failed');

      const afterFailure = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(afterFailure.status).toBe('FAILED');

      const retry = await initiate(member.cookies, subscription.paymentId);
      expect(retry.status).toBe(200);
      expect(retry.body.reused).toBe(false);
      expect(retry.body.providerReference).not.toBe(reference);

      // The failed attempt is preserved, not overwritten.
      expect(
        await ctx.prisma.paymentAttempt.count({ where: { paymentId: subscription.paymentId } }),
      ).toBe(2);
      expect(
        await ctx.prisma.paymentAttempt.count({
          where: { paymentId: subscription.paymentId, status: 'FAILED' },
        }),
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
      expect(await ctx.prisma.payment.count({ where: { memberId: member.memberId } })).toBe(1);
      expect(
        await ctx.prisma.subscription.count({ where: { memberId: member.memberId } }),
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
      expect(await ctx.prisma.payment.count({ where: { memberId: member.memberId } })).toBe(1);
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
      await backdatePayment(subscription.paymentId);

      const report = await reconciliation.reconcile();
      expect(report.settledFromProvider).toBe(1);

      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(payment.status).toBe('PAID');
      expect(payment.providerReference).toBe(reference);

      const activated = await ctx.prisma.subscription.findUniqueOrThrow({
        where: { id: subscription.id },
      });
      expect(activated.status).toBe('ACTIVE');
    });

    it('leaves a payment alone while the provider still says pending', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription } = await startOnline(member.cookies);
      await backdatePayment(subscription.paymentId);

      const report = await reconciliation.reconcile();
      expect(report.settledFromProvider).toBe(0);

      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(payment.status).toBe('PENDING');
    });

    it('refuses to settle when the provider collected a different amount', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);

      mock.settle(reference, { amountMinor: 1n });
      await backdatePayment(subscription.paymentId);

      const report = await reconciliation.reconcile();
      expect(report.settledFromProvider).toBe(0);

      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: subscription.paymentId },
      });
      expect(payment.status).toBe('PENDING');
    });

    it('activates a membership that was paid but never activated', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);
      await postWebhook(webhookBody(reference));

      // Reproduce a crash between the payment commit and the activation.
      await ctx.prisma.subscription.update({
        where: { id: subscription.id },
        data: { status: 'PENDING_PAYMENT', startsAt: null, endsAt: null },
      });

      const report = await reconciliation.reconcile();
      expect(report.repairedEntitlements).toBe(1);

      const activated = await ctx.prisma.subscription.findUniqueOrThrow({
        where: { id: subscription.id },
      });
      expect(activated.status).toBe('ACTIVE');
      expect(activated.endsAt).not.toBeNull();
    });

    it('is safe to run repeatedly', async () => {
      const member = await signUpMember('+96171111111');
      const { subscription, reference } = await startOnline(member.cookies);
      mock.settle(reference);
      await backdatePayment(subscription.paymentId);

      await reconciliation.reconcile();
      const second = await reconciliation.reconcile();

      expect(second.settledFromProvider).toBe(0);
      expect(
        await ctx.prisma.auditLog.count({
          where: { action: 'PAYMENT_ONLINE_SETTLED', entityId: subscription.paymentId },
        }),
      ).toBe(1);
    });

    it('closes an attempt nobody ever finished', async () => {
      const member = await signUpMember('+96171111111');
      const { attemptId } = await startOnline(member.cookies);

      await ctx.prisma.paymentAttempt.update({
        where: { id: attemptId },
        data: { startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
      });
      await backdatePayment((await ctx.prisma.paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } })).paymentId);

      const report = await reconciliation.reconcile();
      expect(report.abandonedAttempts).toBe(1);

      const attempt = await ctx.prisma.paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
      expect(attempt.status).toBe('ABANDONED');
      expect(attempt.completedAt).not.toBeNull();
    });
  });

  /* ================================================================== */
  /* Admin                                                               */
  /* ================================================================== */

  describe('admin access', () => {
    async function adminCookies(): Promise<string[]> {
      const { hash, params } = await hashPassword('AdminPass!2345678');
      await ctx.prisma.user.create({
        data: {
          role: 'ADMIN',
          firstName: 'Studio',
          fatherName: '',
          familyName: 'Owner',
          email: 'admin@test.example',
          emailNormalized: 'admin@test.example',
          phone: '+96170000000',
          phoneNormalized: '+96170000000',
          credential: { create: { passwordHash: hash, params: params as unknown as object } },
        },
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
  });
});
