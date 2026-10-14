import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { and } from '@prisma/orm-postgres/orm-client';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../../core/audit/audit.service';
import { PrismaService } from '../../core/prisma/prisma.service';
import { asTimestamp, asVarchar } from '../../core/prisma/types';
import { PaymentEvents } from './payment-events';
import {
  PAYMENT_PROVIDER,
  compareProviderFigures,
  type PaymentProvider,
} from './payment-provider';
import { PaymentsService } from './payments.service';
import type { ReconciliationReport } from './views';

/**
 * How long a pending payment is left alone before the provider is polled.
 *
 * A member who is mid-redirect has an open transaction at the provider; asking
 * about it immediately would get "not paid yet" and add nothing. Five minutes
 * is comfortably past a normal checkout and well inside the window where someone
 * would notice the money left their account.
 */
const POLL_AFTER_MS = 5 * 60 * 1000;

/** An attempt nobody ever finished. Long enough to survive a slow member. */
const ABANDON_AFTER_MS = 60 * 60 * 1000;

/** Bound on provider calls per run, so one sweep cannot become a stampede. */
const MAX_PER_RUN = 25;

/**
 * Makes the database converge on the truth, from both directions.
 *
 * ### Provider says PAID, database says PENDING
 *
 * The dangerous direction. The member's money moved and our record did not,
 * because the callback was never delivered, or arrived while the process was
 * restarting, or was rejected by a bug. Nothing in the request path can discover
 * this — only asking the provider can. That is `pollProviderForPending`.
 *
 * ### Database says PAID, entitlement is not active
 *
 * The other direction, and the cost of settling and activating in two
 * transactions (see `PaymentEvents`). A crash between them, or a listener that
 * threw, leaves a member who has paid and cannot enter. `replayUnactivated`
 * re-announces the settlement; `MembershipsService.activate` is idempotent, so
 * re-announcing an already-activated membership is a no-op.
 *
 * Both directions matter, and neither can be fixed by trusting one side. Every
 * settlement this sweep performs goes through the SAME guarded transition and
 * the SAME amount/currency comparison as the webhook path — a repair must not be
 * able to settle something the live path would have refused.
 */
