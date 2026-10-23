import { ErrorCode } from './error-codes';

/**
 * PostgreSQL constraint and index names the application reacts to.
 *
 * A database constraint is only useful if the application can tell the user
 * something sensible when it fires. The names are declared here — and used
 * verbatim in the invariants migration — so the two cannot drift. There is an
 * integration test that asserts every name below still exists in the database.
 *
 * Most of these are PARTIAL unique indexes, which is why they cannot be
 * expressed in schema.prisma and live in hand-written SQL.
 */
export const DbConstraint = {
  /* ---- users ---- */
  USERS_PHONE_NORMALIZED_KEY: 'users_phone_normalized_key',
  USERS_MEMBER_NAME_KEY: 'users_member_name_key',
  USERS_EMAIL_NORMALIZED_KEY: 'users_email_normalized_key',

  /* ---- lockers ---- */
  /** [INVARIANT] (locker_key_id) WHERE released_at IS NULL */
  LOCKER_ASSIGNMENTS_ONE_OPEN_PER_KEY: 'locker_assignments_one_open_per_key',
  LOCKERS_LABEL_KEY: 'locker_keys_label_key',

  /* ---- attendance ---- */
  /** [INVARIANT] (member_id) WHERE checked_out_at IS NULL */
  ATTENDANCE_ONE_OPEN_PER_MEMBER: 'attendance_one_open_per_member',

  /* ---- classes ---- */
  /** [INVARIANT] (session_id, member_id) WHERE status <> 'CANCELLED' */
  ENROLLMENTS_ONE_LIVE_PER_MEMBER_SESSION: 'enrollments_one_live_per_member_session',

  /* ---- payments ---- */
  PAYMENTS_IDEMPOTENCY_KEY: 'payments_idempotency_key_key',
  PAYMENTS_PROVIDER_REFERENCE_KEY: 'payments_provider_reference_key',
  PAYMENT_EVENTS_PROVIDER_EVENT_KEY: 'payment_events_provider_provider_event_id_key',
  PAYMENT_ATTEMPTS_PROVIDER_REFERENCE_KEY: 'payment_attempts_provider_provider_reference_key',
  /** [INVARIANT] (enrollment_id) WHERE enrollment_id IS NOT NULL */
  PAYMENTS_ONE_PER_ENROLLMENT: 'payments_one_obligation_per_enrollment',

  /* ---- subscriptions ---- */
  /** [INVARIANT] (member_id, plan_id) WHERE status = 'ACTIVE' */
  SUBSCRIPTIONS_ONE_ACTIVE_PER_MEMBER_PLAN: 'subscriptions_one_active_per_member_plan',
  /** [INVARIANT] (member_id) WHERE status IN ('PENDING_PAYMENT','PENDING_APPROVAL') */
  SUBSCRIPTIONS_ONE_PENDING_PER_MEMBER: 'subscriptions_one_pending_per_member',

  /* ---- progress ---- */
  WEIGHT_ENTRIES_MEMBER_DATE_KEY: 'weight_entries_member_id_date_key',

  /* ---- notifications ---- */
  NOTIFICATIONS_DEDUPE_KEY: 'notifications_member_id_type_dedupe_key_key',

  /* ---- CMS ---- */
  /** [INVARIANT] ((true)) WHERE is_active */
  OPENING_SCHEDULES_SINGLE_ACTIVE: 'opening_schedules_single_active',
  OPENING_DAYS_SCHEDULE_WEEKDAY_KEY: 'opening_days_schedule_id_weekday_key',
} as const;

export type DbConstraint = (typeof DbConstraint)[keyof typeof DbConstraint];

/**
 * A unique-violation constraint name and the error the caller should receive.
 * Anything not listed maps to a generic CONFLICT rather than leaking the
 * constraint name, which would disclose schema internals.
 */
