import { Injectable, Logger } from '@nestjs/common';
import type { PaymentPurpose } from '../../core/prisma/types';
import type { TxContext } from '../../core/prisma/db';

/** What a settled payment tells the rest of the application. */
export interface PaymentSettledEvent {
  paymentId: string;
  purpose: PaymentPurpose;
  memberId: string;
  subscriptionId: string | null;
  enrollmentId: string | null;
  provider: string | null;
  amountMinor: bigint;
  currencyCode: string;
  settledAt: Date;
}

type SettlementListener = (event: PaymentSettledEvent) => Promise<void> | void;

export interface PaymentRefundedEvent {
  paymentId: string;
  subscriptionId: string | null;
  enrollmentId: string | null;
  actor: { userId: string; role: 'ADMIN' | 'MEMBER'; ip?: string; userAgent?: string };
}

type RefundListener = (event: PaymentRefundedEvent, tx: TxContext) => Promise<void>;

/**
 * The seam that breaks the `payments ↔ memberships` cycle.
 *
 * `memberships` needs `payments` to create an obligation when a membership is
 * requested. If `payments` also imported `memberships` to activate one on
 * settlement, the two modules would depend on each other and Nest would need
 * `forwardRef` to resolve it.
 *
 * Instead `payments` owns settlement and announces it; `memberships` (and, from
 * Phase 6, `enrollments`) subscribe. Dependencies stay one-directional.
 *
 * ### The cost, stated plainly
 *
 * The payment commit and the entitlement activation are therefore two separate
 * transactions, and there is a window in which a payment is PAID while its
 * subscription has not yet been activated. That window is not ignored — it is
 * exactly what `PaymentReconciliationService` exists to close, and it repairs
 * the state whether the failure was a process crash, a dropped listener, or a
 * duplicate callback arriving out of order.
 *
 * A transactional outbox would close the window further, at the cost of a table
 * and a relay. At this scale, reconciliation that provably converges is the
 * better trade — and it is needed regardless, because a provider can settle a
 * payment while the process is down.
 *
 * ### Why listeners cannot break the caller
 *
 * `emitSettled` awaits every listener but never throws. By the time it runs, the
 * payment is already committed and the provider has already been told "we have
 * it". A listener failure must not turn that into an error response that makes
 * the provider retry a settlement that already succeeded.
 */
@Injectable()
export class PaymentEvents {
  private readonly logger = new Logger(PaymentEvents.name);
  private readonly listeners: SettlementListener[] = [];
  private readonly refundListeners: RefundListener[] = [];

  onRefunded(listener: RefundListener): void {
    this.refundListeners.push(listener);
  }

  /** Refund and entitlement cancellation share a transaction; any failure rolls both back. */
  async emitRefunded(event: PaymentRefundedEvent, tx: TxContext): Promise<void> {
    for (const listener of this.refundListeners) await listener(event, tx);
  }

  /** Registers a subscriber. Called once, from `onModuleInit`. */
  onSettled(listener: SettlementListener): void {
    this.listeners.push(listener);
  }

  /**
   * Announces a settled payment. Call this AFTER the transaction commits —
   * a listener reading the payment inside the emitting transaction would see
   * uncommitted data, and one reading after a rollback would see nothing.
   */
  async emitSettled(event: PaymentSettledEvent): Promise<void> {
    for (const listener of this.listeners) {
      try {
        await listener(event);
      } catch (error) {
        this.logger.error(
          `Settlement listener failed for payment ${event.paymentId}: ` +
            `${error instanceof Error ? error.message : String(error)}. ` +
            'Reconciliation will retry.',
        );
      }
    }
  }

  /** Test affordance: drop subscribers between suites. */
  clearListeners(): void {
    this.listeners.length = 0;
    this.refundListeners.length = 0;
  }
}
