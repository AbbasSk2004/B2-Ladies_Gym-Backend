import { Injectable } from '@nestjs/common';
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

type SettlementListener = (event: PaymentSettledEvent, tx?: TxContext) => Promise<void> | void;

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
 * Payments owns settlement; memberships and enrollments apply its effects in
 * the same database transaction. A failed listener rolls settlement back, so a
 * provider retry can safely repeat the operation without leaving paid access
 * or the payment notification behind.
 */
@Injectable()
export class PaymentEvents {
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
   * Apply settlement effects before committing payment changes. Explicit repair
   * of historical paid records may omit the transaction; listeners then open
   * their own transaction. Failures propagate to the caller for a safe retry.
   */
  async emitSettled(event: PaymentSettledEvent, tx?: TxContext): Promise<void> {
    for (const listener of this.listeners) await listener(event, tx);
  }

  /** Test affordance: drop subscribers between suites. */
  clearListeners(): void {
    this.listeners.length = 0;
    this.refundListeners.length = 0;
  }
}
