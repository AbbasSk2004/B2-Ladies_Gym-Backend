import { HttpStatus } from '@nestjs/common';
import { ErrorCode, type JoinBlockedReason } from './error-codes';

/**
 * A business-rule failure.
 *
 * Services throw these; the global filter turns them into the API's error
 * contract. `message` is a safe, developer-facing default — the frontend shows
 * its own localized copy keyed on `code` and never displays this string, so it
 * carries no phrasing that would need translating.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: Record<string, string[]>;
  readonly reason?: JoinBlockedReason;
  /** Extra context for the log line. Never returned to the client. */
  readonly context?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    options?: {
      message?: string;
      status?: number;
      details?: Record<string, string[]>;
      reason?: JoinBlockedReason;
      context?: Record<string, unknown>;
    },
  ) {
    super(options?.message ?? code);
    this.name = 'AppError';
    this.code = code;
    this.status = options?.status ?? defaultStatus(code);
    if (options?.details) this.details = options.details;
    if (options?.reason) this.reason = options.reason;
    if (options?.context) this.context = options.context;
    Error.captureStackTrace?.(this, AppError);
  }
}

function defaultStatus(code: ErrorCode): number {
  switch (code) {
    case ErrorCode.NOT_AUTHENTICATED:
    case ErrorCode.INVALID_CREDENTIALS:
    case ErrorCode.SESSION_EXPIRED:
      return HttpStatus.UNAUTHORIZED;

    case ErrorCode.FORBIDDEN:
      return HttpStatus.FORBIDDEN;

    case ErrorCode.USER_SUSPENDED:
      return HttpStatus.FORBIDDEN;

    case ErrorCode.RATE_LIMITED:
      return HttpStatus.TOO_MANY_REQUESTS;

    case ErrorCode.VALIDATION:
      return HttpStatus.UNPROCESSABLE_ENTITY;

    case ErrorCode.INVALID_INPUT:
      return HttpStatus.UNPROCESSABLE_ENTITY;

    case ErrorCode.NOT_FOUND:
    case ErrorCode.PLAN_NOT_FOUND:
      return HttpStatus.NOT_FOUND;

    case ErrorCode.CONFLICT:
    case ErrorCode.INVALID_STATE:
    case ErrorCode.MEMBER_NAME_ALREADY_USED:
    case ErrorCode.PHONE_ALREADY_USED:
    case ErrorCode.EMAIL_ALREADY_USED:
    case ErrorCode.CONTACT_TAKEN:
    case ErrorCode.CANNOT_JOIN:
    case ErrorCode.CLASS_FULL:
    case ErrorCode.CLASS_NOT_OPEN:
    case ErrorCode.CLASS_DEADLINE_PASSED:
    case ErrorCode.ALREADY_ENROLLED:
    case ErrorCode.PAYMENT_NOT_PAYABLE:
    case ErrorCode.PAYMENT_ALREADY_SETTLED:
    case ErrorCode.PAYMENT_CURRENCY_MISMATCH:
    case ErrorCode.LOCKER_NOT_AVAILABLE:
    case ErrorCode.LOCKER_OUT_OF_SERVICE:
    case ErrorCode.MEMBERSHIP_NOT_ACTIVE:
      return HttpStatus.CONFLICT;

    case ErrorCode.RESET_CODE_INVALID:
    case ErrorCode.RESET_UNAVAILABLE:
      return HttpStatus.BAD_REQUEST;

    case ErrorCode.SERVICE_UNAVAILABLE:
      return HttpStatus.SERVICE_UNAVAILABLE;

    default:
      return HttpStatus.INTERNAL_SERVER_ERROR;
  }
}

/* -------------------------------------------------------------------------- */
/* Shorthands — the ones thrown often enough to deserve a name                 */
/* -------------------------------------------------------------------------- */

export const errors = {
  notFound: (what = 'resource') =>
    new AppError(ErrorCode.NOT_FOUND, { message: `${what} not found`, context: { what } }),

  notAuthenticated: () => new AppError(ErrorCode.NOT_AUTHENTICATED),

  invalidCredentials: () => new AppError(ErrorCode.INVALID_CREDENTIALS),

  forbidden: (context?: Record<string, unknown>) =>
    new AppError(ErrorCode.FORBIDDEN, { context }),

  suspended: () => new AppError(ErrorCode.USER_SUSPENDED),

  invalidState: (context?: Record<string, unknown>) =>
    new AppError(ErrorCode.INVALID_STATE, { context }),

  conflict: (message: string, context?: Record<string, unknown>) =>
    new AppError(ErrorCode.CONFLICT, { message, context }),

  validation: (details: Record<string, string[]>) =>
    new AppError(ErrorCode.VALIDATION, { message: 'Validation failed', details }),

  cannotJoin: (reason: JoinBlockedReason) =>
    new AppError(ErrorCode.CANNOT_JOIN, {
      message: `Cannot join: ${reason}`,
      reason,
      context: { reason },
    }),
};
