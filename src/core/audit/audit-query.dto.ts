import { IsIn, IsOptional } from 'class-validator';
import type { AuditAction } from '../prisma/types';
import { PaginationQuery } from '../http/pagination';

/**
 * The audit screen's query.
 *
 * The action filter is applied by the DATABASE, not by the screen. With the list
 * paginated, filtering the page the browser happens to hold would answer "show
 * me the sign-ins" with "here are the sign-ins that happen to be on page 2",
 * which is a wrong answer rather than a slow one.
 *
 * The allowed values are listed literally rather than read off a generated enum
 * object, because Prisma 8 has no runtime enums: the contract types
 * `AuditAction` as a string-literal union and nothing else exists to enumerate.
 * The assertion below restores the property that used to come for free — a new
 * action in `contract.prisma` that is not listed here is a compile error, so an
 * action cannot become silently unfilterable.
 */
const AUDIT_ACTIONS = [
  'SIGN_IN',
  'SIGN_OUT',
  'LOGIN_FAILED',
  'SESSION_REVOKED',
  'PASSWORD_CHANGED',
  'PASSWORD_RESET_REQUESTED',
  'PASSWORD_RESET_COMPLETED',
  'MEMBER_ACCOUNT_LINKED',
  'MEMBER_ACCOUNT_UNLINKED',
  'RATE_LIMIT_TRIPPED',
  'CONTENT_SAVED',
  'CONTENT_PUBLISHED',
  'CONTENT_UNPUBLISHED',
  'CONTENT_ARCHIVED',
  'MEMBER_CREATED',
  'MEMBER_UPDATED',
  'MEMBER_SUSPENDED',
  'MEMBER_REACTIVATED',
  'MEMBER_ARCHIVED',
  'MEMBERSHIP_CREATED',
  'MEMBERSHIP_APPROVED',
  'MEMBERSHIP_CANCELLED',
  'MEMBERSHIP_EXPIRED',
  'PAYMENT_CASH_MARKED_PAID',
  'PAYMENT_ONLINE_SETTLED',
  'PAYMENT_REFUNDED',
  'CLASS_CREATED',
  'CLASS_UPDATED',
  'CLASS_OPENED',
  'CLASS_CONFIRMED',
  'CLASS_CANCELLED',
  'CLASS_COMPLETED',
  'ENROLLMENT_ADDED',
  'ENROLLMENT_CANCELLED',
  'ATTENDANCE_CHECK_IN',
  'ATTENDANCE_CHECK_OUT',
  'ATTENDANCE_UPDATED',
  'ATTENDANCE_DELETED',
  'LOCKER_ASSIGNED',
  'LOCKER_RELEASED',
  'LOCKER_UPDATED',
  'TESTIMONIAL_APPROVED',
  'TESTIMONIAL_HIDDEN',
  'PROFILE_UPDATED',
  'WORKOUT_PLAN_SAVED',
  'WORKOUT_DAY_ADDED',
  'WORKOUT_DAY_UPDATED',
  'WORKOUT_DAY_REMOVED',
  'EXERCISE_ADDED',
  'EXERCISE_UPDATED',
  'EXERCISE_REMOVED',
  'WEIGHT_ENTRY_LOGGED',
  'WEIGHT_ENTRY_REMOVED',
] as const satisfies readonly AuditAction[];

/**
 * Fails to compile when the contract gains an action this list is missing.
 * Evaluates to `true` while the list is complete, so the annotation holds.
 */
type UnlistedAuditAction = Exclude<AuditAction, (typeof AUDIT_ACTIONS)[number]>;
const _everyAuditActionIsFilterable: UnlistedAuditAction extends never
  ? true
  : UnlistedAuditAction = true;

export class AuditQueryDto extends PaginationQuery {
  @IsOptional()
  @IsIn(AUDIT_ACTIONS, { message: 'isIn' })
  action?: AuditAction;
}