@Injectable()
export class PaymentReconciliationService {
  private readonly logger = new Logger(PaymentReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly events: PaymentEvents,
    private readonly audit: AuditService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  async reconcile(now: Date = new Date()): Promise<ReconciliationReport> {
    const abandonedAttempts = await this.abandonStaleAttempts(now);
    const polled = await this.pollProviderForPending(now);
    const repairedEntitlements = await this.replayUnactivated();

    return {
      settledFromProvider: polled.settled,
      repairedEntitlements,
      abandonedAttempts,
      unchanged: polled.unchanged,
    };
  }

  /* ------------------------------------------------------------------ */

  /**
   * Asks the provider about payments we still show as pending.
   *
   * This is the "provider says PAID, DB says PENDING" detector. It never trusts
   * the provider's word alone either — the figures it returns are compared with
   * the stored obligation exactly as a webhook's would be.
   */
  private async pollProviderForPending(
    now: Date,
  ): Promise<{ settled: number; unchanged: number }> {
    const candidates = await this.prisma.orm.public.Payments
      .where((payment) =>
        and(
          payment.status.eq('PENDING'),
          payment.provider.isNotNull(),
          payment.createdAt.lt(asTimestamp<TimestamptzString<6>>(new Date(now.getTime() - POLL_AFTER_MS))),
          payment.paymentAttempts.some((attempt) => attempt.providerReference.isNotNull()),
        ),
      )
      .orderBy((payment) => payment.createdAt.asc())
      .limit(MAX_PER_RUN)
      .select(
        'id',
        'memberId',
        'purpose',
        'amountMinor',
        'currencyCode',
        'subscriptionId',
        'enrollmentId',
        'provider',
      )
      .include('paymentAttempts', (attempts) =>
        attempts
          .where((attempt) => attempt.providerReference.isNotNull())
          .orderBy((attempt) => attempt.startedAt.desc())
          .limit(1)
          .select('providerReference'),
      )
      .all();

    let settled = 0;
    let unchanged = 0;

    for (const payment of candidates) {
      const providerReference = payment.paymentAttempts[0]?.providerReference;
      if (!providerReference || !payment.provider) {
        unchanged++;
        continue;
      }

      try {
        const verified = await this.provider.verify({
          providerReference,
          expectedAmountMinor: payment.amountMinor,
          expectedCurrencyCode: payment.currencyCode,
        });

        if (verified.status !== 'PAID') {
          unchanged++;
          continue;
        }

        const mismatch = compareProviderFigures(
          verified.amountMinor,
          verified.currencyCode,
          payment.amountMinor,
          payment.currencyCode,
        );
        if (mismatch) {
          // The provider believes it collected a different figure than the one
          // we owe. Money has moved in a way this system cannot explain, so it
          // is escalated rather than settled.
          this.logger.error(
            `Reconciliation found payment ${payment.id} paid at the provider but with ` +
              `mismatched figures (${mismatch}). Refusing to settle; manual review required.`,
          );
          unchanged++;
          continue;
        }

        const result = await this.prisma.runInTransaction(async (tx) => {
          const settled = await this.payments.settleFromProvider(tx, {
            paymentId: payment.id,
            provider: payment.provider as string,
            providerReference,
          });

          /**
           * Audited here as well as on the webhook path.
           *
           * Money moved, and the audit log has to say so whoever noticed. An
           * entry written only by the callback handler would leave every
           * reconciliation-driven settlement invisible — which is precisely the
           * class of settlement an operator is most likely to have to explain.
           */
          if (settled.changed) {
            await this.audit.record(
              {
                action: 'PAYMENT_ONLINE_SETTLED',
                entity: 'PAYMENT',
                entityId: payment.id,
                metadata: {
                  provider: payment.provider,
                  providerReference,
                  reconciled: true,
                  amountMinor: payment.amountMinor.toString(),
                  currency: payment.currencyCode,
                },
              },
              tx,
            );
          }

          return settled;
        });

        if (!result.changed) {
          unchanged++;
          continue;
        }

        settled++;
        this.logger.warn(
          `Reconciliation settled payment ${payment.id}: the provider had already ` +
            `collected it while our record said PENDING.`,
        );

        await this.events.emitSettled({
          paymentId: payment.id,
          purpose: payment.purpose,
          memberId: payment.memberId,
          subscriptionId: payment.subscriptionId,
          enrollmentId: payment.enrollmentId,
          provider: payment.provider,
          amountMinor: payment.amountMinor,
          currencyCode: payment.currencyCode,
          settledAt: new Date(),
        });
      } catch (error) {
        // One unreachable transaction must not abort the sweep.
        this.logger.error(
          `Reconciliation could not check payment ${payment.id}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        unchanged++;
      }
    }

    return { settled, unchanged };
  }

  /**
   * Re-announces settlements whose effect never landed.
   *
   * Two different things can be left half-done by a crash between the payment
   * commit and its announcement, and they need different probes.
   *
   * **A membership that never activated.** The subscription is still pending
   * although its payment is PAID: the member is out of the gym she paid for.
   * Repaired aggressively rather than merely reported, because that is the worst
   * state in this system.
   *
   * **A class place she was never told about.** A place is not granted by the
   * settlement — she has held it since she reserved it — so there is no
   * enrollment state to repair. What the announcement carries for a class is the
   * `PAYMENT_CONFIRMED` notice, and the observable failure is its absence. The
   * probe is therefore the notification itself, keyed on the payment, which is
   * exactly what the listener writes and what its UNIQUE index dedupes.
   *
   * Both kinds are swept. Covering only memberships would leave a member charged
   * for a class she was never told she could attend, which is the same failure
   * wearing a different hat.
   */
  private async replayUnactivated(): Promise<number> {
    const stuckSubscriptions = await this.prisma.orm.public.Payments
      .where((payment) =>
        and(
          payment.status.eq('PAID'),
          payment.purpose.eq('MEMBERSHIP'),
          payment.subscription.some((subscription) =>
            subscription.status.in(['PENDING_PAYMENT', 'PENDING_APPROVAL']),
          ),
        ),
      )
      .orderBy((payment) => payment.paidAt.asc())
      .limit(MAX_PER_RUN)
      .select(
        'id',
        'memberId',
        'purpose',
        'amountMinor',
        'currencyCode',
        'provider',
        'subscriptionId',
        'enrollmentId',
      )
      .all();

    /**
     * Raw SQL because the probe spans two tables on a key Prisma cannot express:
     * a payment and the notification whose `dedupeKey` is that payment's id.
     *
     * A cancelled place is excluded deliberately. The listener says nothing about
     * one, so including it would re-announce for ever and never repair.
     */
    const stuckPlacesPlan = this.prisma.raw.sql`
      SELECT
        p.id,
        p.member_id       AS "memberId",
        p.purpose::text   AS "purpose",
        p.amount_minor    AS "amountMinor",
        p.currency_code   AS "currencyCode",
        p.provider,
        p.subscription_id AS "subscriptionId",
        p.enrollment_id   AS "enrollmentId"
      FROM payments p
      JOIN class_enrollments e ON e.id = p.enrollment_id
      WHERE p.status = 'PAID'
        AND p.purpose = 'CLASS'
        AND e.status <> 'CANCELLED'
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
          WHERE n.member_id = p.member_id
            AND n.type = 'PAYMENT_CONFIRMED'
            AND n.dedupe_key = p.id::text
        )
      ORDER BY p.paid_at ASC
      LIMIT ${MAX_PER_RUN}
    `
      .returnsRow({
        id: 'pg/uuid@1',
        memberId: 'pg/uuid@1',
        purpose: 'pg/text@1',
        amountMinor: 'pg/int8@1',
        currencyCode: 'pg/text@1',
        provider: { codecId: 'pg/text@1', nullable: true },
        subscriptionId: { codecId: 'pg/uuid@1', nullable: true },
        enrollmentId: { codecId: 'pg/uuid@1', nullable: true },
      })
      .build();

    const stuckPlaces = (await this.prisma.runtime().query(stuckPlacesPlan)) as {
      id: string;
      memberId: string;
      purpose: 'CLASS';
      amountMinor: bigint;
      currencyCode: string;
      provider: string | null;
      subscriptionId: string | null;
      enrollmentId: string | null;
    }[];

    let repaired = 0;

    for (const payment of [...stuckSubscriptions, ...stuckPlaces]) {
      const targetId = payment.subscriptionId ?? payment.enrollmentId;
      if (!targetId) continue;

      await this.events.emitSettled({
        paymentId: payment.id,
        purpose: payment.purpose,
        memberId: payment.memberId,
        subscriptionId: payment.subscriptionId,
        enrollmentId: payment.enrollmentId,
        provider: payment.provider,
        amountMinor: payment.amountMinor,
        currencyCode: payment.currencyCode,
        settledAt: new Date(),
      });

      // Confirmed rather than assumed: the listener swallows its own errors, so
      // re-announcing is not evidence that anything changed.
      const settled = payment.subscriptionId
        ? (await this.prisma.orm.public.Subscriptions
            .where({ id: payment.subscriptionId })
            .select('status')
            .first())?.status === 'ACTIVE'
        : await this.notificationDelivered(payment.memberId, payment.id);

      if (settled) {
        repaired++;
        this.logger.warn(
          payment.subscriptionId
            ? `Reconciliation activated subscription ${targetId}, which had been paid ` +
                `(payment ${payment.id}) but never activated.`
            : `Reconciliation re-announced payment ${payment.id}: class place ${targetId} ` +
                `was paid for but the member was never notified.`,
        );
      } else {
        this.logger.error(
          `Payment ${payment.id} is PAID but ${targetId} still did not activate. ` +
            'Manual review required.',
        );
      }
    }

    return repaired;
  }

  /**
   * Whether the `PAYMENT_CONFIRMED` notice a class settlement should have left
   * behind is actually there.
   *
   * Read after re-announcing rather than trusted from the announcement, because
   * the listener swallows its own errors by design.
   */
  private async notificationDelivered(memberId: string, paymentId: string): Promise<boolean> {
    const notice = await this.prisma.orm.public.Notifications
      .where((notification) =>
        and(
          notification.memberId.eq(memberId),
          notification._type.eq('PAYMENT_CONFIRMED'),
          notification.dedupeKey.eq(asVarchar<128>(paymentId)),
        ),
      )
      .select('id')
      .first();
    return notice !== null;
  }

  /** Closes attempts nobody ever completed. */
  private async abandonStaleAttempts(now: Date): Promise<number> {
    const count = await this.prisma.orm.public.PaymentAttempts
      .where((attempt) =>
        and(
          attempt.status.eq('STARTED'),
          attempt.startedAt.lt(asTimestamp<TimestamptzString<6>>(new Date(now.getTime() - ABANDON_AFTER_MS))),
        ),
      )
      .updateAndCount({ status: 'ABANDONED', completedAt: asTimestamp<TimestamptzString<6>>(now) });
    return count;
  }
}
