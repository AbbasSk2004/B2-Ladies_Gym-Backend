import type {
  PaymentAttemptStatus,
  PaymentEventStatus,
  PaymentMethod,
  PaymentPurpose,
  PaymentStatus,
  Prisma,
} from '../../generated/prisma/client';
import { Injectable, Logger } from '@nestjs/common';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import type { Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';
import type { PaymentProvider } from './payment-provider';
import type { AdminPaymentView, PaymentView } from './views';

export interface ObligationInput {
  memberId: string;
  purpose: PaymentPurpose;
  amountMinor: bigint;
  currencyCode: string;
  method?: PaymentMethod | null;
  subscriptionId?: string | null;
  enrollmentId?: string | null;
  /**
   * Client-supplied on creation. The unique index on the column — not a
   * read-then-write check — is what makes a retried request safe.
   */
  idempotencyKey?: string | null;
}

/** Statuses from which an online payment may still be started or retried. */
const PAYABLE_STATUSES = ['REQUIRED', 'PENDING', 'FAILED'] as const;

/**
 * How long an un-answered attempt is honoured before a new one may be created.
 *
 * A member who double-clicks "Pay" must not open two transactions at the
 * provider. Inside this window the existing attempt is handed back instead; past
 * it, the attempt is treated as abandoned and a genuine retry is allowed.
 */
const OPEN_ATTEMPT_TTL_MS = 15 * 60 * 1000;

export interface SettledPayment {
  id: string;
  memberId: string;
  purpose: PaymentPurpose;
  subscriptionId: string | null;
  enrollmentId: string | null;
  amountMinor: bigint;
  currencyCode: string;
  status: string;
  provider: string | null;
}

export interface InitiatedAttempt {
  attemptId: string;
  providerReference: string;
  redirectUrl: string | null;
  reused: boolean;
}

/**
 * Payment obligations, provider attempts, and settlement.
 *
 * Scope: creating the row that represents "this member owes this", the guarded
 * cash transition, the guarded provider-settled transition, attempt bookkeeping
 * and webhook-event dedupe.
 *
 * Two rules hold everywhere in this file:
 *
 *  1. **Amounts are never taken from a request.** Every figure written to
 *     `payments` is read from the stored obligation, which was itself snapshotted
 *     from the plan or session row. The provider's own figures are only ever
 *     *compared* with ours, never written.
 *
 *  2. **No transaction is held open across a provider call.** The intent is
 *     committed first, the provider is called with nothing open, and the result
 *     is stored afterwards (spec §79). A transaction held across a Whish round
 *     trip would serialise every other writer behind one slow HTTP call.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /* ------------------------------------------------------------------ */
  /* Obligations                                                         */
  /* ------------------------------------------------------------------ */

  /**
   * Creates the obligation row.
   *
   * The amount and currency are resolved by the CALLER from the plan or session
   * row — never from a request body. A CHECK constraint enforces that exactly
   * one of subscriptionId / enrollmentId is set and that it matches `purpose`.
   */
  async createObligation(
    tx: Prisma.TransactionClient,
    input: ObligationInput,
  ): Promise<{ id: string }> {
    const status = input.method === 'CASH' ? 'PENDING_CASH' : 'REQUIRED';

    const payment = await tx.payment.create({
      data: {
        memberId: input.memberId,
        purpose: input.purpose,
        method: input.method ?? null,
        status,
        amountMinor: input.amountMinor,
        currencyCode: input.currencyCode,
        subscriptionId: input.subscriptionId ?? null,
        enrollmentId: input.enrollmentId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      },
      select: { id: true },
    });

    return payment;
  }

  /**
   * Resolves the obligation a repeated Idempotency-Key already produced.
   *
   * Called after the unique index rejected a duplicate create. Returns null when
   * the key is unknown, which means the collision came from somewhere else and
   * the caller should surface the conflict rather than invent a result.
   */
  async findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<{ id: string; subscriptionId: string | null; enrollmentId: string | null } | null> {
    return this.prisma.payment.findUnique({
      where: { idempotencyKey },
      select: { id: true, subscriptionId: true, enrollmentId: true },
    });
  }

  /* ------------------------------------------------------------------ */
  /* Cash settlement                                                     */
  /* ------------------------------------------------------------------ */

  /**
   * Marks a cash obligation paid.
   *
   * A guarded conditional UPDATE rather than a read-then-write: two desk
   * terminals pressing "Mark cash paid" at the same moment produce one update
   * and one zero-row result, which becomes a 409. The frontend's
   * `canMarkCashPaid()` + `replacePayment()` was a read followed by a write with
   * a gap in between.
   */
  async settleCash(
    tx: Prisma.TransactionClient,
    paymentId: string,
    actorId: string,
  ): Promise<SettledPayment> {
    const { count } = await tx.payment.updateMany({
      where: { id: paymentId, status: 'PENDING_CASH', method: 'CASH' },
      data: {
        status: 'PAID',
        paidAt: new Date(),
        settledById: actorId,
      },
    });

    if (count === 0) {
      // Either it was already settled by someone else, or it was never a cash
      // obligation. Both are conflicts, not a bad request.
      const existing = await tx.payment.findUnique({
        where: { id: paymentId },
        select: { status: true, method: true, subscriptionId: true, enrollmentId: true },
      });
      if (!existing) throw errors.notFound('payment');
      if (existing.status === 'PAID') throw new AppError(ErrorCode.PAYMENT_ALREADY_SETTLED);
      throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
        context: { status: existing.status, method: existing.method },
      });
    }

    return tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: {
        id: true,
        memberId: true,
        purpose: true,
        subscriptionId: true,
        enrollmentId: true,
        amountMinor: true,
        currencyCode: true,
        status: true,
        provider: true,
      },
    });
  }

  /* ------------------------------------------------------------------ */
  /* Online: starting an attempt                                         */
  /* ------------------------------------------------------------------ */

  /**
   * Starts a trip to the provider for a member's own obligation.
   *
   * Ownership is checked by returning NOT_FOUND rather than FORBIDDEN for
   * someone else's payment: a member's own payment id and a stranger's must be
   * indistinguishable, or the endpoint becomes a way to enumerate which ids
   * exist (spec §23, §85).
   */
  async initiateOnline(input: {
    paymentId: string;
    memberId: string;
    returnUrl: string;
    provider: PaymentProvider;
  }): Promise<InitiatedAttempt> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: input.paymentId },
      select: {
        id: true,
        memberId: true,
        method: true,
        status: true,
        amountMinor: true,
        currencyCode: true,
        idempotencyKey: true,
      },
    });

    if (!payment || payment.memberId !== input.memberId) throw errors.notFound('payment');

    if (payment.method !== 'WHISH') {
      throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
        message: 'This payment is not settled online',
        context: { method: payment.method },
      });
    }

    if (!PAYABLE_STATUSES.includes(payment.status as (typeof PAYABLE_STATUSES)[number])) {
      throw new AppError(
        payment.status === 'PAID'
          ? ErrorCode.PAYMENT_ALREADY_SETTLED
          : ErrorCode.PAYMENT_NOT_PAYABLE,
        { context: { status: payment.status } },
      );
    }

    const reused = await this.findOpenAttempt(payment.id);
    if (reused) return reused;

    // 1. Record the intent and COMMIT — with no provider call inside it.
    const attempt = await this.prisma.paymentAttempt.create({
      data: {
        paymentId: payment.id,
        provider: input.provider.name,
        status: 'STARTED',
        // Snapshot of the obligation, so a later change to the payment cannot
        // rewrite what was actually attempted.
        amountMinor: payment.amountMinor,
        currencyCode: payment.currencyCode,
      },
      select: { id: true },
    });

    // 2. Call the provider with nothing open.
    let result;
    try {
      result = await input.provider.createAttempt({
        paymentId: payment.id,
        amountMinor: payment.amountMinor,
        currencyCode: payment.currencyCode,
        returnUrl: input.returnUrl,
        idempotencyKey: payment.idempotencyKey,
      });
    } catch (error) {
      // The attempt is closed, never deleted: reconciliation and support both
      // need to see that we tried and what came back.
      await this.prisma.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          status: 'FAILED',
          completedAt: new Date(),
          errorCode: error instanceof AppError ? error.code : 'PROVIDER_ERROR',
          errorCategory: 'PROVIDER_REQUEST',
        },
      });
      this.logger.warn(
        `Provider ${input.provider.name} failed to open an attempt for payment ${payment.id}`,
      );
      throw error;
    }

    // 3. Store what came back. Two short statements, no network call inside.
    await this.prisma.runInTransaction(async (tx) => {
      await tx.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          providerReference: result.providerReference,
          externalId: result.externalId,
          metadata: {
            redirectUrl: result.redirectUrl,
            rawStatus: result.rawStatus,
          } satisfies Prisma.InputJsonObject,
        },
      });

      // `providerReference` is deliberately NOT set here. It is written when the
      // payment actually settles, so it always names the reference that settled
      // it rather than the most recent one that was merely tried.
      await tx.payment.updateMany({
        where: { id: payment.id, status: { in: [...PAYABLE_STATUSES] } },
        data: { status: 'PENDING', provider: input.provider.name },
      });
    });

    return {
      attemptId: attempt.id,
      providerReference: result.providerReference,
      redirectUrl: result.redirectUrl,
      reused: false,
    };
  }

  /** An attempt still in flight, if one was opened recently enough to honour. */
  private async findOpenAttempt(paymentId: string): Promise<InitiatedAttempt | null> {
    const open = await this.prisma.paymentAttempt.findFirst({
      where: {
        paymentId,
        status: 'STARTED',
        providerReference: { not: null },
        startedAt: { gt: new Date(Date.now() - OPEN_ATTEMPT_TTL_MS) },
      },
      orderBy: { startedAt: 'desc' },
      select: { id: true, providerReference: true, metadata: true },
    });

    if (!open?.providerReference) return null;

    const metadata = open.metadata as { redirectUrl?: unknown } | null;

    return {
      attemptId: open.id,
      providerReference: open.providerReference,
      redirectUrl: typeof metadata?.redirectUrl === 'string' ? metadata.redirectUrl : null,
      reused: true,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Online: resolving and settling                                      */
  /* ------------------------------------------------------------------ */

  /**
   * Finds the obligation a provider reference belongs to.
   *
   * The attempt table is searched first: a retried payment has several
   * references pointing at one obligation, and an earlier attempt's reference
   * can be the one a delayed callback quotes.
   */
  async findPaymentIdByProviderReference(
    provider: string,
    providerReference: string,
  ): Promise<string | null> {
    const attempt = await this.prisma.paymentAttempt.findFirst({
      where: { provider, providerReference },
      select: { paymentId: true },
    });
    if (attempt) return attempt.paymentId;

    const payment = await this.prisma.payment.findFirst({
      where: { provider, providerReference },
      select: { id: true },
    });
    return payment?.id ?? null;
  }

  /**
   * Moves an obligation to PAID on a provider's authoritative word.
   *
   * Guarded by status so the transition happens exactly once: a duplicate
   * callback finds the payment already PAID and reports `changed: false` instead
   * of re-settling. An obligation that is CANCELLED, REFUNDED or otherwise past
   * paying is a conflict, not a silent success.
   *
   * The caller supplies the reference only AFTER comparing the provider's amount
   * and currency with the stored ones — this method does not do that comparison,
   * because it must not be callable without it.
   */
  async settleFromProvider(
    tx: Prisma.TransactionClient,
    input: { paymentId: string; provider: string; providerReference: string },
  ): Promise<{ changed: boolean; payment: SettledPayment }> {
    const now = new Date();

    const { count } = await tx.payment.updateMany({
      where: { id: input.paymentId, status: { in: ['REQUIRED', 'PENDING'] } },
      data: {
        status: 'PAID',
        paidAt: now,
        provider: input.provider,
        providerReference: input.providerReference,
      },
    });

    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: input.paymentId },
      select: {
        id: true,
        memberId: true,
        purpose: true,
        subscriptionId: true,
        enrollmentId: true,
        amountMinor: true,
        currencyCode: true,
        status: true,
        provider: true,
      },
    });

    if (count === 0) {
      if (payment.status === 'PAID') {
        // The idempotent case: a replayed callback for a payment already settled.
        await this.closeAttempts(tx, input.paymentId, 'SUCCEEDED');
        return { changed: false, payment };
      }
      throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
        message: 'Payment is not in a state that can be settled',
        context: { status: payment.status },
      });
    }

    await this.closeAttempts(tx, input.paymentId, 'SUCCEEDED');
    return { changed: true, payment };
  }

  /**
   * Records a definitive failure from the provider.
   *
   * The obligation is left payable (FAILED is a status `initiateOnline` accepts)
   * so the member can try again — a retry opens a NEW attempt rather than
   * reopening the failed one, which is what §40 requires.
   */
  async failFromProvider(
    tx: Prisma.TransactionClient,
    input: { paymentId: string; provider: string; providerReference: string | null },
  ): Promise<boolean> {
    const { count } = await tx.payment.updateMany({
      where: { id: input.paymentId, status: { in: ['REQUIRED', 'PENDING'] } },
      data: { status: 'FAILED', failedAt: new Date() },
    });

    await this.closeAttempts(tx, input.paymentId, 'FAILED');
    return count > 0;
  }

  private async closeAttempts(
    tx: Prisma.TransactionClient,
    paymentId: string,
    status: 'SUCCEEDED' | 'FAILED' | 'ABANDONED',
  ): Promise<void> {
    await tx.paymentAttempt.updateMany({
      where: { paymentId, status: 'STARTED' },
      data: { status, completedAt: new Date() },
    });
  }

  /* ------------------------------------------------------------------ */
  /* Webhook event records                                               */
  /* ------------------------------------------------------------------ */

  /**
   * Records a provider callback.
   *
   * `createMany` with `skipDuplicates` compiles to `ON CONFLICT DO NOTHING`, so
   * the UNIQUE(provider, providerEventId) index decides uniqueness in one
   * statement. The alternative — a SELECT then an INSERT — has a gap between the
   * two in which two concurrent deliveries of the same callback both decide they
   * are first. That gap is the entire reason webhook handling is hard.
   *
   * A duplicate is not an error: it returns `duplicate: true` and the caller
   * stops. This is what makes a replayed webhook harmless.
   *
   * The row is written even when the signature did not verify, so a forged
   * callback leaves evidence. `providerEventId` is then a fingerprint of the
   * raw bytes rather than a claimed id, because on an unverified payload the
   * claimed id is attacker-controlled.
   */
  async recordEvent(input: {
    provider: string;
    providerEventId: string;
    eventType: string | null;
    signatureValid: boolean;
    paymentId: string | null;
    status: PaymentEventStatus;
    rejectionReason?: string | null;
    payload?: Prisma.InputJsonValue;
  }): Promise<{ id: string; duplicate: boolean }> {
    const { count } = await this.prisma.paymentEvent.createMany({
      data: [
        {
          provider: input.provider,
          providerEventId: input.providerEventId,
          eventType: input.eventType,
          signatureValid: input.signatureValid,
          paymentId: input.paymentId,
          status: input.status,
          rejectionReason: input.rejectionReason ?? null,
          payload: input.payload,
        },
      ],
      skipDuplicates: true,
    });

    const row = await this.prisma.paymentEvent.findUniqueOrThrow({
      where: {
        provider_providerEventId: {
          provider: input.provider,
          providerEventId: input.providerEventId,
        },
      },
      select: { id: true },
    });

    return { id: row.id, duplicate: count === 0 };
  }

  /** Closes out an event once its business effect has been applied. */
  async markEventProcessed(
    tx: Prisma.TransactionClient,
    eventId: string,
    status: PaymentEventStatus,
    rejectionReason?: string | null,
  ): Promise<void> {
    await tx.paymentEvent.update({
      where: { id: eventId },
      data: {
        status,
        processedAt: new Date(),
        ...(rejectionReason !== undefined ? { rejectionReason } : {}),
      },
    });
  }

  /* ------------------------------------------------------------------ */
  /* Reading                                                             */
  /* ------------------------------------------------------------------ */

  async listForMember(memberId: string): Promise<PaymentView[]> {
    const payments = await this.prisma.payment.findMany({
      where: { memberId },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: PAYMENT_SELECT,
    });
    return payments.map(toPaymentView);
  }

  async listForAdmin(query: {
    page: number;
    pageSize: number;
    skip: number;
    q?: string;
  }): Promise<Page<AdminPaymentView>> {
    const where = paymentSearchFilter(query.q);

    const [total, rows] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: query.skip,
        take: query.pageSize,
        select: ADMIN_PAYMENT_SELECT,
      }),
    ]);

    return {
      items: rows.map(toAdminPaymentView),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  async getForAdmin(id: string): Promise<AdminPaymentView> {
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      select: ADMIN_PAYMENT_SELECT,
    });
    if (!payment) throw errors.notFound('payment');
    return toAdminPaymentView(payment);
  }
}

