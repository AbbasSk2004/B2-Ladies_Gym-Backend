/**
 * The API's error vocabulary.
 *
 * The frontend already maps error codes to bilingual copy (`lib/portal/copy.ts`,
 * `lib/admin/copy.ts`) and never displays a raw message. These codes are
 * therefore the frontend's existing names wherever the concept already existed,
 * extended with new codes for situations the frontend had no word for.
 *
 * The implementation brief proposed a slightly different set (for example
 * `RESOURCE_NOT_FOUND` and `ACCOUNT_INVALID_CREDENTIALS`). Those names are not
 * used, because the brief also requires consistency with the existing project,
 * and the frontend's `NOT_FOUND` and `INVALID_CREDENTIALS` are already wired
 * into shipped copy. Renaming them would force edits to both copy dictionaries
 * for no gain — see §26 of the audit for the same reasoning.
 *
 * The transport is always HTTP status + this code. The frontend must branch on
 * the code, never on the message text.
 */

export const ErrorCode = {
  /* ---- authentication & session ---- */
  /** No session, or the cookie is absent. */
  NOT_AUTHENTICATED: 'NOT_AUTHENTICATED',
  /** Uniform failure for unknown account and wrong password. Never distinguishes. */
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  /** The session existed and has expired or been revoked. */
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  /** Authenticated, wrong role, or the resource belongs to someone else. */
  FORBIDDEN: 'FORBIDDEN',
  /** The account is suspended or archived. */
  USER_SUSPENDED: 'USER_SUSPENDED',
  RATE_LIMITED: 'RATE_LIMITED',

  /* ---- input ---- */
  /** Field-level failure. `details` carries the per-field errors. */
  VALIDATION: 'VALIDATION',
  /** Input was well-formed but not acceptable (a birth date out of range…). */
  INVALID_INPUT: 'INVALID_INPUT',

  /* ---- state & conflict ---- */
  CONFLICT: 'CONFLICT',
  /** A legal transition attempted from an illegal state. */
  INVALID_STATE: 'INVALID_STATE',
  PHONE_ALREADY_USED: 'PHONE_ALREADY_USED',
  MEMBER_NAME_ALREADY_USED: 'MEMBER_NAME_ALREADY_USED',
  EMAIL_ALREADY_USED: 'EMAIL_ALREADY_USED',
  /** The frontend's legacy generic duplicate-contact code. Retained so its
   *  existing copy still resolves; new code should prefer the two above. */
  CONTACT_TAKEN: 'CONTACT_TAKEN',

  /* ---- resources ---- */
  NOT_FOUND: 'NOT_FOUND',

  /* ---- membership ---- */
  MEMBERSHIP_NOT_ACTIVE: 'MEMBERSHIP_NOT_ACTIVE',
  PLAN_NOT_FOUND: 'PLAN_NOT_FOUND',

  /* ---- classes ---- */
  /** Eligibility failed. `details.reason` carries the specific blocked reason. */
  CANNOT_JOIN: 'CANNOT_JOIN',
  CLASS_FULL: 'CLASS_FULL',
  CLASS_NOT_OPEN: 'CLASS_NOT_OPEN',
  CLASS_DEADLINE_PASSED: 'CLASS_DEADLINE_PASSED',
  ALREADY_ENROLLED: 'ALREADY_ENROLLED',

  /* ---- payments ---- */
  PAYMENT_NOT_PAYABLE: 'PAYMENT_NOT_PAYABLE',
  PAYMENT_ALREADY_SETTLED: 'PAYMENT_ALREADY_SETTLED',
  PAYMENT_CURRENCY_MISMATCH: 'PAYMENT_CURRENCY_MISMATCH',

  /* ---- lockers ---- */
  /** The key is already out with another member (open assignment exists). */
  LOCKER_NOT_AVAILABLE: 'LOCKER_NOT_AVAILABLE',
  LOCKER_OUT_OF_SERVICE: 'LOCKER_OUT_OF_SERVICE',

  /* ---- password reset ---- */
  /** Bad, expired or already-used code. Deliberately does not say which. */
  RESET_CODE_INVALID: 'RESET_CODE_INVALID',
  RESET_UNAVAILABLE: 'RESET_UNAVAILABLE',

  /* ---- system ---- */
  UNKNOWN: 'UNKNOWN',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** The blocked reasons a class join can report, mirroring the frontend. */
export const JoinBlockedReason = {
  ALREADY_ENROLLED: 'ALREADY_ENROLLED',
  NOT_OPEN: 'NOT_OPEN',
  CANCELLED: 'CANCELLED',
  FULL: 'FULL',
  DEADLINE_PASSED: 'DEADLINE_PASSED',
  STARTED: 'STARTED',
  PLAN_INCLUDES: 'PLAN_INCLUDES',
  PLAN_ALLOWANCE_USED: 'PLAN_ALLOWANCE_USED',
  PAY_PER_CLASS: 'PAY_PER_CLASS',
  NO_MEMBERSHIP: 'NO_MEMBERSHIP',
  MEMBERSHIP_NOT_ACTIVE: 'MEMBERSHIP_NOT_ACTIVE',
  PLAN_EXCLUDES: 'PLAN_EXCLUDES',
} as const;

export type JoinBlockedReason = (typeof JoinBlockedReason)[keyof typeof JoinBlockedReason];

export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    /** Present for VALIDATION; field name → problems. */
    details?: Record<string, string[]>;
    /** Present for CANNOT_JOIN; the specific blocked reason. */
    reason?: JoinBlockedReason;
    /** Correlation id, so a member's report can be traced. */
    requestId?: string;
  };
}
