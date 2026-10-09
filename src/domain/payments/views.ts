import type {
  EnrollmentStatus,
  MembershipStatus,
  PaymentAttemptStatus,
  PaymentEventStatus,
  PaymentMethod,
  PaymentPurpose,
  PaymentStatus,
} from '@prisma/client';

/**
 * A payment as the API reports it.
 *
 * `amountMinor` is a string. A LBP amount at exponent 0 is a large integer, and
 * JavaScript numbers lose precision well before the values this system can
 * legitimately hold — the same reason the column is BIGINT and the reason
 * amounts are never parsed as floats anywhere in this codebase.
 */
export interface PaymentView {
  id: string;
  memberId: string;
  purpose: PaymentPurpose;
  method: PaymentMethod | null;
  status: PaymentStatus;
  amountMinor: string;
  currencyCode: string;
  provider: string | null;
  subscriptionId: string | null;
  enrollmentId: string | null;
  createdAt: string;
  paidAt: string | null;
  failedAt: string | null;
  refundedAt: string | null;
}

/** What a member's "pay now" returns: where to send her, and how to identify it. */
export interface InitiatePaymentResponse {
  paymentId: string;
  attemptId: string;
  providerReference: string;
  redirectUrl: string | null;
  /** True when an attempt already in flight was handed back instead of a new one. */
  reused: boolean;
}

export interface PaymentAttemptView {
  id: string;
  provider: string;
  providerReference: string | null;
  status: PaymentAttemptStatus;
  amountMinor: string;
  currencyCode: string;
  startedAt: string;
  completedAt: string | null;
  errorCode: string | null;
}

export interface PaymentEventView {
  id: string;
  provider: string;
  providerEventId: string;
  eventType: string | null;
  status: PaymentEventStatus;
  signatureValid: boolean;
  receivedAt: string;
  processedAt: string | null;
  rejectionReason: string | null;
}

/** The admin view adds the provider trail and the entitlement it settled. */
export interface AdminPaymentView extends PaymentView {
  attempts: PaymentAttemptView[];
  events: PaymentEventView[];
  member: {
    id: string;
    displayName: string;
    phone: string;
  } | null;
  subscriptionStatus: MembershipStatus | null;
  enrollmentStatus: EnrollmentStatus | null;
}

export interface ReconciliationReport {
  /** Provider says PAID, our database did not: settled on this run. */
  settledFromProvider: number;
  /** PAID with an entitlement that had not been activated: repaired. */
  repairedEntitlements: number;
  /** Attempts left open past the abandonment window: closed. */
  abandonedAttempts: number;
  /** Payments examined but already consistent. */
  unchanged: number;
}