/* -------------------------------------------------------------------------- */
/* Read projections                                                            */
/* -------------------------------------------------------------------------- */

const PAYMENT_SELECT = {
  id: true,
  memberId: true,
  purpose: true,
  method: true,
  status: true,
  amountMinor: true,
  currencyCode: true,
  currency: { select: { exponent: true } },
  provider: true,
  providerReference: true,
  settledById: true,
  subscriptionId: true,
  enrollmentId: true,
  createdAt: true,
  paidAt: true,
  failedAt: true,
  refundedAt: true,
} as const satisfies Prisma.PaymentSelect;

/**
 * The admin projection adds the provider trail.
 *
 * Attempts and events are capped rather than unbounded — a payment retried
 * twenty times must not turn one row in a list into an unbounded response.
 */
const ADMIN_PAYMENT_SELECT = {
  ...PAYMENT_SELECT,
  attempts: {
    orderBy: { startedAt: 'desc' },
    take: 20,
    select: {
      id: true,
      provider: true,
      providerReference: true,
      status: true,
      amountMinor: true,
      currencyCode: true,
      startedAt: true,
      completedAt: true,
      errorCode: true,
    },
  },
  events: {
    orderBy: { receivedAt: 'desc' },
    take: 20,
    select: {
      id: true,
      provider: true,
      providerEventId: true,
      eventType: true,
      status: true,
      signatureValid: true,
      receivedAt: true,
      processedAt: true,
      rejectionReason: true,
    },
  },
  member: {
    select: {
      id: true,
      user: { select: { displayName: true, phone: true } },
    },
  },
  subscription: { select: { status: true } },
  enrollment: { select: { status: true } },
} as const satisfies Prisma.PaymentSelect;

