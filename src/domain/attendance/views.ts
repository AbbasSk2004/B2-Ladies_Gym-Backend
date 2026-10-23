import type { MembershipStatus } from '../../core/prisma/types';

/**
 * How a member's membership reads at the door.
 *
 * Reported alongside the attended plan. New visits require an ACTIVE
 * subscription; legacy visits may have no subscription reference.
 */
export interface MembershipBadgeView {
  /** `NONE` when she has never had a subscription. */
  status: MembershipStatus | 'NONE';
  /** Stored `ACTIVE` but the period has ended — derived on read, never stored. */
  isLapsed: boolean;
  isExpiringSoon: boolean;
  endsAt: string | null;
}

/** Enough about a member to label her visit. */
export interface AttendanceMemberView {
  id: string;
  displayName: string;
  phone: string;
}

/** The key a visit held, or holds. */
export interface VisitLockerView {
  id: string | null;
  label: string;
  /** Null while she still has it; set once it is back on the board. */
  releasedAt: string | null;
}

/**
 * One visit.
 *
 * `isInside` is derived from `checkedOutAt === null` on every read rather than
 * stored, so there is no flag to fall out of step with the timestamp.
 */
export interface AttendanceView {
  id: string;
  memberId: string;
  checkedInAt: string;
  checkedOutAt: string | null;
  isInside: boolean;
  subscriptionId: string | null;
  planId: string | null;
  planNameSnapshot: unknown;

  /** Set when the visit was for a class rather than open gym. */
  classSessionId: string | null;
  classTitle: unknown;

  /**
   * The key she was given, read from the assignment row rather than from a field
   * on the visit. It survives check-out, which is what lets the desk see which
   * key she had after she has handed it back — the frontend nulled this on
   * release and so could not.
   */
  locker: VisitLockerView | null;

  /**
   * A check-out the desk performed without the member present — a forgotten
   * check-out closed at the end of the day. A column, not a suffix appended to an
   * audit label, which is all the frontend had (§6.5).
   */
  forcedCheckout: boolean;

  recordedById: string | null;
}

export interface AdminAttendanceView extends AttendanceView {
  member: AttendanceMemberView | null;
  /** Current membership badge, separate from the visit's historical plan. */
  membership: MembershipBadgeView;
}