export const CONSTRAINT_TO_ERROR: Record<string, ErrorCode> = {
  [DbConstraint.USERS_PHONE_NORMALIZED_KEY]: ErrorCode.PHONE_ALREADY_USED,
  [DbConstraint.USERS_MEMBER_NAME_KEY]: ErrorCode.MEMBER_NAME_ALREADY_USED,
  [DbConstraint.USERS_EMAIL_NORMALIZED_KEY]: ErrorCode.EMAIL_ALREADY_USED,
  [DbConstraint.LOCKERS_LABEL_KEY]: ErrorCode.CONFLICT,
  [DbConstraint.LOCKER_ASSIGNMENTS_ONE_OPEN_PER_KEY]: ErrorCode.LOCKER_NOT_AVAILABLE,
  [DbConstraint.ATTENDANCE_ONE_OPEN_PER_MEMBER]: ErrorCode.CONFLICT,
  [DbConstraint.ENROLLMENTS_ONE_LIVE_PER_MEMBER_SESSION]: ErrorCode.ALREADY_ENROLLED,
  [DbConstraint.PAYMENTS_IDEMPOTENCY_KEY]: ErrorCode.CONFLICT,
  [DbConstraint.PAYMENTS_PROVIDER_REFERENCE_KEY]: ErrorCode.CONFLICT,
  [DbConstraint.PAYMENT_EVENTS_PROVIDER_EVENT_KEY]: ErrorCode.CONFLICT,
  [DbConstraint.PAYMENT_ATTEMPTS_PROVIDER_REFERENCE_KEY]: ErrorCode.CONFLICT,
  [DbConstraint.PAYMENTS_ONE_PER_ENROLLMENT]: ErrorCode.CONFLICT,
  [DbConstraint.SUBSCRIPTIONS_ONE_ACTIVE_PER_MEMBER_PLAN]: ErrorCode.CONFLICT,
  [DbConstraint.SUBSCRIPTIONS_ONE_PENDING_PER_MEMBER]: ErrorCode.CONFLICT,
  [DbConstraint.WEIGHT_ENTRIES_MEMBER_DATE_KEY]: ErrorCode.CONFLICT,
  [DbConstraint.NOTIFICATIONS_DEDUPE_KEY]: ErrorCode.CONFLICT,
  [DbConstraint.OPENING_SCHEDULES_SINGLE_ACTIVE]: ErrorCode.CONFLICT,
  [DbConstraint.OPENING_DAYS_SCHEDULE_WEEKDAY_KEY]: ErrorCode.CONFLICT,
};

/**
 * Human-safe messages for constraint violations. These are still never shown to
 * a member — the frontend renders its own copy from the code — but they make a
 * log line readable.
 */
export const CONSTRAINT_MESSAGE: Partial<Record<DbConstraint, string>> = {
  [DbConstraint.USERS_PHONE_NORMALIZED_KEY]: 'That phone number is already registered',
  [DbConstraint.USERS_MEMBER_NAME_KEY]: 'That first name, father’s name and family name are already registered',
  [DbConstraint.USERS_EMAIL_NORMALIZED_KEY]: 'That email address is already registered',
  [DbConstraint.LOCKER_ASSIGNMENTS_ONE_OPEN_PER_KEY]: 'That locker key is already with a member',
  [DbConstraint.LOCKERS_LABEL_KEY]: 'That locker key label is already in use',
  [DbConstraint.ATTENDANCE_ONE_OPEN_PER_MEMBER]: 'That member is already checked in',
  [DbConstraint.ENROLLMENTS_ONE_LIVE_PER_MEMBER_SESSION]:
    'That member already has a place in this class',
  [DbConstraint.PAYMENTS_ONE_PER_ENROLLMENT]:
    'That place already has a payment obligation',
  [DbConstraint.SUBSCRIPTIONS_ONE_ACTIVE_PER_MEMBER_PLAN]:
    'That member already has an active membership for this plan',
  [DbConstraint.SUBSCRIPTIONS_ONE_PENDING_PER_MEMBER]:
    'That member already has a membership request in progress',
  [DbConstraint.OPENING_SCHEDULES_SINGLE_ACTIVE]:
    'Another opening schedule is already active',
};