interface PaymentRow {
  id: string;
  memberId: string;
  purpose: PaymentPurpose;
  method: PaymentMethod | null;
  status: PaymentStatus;
  amountMinor: bigint;
  currencyCode: string;
  currency: { exponent: number };
  provider: string | null;
  providerReference: string | null;
  settledById: string | null;
  subscriptionId: string | null;
  enrollmentId: string | null;
  createdAt: Date;
  paidAt: Date | null;
  failedAt: Date | null;
  refundedAt: Date | null;
}

function toPaymentView(payment: PaymentRow): PaymentView {
  return {
    id: payment.id,
    memberId: payment.memberId,
    purpose: payment.purpose,
    method: payment.method,
    status: payment.status,
    amountMinor: payment.amountMinor.toString(),
    currencyCode: payment.currencyCode,
    currencyExponent: payment.currency.exponent,
    provider: payment.provider,
    reference: payment.providerReference,
    settledById: payment.settledById,
    subscriptionId: payment.subscriptionId,
    enrollmentId: payment.enrollmentId,
    createdAt: payment.createdAt.toISOString(),
    paidAt: payment.paidAt?.toISOString() ?? null,
    failedAt: payment.failedAt?.toISOString() ?? null,
    refundedAt: payment.refundedAt?.toISOString() ?? null,
  };
}

