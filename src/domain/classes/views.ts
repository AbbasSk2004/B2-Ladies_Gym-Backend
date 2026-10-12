import type {
  ClassSessionStatus,
  EnrollmentSource,
  EnrollmentStatus,
  PaymentStatus,
} from '../../generated/prisma/client';

/** The coach's suggested decision. A suggestion — never performed automatically. */
export type ClassRecommendation = 'CONFIRM' | 'CANCEL' | 'SPLIT' | 'NONE';

export interface ClassSessionView {
  id: string;
  title: unknown;
  description: unknown;
  coachLabel: unknown;
  location: unknown;

  startsAt: string;
  /** Derived from startsAt + durationMinutes. Never stored. */
  endsAt: string;
  durationMinutes: number;
  enrollmentDeadline: string;

  minParticipants: number;
  maxParticipants: number;
  status: ClassSessionStatus;

  priceMinor: string;
  currencyCode: string;
  /** 2 for USD, 0 for LBP. What the screen divides by to print the amount. */
  currencyExponent: number;
  notes: string | null;

  createdAt: string;
  cancelledAt: string | null;
  completedAt: string | null;

  /** Counted from live enrollments, never from a stored or client figure. */
  enrolledCount: number;
  /** Places still owing money. Drives the admin list's badge. */
  outstandingCount: number;
  recommendation: ClassRecommendation;
  /** Capacity minus accepted places — what the coach sees as free. */
  remainingSeats: number;
  /** At or past the minimum, so the session may be confirmed. The server enforces it. */
  canConfirm: boolean;
  /** Derived: could a place still be taken right now, ignoring who is asking. */
  isOpenForEnrollment: boolean;
}

export interface EnrollmentView {
  id: string;
  sessionId: string;
  memberId: string;

  /** Whether she holds a place. Says nothing about the class or about money. */
  status: EnrollmentStatus;
  /** Who pays the fee, never whether she has a place. */
  coveredByPlan: boolean;
  source: EnrollmentSource;

  requestedAt: string;
  approvedAt: string | null;
  /** When this place joined a confirmed class. Null while the class is open. */
  confirmedAt: string | null;
  cancelledAt: string | null;

  paymentId: string | null;
  /**
   * Derived from the enrollment and its payment, never stored on the enrollment.
   *
   * `ACCEPTED + PENDING_CASH` is the expected combination for a place reserved
   * against cash at the door, and it only reads correctly because the two states
   * are kept apart (spec §32).
   */
  paymentStatus: PaymentStatus;
  amountMinor: string | null;
  currencyCode: string | null;
}

export interface AdminEnrollmentView extends EnrollmentView {
  member: {
    id: string;
    displayName: string;
    phone: string;
  } | null;
}

export interface MyEnrollmentView extends EnrollmentView {
  session: ClassSessionView;
}

export interface AdminEnrollmentDetailView extends AdminEnrollmentView {
  session: ClassSessionView;
}

/**
 * What a member is told about a class before she books it.
 *
 * This is the eligibility answer, not a promise: the authoritative decision is
 * re-made inside the transaction that inserts the place, under a row lock.
 */
export interface ClassEligibilityView {
  canJoin: boolean;
  reason: string | null;
  coveredByPlan: boolean;
  amountMinor: string;
  currencyCode: string;
  access: {
    mode: 'INCLUDED' | 'PAY_PER_CLASS' | 'NONE';
    reason: string;
    remaining: number | null;
  };
}