/* -------------------------------------------------------------------------- */
/* Prisma 8 error classification                                               */
/* -------------------------------------------------------------------------- */

/**
 * The shape Prisma 8 throws for a database error.
 *
 * Prisma 6 wrapped everything in `PrismaClientKnownRequestError` and made the
 * caller parse `meta.target` — an array that carried the constraint name on
 * some drivers and the column list on others. Prisma 8 passes the driver's own
 * fields straight through, so the physical constraint name is a first-class
 * property and the SQLSTATE is available directly. That is strictly more
 * reliable, and it is why the tables above key off constraint *names*, which
 * the two runtimes agree on exactly.
 */
export interface DbError {
  name?: string;
  sqlState?: string;
  constraint?: string;
  table?: string;
  column?: string;
  detail?: string;
}

/** SQLSTATE class 23 — integrity constraint violation. */
const SQLSTATE_UNIQUE_VIOLATION = '23505';
const SQLSTATE_FOREIGN_KEY_VIOLATION = '23503';
const SQLSTATE_CHECK_VIOLATION = '23514';
const SQLSTATE_NOT_NULL_VIOLATION = '23502';
/** Class 40 — transaction rollback. Both are safe to retry. */
const SQLSTATE_SERIALIZATION_FAILURE = '40001';
const SQLSTATE_DEADLOCK_DETECTED = '40P01';

/**
 * Structural check rather than `instanceof`.
 *
 * The error crosses the ESM boundary from the Prisma runtime, and an
 * `instanceof` against a class imported through a second module instance
 * silently returns false — which would downgrade every duplicate-phone error to
 * a generic conflict. Duck-typing the SQLSTATE cannot fail that way.
 */
export function isDbError(error: unknown): error is DbError {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as DbError).sqlState === 'string'
  );
}

/** The violated constraint's physical name, when the error carries one. */
export function constraintOf(error: unknown): string | undefined {
  if (!isDbError(error)) return undefined;
  return error.constraint ?? undefined;
}

export type DbErrorKind =
  | 'unique'
  | 'foreign-key'
  | 'check'
  | 'not-null'
  | 'retryable'
  | 'other';

/**
 * Classifies a database error by SQLSTATE.
 *
 * `retryable` is the deadlock / serialization pair: the transaction was rolled
 * back by PostgreSQL and re-running it is the correct response, which is why
 * the caller maps it to a conflict rather than a server error.
 */
export function classifyDbError(error: unknown): DbErrorKind {
  if (!isDbError(error)) return 'other';
  switch (error.sqlState) {
    case SQLSTATE_UNIQUE_VIOLATION:
      return 'unique';
    case SQLSTATE_FOREIGN_KEY_VIOLATION:
      return 'foreign-key';
    case SQLSTATE_CHECK_VIOLATION:
      return 'check';
    case SQLSTATE_NOT_NULL_VIOLATION:
      return 'not-null';
    case SQLSTATE_SERIALIZATION_FAILURE:
    case SQLSTATE_DEADLOCK_DETECTED:
      return 'retryable';
    default:
      return 'other';
  }
}

/**
 * The application error a unique violation should surface as.
 *
 * An unlisted constraint maps to a generic conflict rather than leaking the
 * constraint name, which would disclose schema internals.
 */
export function uniqueViolationError(error: unknown): {
  code: ErrorCode;
  message: string;
} {
  const constraint = constraintOf(error);
  const code = (constraint && CONSTRAINT_TO_ERROR[constraint]) || ErrorCode.CONFLICT;
  const message =
    (constraint && CONSTRAINT_MESSAGE[constraint as DbConstraint]) ||
    'That change conflicts with an existing record';
  return { code, message };
}

