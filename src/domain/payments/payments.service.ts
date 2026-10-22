import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { and, or } from '@prisma/orm-postgres/orm-client';
import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { resolvePage, type Page } from '../../core/http/pagination';
import type { TxContext } from '../../core/prisma/db';
import { PrismaService } from '../../core/prisma/prisma.service';
import type {
  InputJsonValue,
  PaymentAttemptStatus,
  PaymentEventStatus,
  PaymentMethod,
  PaymentPurpose,
  PaymentStatus,
} from '../../core/prisma/types';
import { asTimestamp, asVarchar } from '../../core/prisma/types';
import { toIso } from '../../core/util/dates';
import { normalizeSearch } from '../../core/util/normalize';
import { escapeLikePattern } from '../../core/util/sql';
import type { PaymentProvider } from './payment-provider';
import { PaymentEvents, type PaymentRefundedEvent } from './payment-events';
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

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly paymentEvents: PaymentEvents,
  ) {}

  /** Record money already returned by the desk, for cash or Whish. No gateway call. */
  async refund(
    paymentId: string,
    reason: string | undefined,
    actor: PaymentRefundedEvent['actor'],
  ): Promise<void> {
    await this.prisma.runInTransaction(async (tx) => {
      const now = asTimestamp<TimestamptzString<6>>(new Date());
      const count = await tx.orm.public.Payments
        .where((payment) => and(payment.id.eq(paymentId), payment.status.eq('PAID')))
        .updateAndCount({ status: 'REFUNDED', refundedAt: now, refundReason: reason ?? null, updatedAt: now });
      if (count === 0) {
        const existing = await tx.orm.public.Payments.select('status').first({ id: paymentId });
        if (!existing) throw errors.notFound('payment');
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: existing.status === 'REFUNDED'
            ? 'That payment has already been refunded'
            : 'Only a paid payment can be refunded',
        });
      }

      const payment = await tx.orm.public.Payments
        .select('amountMinor', 'currencyCode', 'subscriptionId', 'enrollmentId')
        .first({ id: paymentId });
      if (!payment) throw errors.notFound('payment');
      await tx.orm.public.Payments.where({ id: paymentId }).update({ refundAmountMinor: payment.amountMinor });

      await this.paymentEvents.emitRefunded({ paymentId, ...payment, actor }, tx);
      await this.audit.record({
        action: 'PAYMENT_REFUNDED',
        entity: 'PAYMENT',
        entityId: paymentId,
        actorId: actor.userId,
        actorRole: actor.role,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
        metadata: {
          amountMinor: payment.amountMinor.toString(),
          currencyCode: payment.currencyCode,
          reason: reason ?? null,
          subscriptionId: payment.subscriptionId,
          enrollmentId: payment.enrollmentId,
        },
      }, tx);
    });
  }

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
    tx: TxContext,
    input: ObligationInput,
  ): Promise<{ id: string }> {
    const status = input.method === 'CASH' ? 'PENDING_CASH' : 'REQUIRED';

    const payment = await tx.orm.public.Payments.select('id').create({
      memberId: input.memberId,
      purpose: input.purpose,
      method: input.method ?? null,
      status,
      amountMinor: input.amountMinor,
      currencyCode: asVarchar<3>(input.currencyCode),
      subscriptionId: input.subscriptionId ?? null,
      enrollmentId: input.enrollmentId ?? null,
      idempotencyKey: input.idempotencyKey ? asVarchar<64>(input.idempotencyKey) : null,
      updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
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
    return this.prisma.orm.public.Payments
      .where((payment) => payment.idempotencyKey.eq(asVarchar<64>(idempotencyKey)))
      .select('id', 'subscriptionId', 'enrollmentId')
      .first();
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
    tx: TxContext,
    paymentId: string,
    actorId: string,
  ): Promise<SettledPayment> {
    const now = new Date();
    const count = await tx.orm.public.Payments
      .where((payment) =>
        and(
          payment.id.eq(paymentId),
          payment.status.eq('PENDING_CASH'),
          payment.method.eq('CASH'),
        ),
      )
      .updateAndCount({
        status: 'PAID',
        paidAt: asTimestamp<TimestamptzString<6>>(now),
        settledById: actorId,
        updatedAt: asTimestamp<TimestamptzString<6>>(now),
      });

    if (count === 0) {
      // Either it was already settled by someone else, or it was never a cash
      // obligation. Both are conflicts, not a bad request.
      const existing = await tx.orm.public.Payments
        .where({ id: paymentId })
        .select('status', 'method', 'subscriptionId', 'enrollmentId')
        .first();
      if (!existing) throw errors.notFound('payment');
      if (existing.status === 'PAID') throw new AppError(ErrorCode.PAYMENT_ALREADY_SETTLED);
      throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
        context: { status: existing.status, method: existing.method },
      });
    }

    const settled = await tx.orm.public.Payments
      .where({ id: paymentId })
      .select(
        'id',
        'memberId',
        'purpose',
        'subscriptionId',
        'enrollmentId',
        'amountMinor',
        'currencyCode',
        'status',
        'provider',
      )
      .first();
    if (!settled) throw errors.notFound('payment');
    return settled;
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
    const payment = await this.prisma.orm.public.Payments
      .where({ id: input.paymentId })
      .select('id', 'memberId', 'method', 'status', 'amountMinor', 'currencyCode', 'idempotencyKey')
      .first();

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
    const attempt = await this.prisma.orm.public.PaymentAttempts.select('id').create({
      paymentId: payment.id,
      provider: asVarchar<32>(input.provider.name),
      status: 'STARTED',
      // Snapshot of the obligation, so a later change to the payment cannot
      // rewrite what was actually attempted.
      amountMinor: payment.amountMinor,
      currencyCode: asVarchar<3>(payment.currencyCode),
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
      await this.prisma.orm.public.PaymentAttempts.where({ id: attempt.id }).update({
        status: 'FAILED',
        completedAt: asTimestamp<TimestamptzString<6>>(new Date()),
        errorCode: asVarchar<64>(error instanceof AppError ? error.code : 'PROVIDER_ERROR'),
        errorCategory: asVarchar<64>('PROVIDER_REQUEST'),
      });
      this.logger.warn(
        `Provider ${input.provider.name} failed to open an attempt for payment ${payment.id}`,
      );
      throw error;
    }

    // 3. Store what came back. Two short statements, no network call inside.
    await this.prisma.runInTransaction(async (tx) => {
      await tx.orm.public.PaymentAttempts.where({ id: attempt.id }).update({
        providerReference: asVarchar<128>(result.providerReference),
        externalId: result.externalId === null ? null : asVarchar<128>(result.externalId),
        metadata: {
          redirectUrl: result.redirectUrl,
          rawStatus: result.rawStatus,
        } as InputJsonValue,
      });

      // `providerReference` is deliberately NOT set here. It is written when the
      // payment actually settles, so it always names the reference that settled
      // it rather than the most recent one that was merely tried.
      await tx.orm.public.Payments
        .where((row) => and(row.id.eq(payment.id), row.status.in([...PAYABLE_STATUSES])))
        .updateAll({
          status: 'PENDING',
          provider: asVarchar<32>(input.provider.name),
          updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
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
    const open = await this.prisma.orm.public.PaymentAttempts
      .where((attempt) =>
        and(
          attempt.paymentId.eq(paymentId),
          attempt.status.eq('STARTED'),
          attempt.providerReference.isNotNull(),
          attempt.startedAt.gt(asTimestamp<TimestamptzString<6>>(new Date(Date.now() - OPEN_ATTEMPT_TTL_MS))),
        ),
      )
      .orderBy((attempt) => attempt.startedAt.desc())
      .select('id', 'providerReference', 'metadata')
      .first();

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
    const attempt = await this.prisma.orm.public.PaymentAttempts
      .where((row) =>
        and(
          row.provider.eq(asVarchar<32>(provider)),
          row.providerReference.eq(asVarchar<128>(providerReference)),
        ),
      )
      .select('paymentId')
      .first();
    if (attempt) return attempt.paymentId;

    const payment = await this.prisma.orm.public.Payments
      .where((row) =>
        and(
          row.provider.eq(asVarchar<32>(provider)),
          row.providerReference.eq(asVarchar<128>(providerReference)),
        ),
      )
      .select('id')
      .first();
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
    tx: TxContext,
    input: { paymentId: string; provider: string; providerReference: string },
  ): Promise<{ changed: boolean; payment: SettledPayment }> {
    const now = new Date();

    const count = await tx.orm.public.Payments
      .where((row) =>
        and(row.id.eq(input.paymentId), row.status.in(['REQUIRED', 'PENDING'])),
      )
      .updateAndCount({
        status: 'PAID',
        paidAt: asTimestamp<TimestamptzString<6>>(now),
        provider: asVarchar<32>(input.provider),
        providerReference: asVarchar<128>(input.providerReference),
        updatedAt: asTimestamp<TimestamptzString<6>>(now),
      });

    const payment = await tx.orm.public.Payments
      .where({ id: input.paymentId })
      .select(
        'id',
        'memberId',
        'purpose',
        'subscriptionId',
        'enrollmentId',
        'amountMinor',
        'currencyCode',
        'status',
        'provider',
      )
      .first();
    if (!payment) throw errors.notFound('payment');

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
    tx: TxContext,
    input: { paymentId: string; provider: string; providerReference: string | null },
  ): Promise<boolean> {
    const now = new Date();
    const count = await tx.orm.public.Payments
      .where((row) =>
        and(row.id.eq(input.paymentId), row.status.in(['REQUIRED', 'PENDING'])),
      )
      .updateAndCount({ status: 'FAILED', failedAt: asTimestamp<TimestamptzString<6>>(now), updatedAt: asTimestamp<TimestamptzString<6>>(now) });

    await this.closeAttempts(tx, input.paymentId, 'FAILED');
    return count > 0;
  }

  private async closeAttempts(
    tx: TxContext,
    paymentId: string,
    status: 'SUCCEEDED' | 'FAILED' | 'ABANDONED',
  ): Promise<void> {
    await tx.orm.public.PaymentAttempts
      .where((attempt) => and(attempt.paymentId.eq(paymentId), attempt.status.eq('STARTED')))
      .updateAll({ status, completedAt: asTimestamp<TimestamptzString<6>>(new Date()) });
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
    payload?: InputJsonValue;
  }): Promise<{ id: string; duplicate: boolean }> {
    const count = await this.prisma.orm.public.PaymentEvents.createAndCount(
      [
        {
          provider: asVarchar<32>(input.provider),
          providerEventId: asVarchar<128>(input.providerEventId),
          eventType: input.eventType === null ? null : asVarchar<64>(input.eventType),
          signatureValid: input.signatureValid,
          paymentId: input.paymentId,
          status: input.status,
          rejectionReason:
            input.rejectionReason === null || input.rejectionReason === undefined
              ? null
              : asVarchar<128>(input.rejectionReason),
          payload: input.payload ?? null,
        },
      ],
      // Compiles to ON CONFLICT DO NOTHING, so the UNIQUE(provider,
      // providerEventId) index decides uniqueness in one statement.
      { onConflict: 'skip' },
    );

    const row = await this.prisma.orm.public.PaymentEvents
      .where({
        provider: asVarchar<32>(input.provider),
        providerEventId: asVarchar<128>(input.providerEventId),
      })
      .select('id')
      .first();
    if (!row) throw errors.notFound('payment event');

    return { id: row.id, duplicate: count === 0 };
  }

  /** Closes out an event once its business effect has been applied. */
  async markEventProcessed(
    tx: TxContext,
    eventId: string,
    status: PaymentEventStatus,
    rejectionReason?: string | null,
  ): Promise<void> {
    await tx.orm.public.PaymentEvents.where({ id: eventId }).update({
      status,
      processedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      ...(rejectionReason !== undefined
        ? {
            rejectionReason:
              rejectionReason === null ? null : asVarchar<128>(rejectionReason),
          }
        : {}),
    });
  }

  /* ------------------------------------------------------------------ */
  /* Reading                                                             */
  /* ------------------------------------------------------------------ */

  async listForMember(memberId: string): Promise<PaymentView[]> {
    const payments = await this.prisma.orm.public.Payments
      .where({ memberId })
      .select(...PAYMENT_FIELDS)
      .include('currencies', (currency) => currency.select('exponent'))
      .orderBy((payment) => payment.createdAt.desc())
      .limit(100)
      .all();
    return payments.map(toPaymentView);
  }

  async listForAdmin(query: {
    page: number;
    pageSize: number;
    skip: number;
    q?: string;
  }): Promise<Page<AdminPaymentView>> {
    const { page, pageSize, skip } = resolvePage(query);
    /**
     * The admin list's search — a member's display name or phone number.
     *
     * Nothing here reaches into the payment's own fields: searching payments by
     * amount or status is what the status filter will be for, and conflating the
     * two makes `q` unpredictable.
     *
     * The term is escaped before interpolation into the LIKE pattern: a literal
     * `%`, `_`, or `\` in the search must match that character, not act as a
     * wildcard.
     */
    const term = normalizeSearch(query.q);
    const escapedTerm = term ? escapeLikePattern(term) : undefined;
    const filtered = escapedTerm
      ? this.prisma.orm.public.Payments.where((payment) =>
          payment.member.some((member) =>
            member.user.some((user) =>
              or(user.displayName.ilike(`%${escapedTerm}%`), user.phone.like(`%${escapedTerm}%`)),
            ),
          ),
        )
      : this.prisma.orm.public.Payments;

    const [counted, rows] = await Promise.all([
      filtered.aggregate((aggregate) => ({ total: aggregate.count() })),
      filtered
        .select(...PAYMENT_FIELDS)
        .include('currencies', (currency) => currency.select('exponent'))
        .include('paymentAttempts', (attempts) =>
          attempts
            .select(
              'id',
              'provider',
              'providerReference',
              'status',
              'amountMinor',
              'currencyCode',
              'startedAt',
              'completedAt',
              'errorCode',
            )
            .orderBy((attempt) => attempt.startedAt.desc())
            .limit(20),
        )
        .include('paymentEvents', (events) =>
          events
            .select(
              'id',
              'provider',
              'providerEventId',
              'eventType',
              'status',
              'signatureValid',
              'receivedAt',
              'processedAt',
              'rejectionReason',
            )
            .orderBy((event) => event.receivedAt.desc())
            .limit(20),
        )
        .include('member', (member) =>
          member.select('id').include('user', (user) => user.select('displayName', 'phone')),
        )
        .include('subscription', (subscription) => subscription.select('status'))
        .include('enrollment', (enrollment) => enrollment.select('status'))
        .orderBy([(payment) => payment.createdAt.desc(), (payment) => payment.id.desc()])
        .offset(skip)
        .limit(pageSize)
        .all(),
    ]);

    return {
      items: rows.map(toAdminPaymentView),
      page,
      pageSize,
      total: counted.total,
      hasMore: skip + rows.length < counted.total,
    };
  }

  async getForAdmin(id: string): Promise<AdminPaymentView> {
    const payment = await this.prisma.orm.public.Payments
      .where({ id })
      .select(...PAYMENT_FIELDS)
      .include('currencies', (currency) => currency.select('exponent'))
      .include('paymentAttempts', (attempts) =>
        attempts
          .select(
            'id',
            'provider',
            'providerReference',
            'status',
            'amountMinor',
            'currencyCode',
            'startedAt',
            'completedAt',
            'errorCode',
          )
          .orderBy((attempt) => attempt.startedAt.desc())
          .limit(20),
      )
      .include('paymentEvents', (events) =>
        events
          .select(
            'id',
            'provider',
            'providerEventId',
            'eventType',
            'status',
            'signatureValid',
            'receivedAt',
            'processedAt',
            'rejectionReason',
          )
          .orderBy((event) => event.receivedAt.desc())
          .limit(20),
      )
      .include('member', (member) =>
        member.select('id').include('user', (user) => user.select('displayName', 'phone')),
      )
      .include('subscription', (subscription) => subscription.select('status'))
      .include('enrollment', (enrollment) => enrollment.select('status'))
      .first();
    if (!payment) throw errors.notFound('payment');
    return toAdminPaymentView(payment);
  }
}

/**
 * The base projection every payment read shares: the scalar fields the views
 * report, plus the currency row that carries the exponent.
 */
const PAYMENT_FIELDS = [
  'id',
  'memberId',
  'purpose',
  'method',
  'status',
  'amountMinor',
  'currencyCode',
  'provider',
  'providerReference',
  'settledById',
  'subscriptionId',
  'enrollmentId',
  'createdAt',
  'paidAt',
  'failedAt',
  'refundedAt',
] as const;


/* -------------------------------------------------------------------------- */
/* Read projections                                                            */
/* -------------------------------------------------------------------------- */

interface PaymentRow {
  id: string;
  memberId: string;
  purpose: PaymentPurpose;
  method: PaymentMethod | null;
  status: PaymentStatus;
  amountMinor: bigint;
  currencyCode: string;
  /** The FK to `currencies` is not null, so the row is always present. */
  currencies: { exponent: number } | null;
  provider: string | null;
  providerReference: string | null;
  settledById: string | null;
  subscriptionId: string | null;
  enrollmentId: string | null;
  createdAt: string;
  paidAt: string | null;
  failedAt: string | null;
  refundedAt: string | null;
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
    currencyExponent: payment.currencies!.exponent,
    provider: payment.provider,
    reference: payment.providerReference,
    settledById: payment.settledById,
    subscriptionId: payment.subscriptionId,
    enrollmentId: payment.enrollmentId,
    createdAt: toIso(payment.createdAt),
    paidAt: toIso(payment.paidAt),
    failedAt: toIso(payment.failedAt),
    refundedAt: toIso(payment.refundedAt),
  };
}

function toAdminPaymentView(
  payment: PaymentRow & {
    paymentAttempts: {
      id: string;
      provider: string;
      providerReference: string | null;
      status: PaymentAttemptStatus;
      amountMinor: bigint;
      currencyCode: string;
      startedAt: string;
      completedAt: string | null;
      errorCode: string | null;
    }[];
    paymentEvents: {
      id: string;
      provider: string;
      providerEventId: string;
      eventType: string | null;
      status: PaymentEventStatus;
      signatureValid: boolean;
      receivedAt: string;
      processedAt: string | null;
      rejectionReason: string | null;
    }[];
    member: {
      id: string;
      /** `members.user_id` is not null, so the user row is always present. */
      user: { displayName: string | null; phone: string } | null;
    } | null;
    subscription: { status: AdminPaymentView['subscriptionStatus'] } | null;
    enrollment: { status: AdminPaymentView['enrollmentStatus'] } | null;
  },
): AdminPaymentView {
  return {
    ...toPaymentView(payment),
    attempts: payment.paymentAttempts.map((attempt) => ({
      id: attempt.id,
      provider: attempt.provider,
      providerReference: attempt.providerReference,
      status: attempt.status,
      amountMinor: attempt.amountMinor.toString(),
      currencyCode: attempt.currencyCode,
      startedAt: toIso(attempt.startedAt),
      completedAt: toIso(attempt.completedAt),
      errorCode: attempt.errorCode,
    })),
    events: payment.paymentEvents.map((event) => ({
      id: event.id,
      provider: event.provider,
      providerEventId: event.providerEventId,
      eventType: event.eventType,
      status: event.status,
      signatureValid: event.signatureValid,
      receivedAt: toIso(event.receivedAt),
      processedAt: toIso(event.processedAt),
      rejectionReason: event.rejectionReason,
    })),
    member: payment.member
      ? {
          id: payment.member.id,
          displayName: payment.member.user!.displayName ?? '',
          phone: payment.member.user!.phone,
        }
      : null,
    subscriptionStatus: payment.subscription?.status ?? null,
    enrollmentStatus: payment.enrollment?.status ?? null,
  };
}