function toAdminPaymentView(
  payment: PaymentRow & {
    attempts: {
      id: string;
      provider: string;
      providerReference: string | null;
      status: PaymentAttemptStatus;
      amountMinor: bigint;
      currencyCode: string;
      startedAt: Date;
      completedAt: Date | null;
      errorCode: string | null;
    }[];
    events: {
      id: string;
      provider: string;
      providerEventId: string;
      eventType: string | null;
      status: PaymentEventStatus;
      signatureValid: boolean;
      receivedAt: Date;
      processedAt: Date | null;
      rejectionReason: string | null;
    }[];
    member: { id: string; user: { displayName: string | null; phone: string } } | null;
    subscription: { status: AdminPaymentView['subscriptionStatus'] } | null;
    enrollment: { status: AdminPaymentView['enrollmentStatus'] } | null;
  },
): AdminPaymentView {
  return {
    ...toPaymentView(payment),
    attempts: payment.attempts.map((attempt) => ({
      id: attempt.id,
      provider: attempt.provider,
      providerReference: attempt.providerReference,
      status: attempt.status,
      amountMinor: attempt.amountMinor.toString(),
      currencyCode: attempt.currencyCode,
      startedAt: attempt.startedAt.toISOString(),
      completedAt: attempt.completedAt?.toISOString() ?? null,
      errorCode: attempt.errorCode,
    })),
    events: payment.events.map((event) => ({
      id: event.id,
      provider: event.provider,
      providerEventId: event.providerEventId,
      eventType: event.eventType,
      status: event.status,
      signatureValid: event.signatureValid,
      receivedAt: event.receivedAt.toISOString(),
      processedAt: event.processedAt?.toISOString() ?? null,
      rejectionReason: event.rejectionReason,
    })),
    member: payment.member
      ? {
          id: payment.member.id,
          displayName: payment.member.user.displayName ?? '',
          phone: payment.member.user.phone,
        }
      : null,
    subscriptionStatus: payment.subscription?.status ?? null,
    enrollmentStatus: payment.enrollment?.status ?? null,
  };
}

/**
 * The admin list's search.
 *
 * Matches a member's display name or phone number. Nothing here reaches into
 * the payment's own fields: searching payments by amount or status is what the
 * status filter will be for, and conflating the two makes `q` unpredictable.
 */
function paymentSearchFilter(q?: string): Prisma.PaymentWhereInput {
  const term = q?.trim();
  if (!term) return {};
  return {
    member: {
      user: {
        OR: [
          { displayName: { contains: term, mode: 'insensitive' } },
          { phone: { contains: term } },
        ],
      },
    },
  };
}
