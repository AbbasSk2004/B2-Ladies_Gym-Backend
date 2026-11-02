import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppError } from './app-error';
import { classifyDbError, isDbError, uniqueViolationError } from './db-constraints';
import { ErrorCode, type ApiErrorBody } from './error-codes';

/**
 * The single place an error becomes an HTTP response.
 *
 * Three rules, all of them about what must NOT reach a client:
 *   1. No stack trace, ever.
 *   2. No database or SQL message. The driver's errors quote table and column
 *      names and sometimes query fragments.
 *   3. No constraint name verbatim. It is mapped to a domain code; an unmapped
 *      one collapses to CONFLICT so the schema is not disclosed by probing
 *      unique indexes.
 *
 * Every 5xx is logged in full with the request id; 4xx are logged as a single
 * line, because a validation failure is not an incident.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpError');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request & { requestId?: string }>();
    const requestId = request?.requestId;
    // Verification tokens arrive in query parameters. Log the path only so
    // rejected handshakes (and routing errors) cannot disclose credentials.
    const requestPath = request?.path ?? request?.url?.split('?')[0];

    const { status, body, logContext, isServerError } = this.translate(exception, requestId);

    if (isServerError) {
      this.logger.error(
        `${request?.method} ${requestPath} → ${status} ${body.error.code}` +
          (requestId ? ` [${requestId}]` : ''),
        exception instanceof Error ? exception.stack : String(exception),
      );
    } else {
      this.logger.warn(
        `${request?.method} ${requestPath} → ${status} ${body.error.code}` +
          (requestId ? ` [${requestId}]` : '') +
          (logContext ? ` ${JSON.stringify(logContext)}` : ''),
      );
    }

    response.status(status).json(body);
  }

  private translate(
    exception: unknown,
    requestId?: string,
  ): {
    status: number;
    body: ApiErrorBody;
    logContext?: Record<string, unknown>;
    isServerError: boolean;
  } {
    /* ---- Express body-parser errors ---- */
    // The parser's size error is not a Nest HttpException. Preserve the limit's
    // 413 response without logging the error object, which can carry a body.
    if (
      exception !== null &&
      typeof exception === 'object' &&
      'type' in exception &&
      exception.type === 'entity.too.large' &&
      'status' in exception &&
      exception.status === HttpStatus.PAYLOAD_TOO_LARGE
    ) {
      return {
        status: HttpStatus.PAYLOAD_TOO_LARGE,
        body: {
          error: {
            code: ErrorCode.INVALID_INPUT,
            message: 'Request body is too large',
            ...(requestId ? { requestId } : {}),
          },
        },
        isServerError: false,
      };
    }

    /* ---- our own business errors ---- */
    if (exception instanceof AppError) {
      return {
        status: exception.status,
        body: {
          error: {
            code: exception.code,
            message: exception.message,
            ...(exception.details ? { details: exception.details } : {}),
            ...(exception.reason ? { reason: exception.reason } : {}),
            ...(requestId ? { requestId } : {}),
          },
        },
        ...(exception.context ? { logContext: exception.context } : {}),
        isServerError: exception.status >= 500,
      };
    }

    /* ---- Nest's own HTTP exceptions (incl. ThrottlerException) ---- */
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const mapped = mapHttpStatus(status);

      // A 429 from the throttler must not lose its Retry-After semantics.
      const original = exception.getResponse();
      const details =
        status === HttpStatus.UNPROCESSABLE_ENTITY && typeof original === 'object'
          ? ((original as { details?: Record<string, string[]> }).details ?? undefined)
          : undefined;

      return {
        status,
        body: {
          error: {
            code: mapped,
            // Nest's parser and routing exceptions can contain submitted JSON
            // or the full URL (including credentials in the query string).
            message:
              status === HttpStatus.BAD_REQUEST
                ? 'Invalid request'
                : status === HttpStatus.NOT_FOUND
                  ? 'Resource not found'
                  : sanitiseHttpMessage(exception.message),
            ...(details ? { details } : {}),
            ...(requestId ? { requestId } : {}),
          },
        },
        isServerError: status >= 500,
      };
    }

    /* ---- database errors ---- */
    //
    // Prisma 8 hands the driver's own error straight through, so a database
    // failure is classified by SQLSTATE rather than a Prisma P-code. The check
    // is structural (`isDbError`), not `instanceof`: the error class crosses the
    // ESM boundary, and an `instanceof` against a separately-imported class
    // silently returns false — which would downgrade every duplicate-phone error
    // to a generic conflict.
    //
    // A missing row is not one of these. Under ORM 8 it surfaces as a `null`
    // return or an explicit application error, never a driver error, so there is
    // deliberately no "not found" case here.
    if (isDbError(exception)) {
      const { sqlState, constraint } = exception;

      switch (classifyDbError(exception)) {
        /* unique violation — the change collides with an existing row */
        case 'unique': {
          const { code, message } = uniqueViolationError(exception);
          return {
            status: HttpStatus.CONFLICT,
            body: {
              error: { code, message, ...(requestId ? { requestId } : {}) },
            },
            logContext: { sqlState, constraint },
            isServerError: false,
          };
        }

        /* foreign key violation — a client-supplied id that does not exist */
        case 'foreign-key':
          return {
            status: HttpStatus.CONFLICT,
            body: {
              error: {
                code: ErrorCode.INVALID_STATE,
                message: 'That change references something that does not exist',
                ...(requestId ? { requestId } : {}),
              },
            },
            logContext: { sqlState, constraint },
            isServerError: false,
          };

        /* a CHECK or NOT NULL constraint fired */
        case 'check':
        case 'not-null':
          return {
            status: HttpStatus.UNPROCESSABLE_ENTITY,
            body: {
              error: {
                code: ErrorCode.INVALID_INPUT,
                message: 'That value is not allowed',
                ...(requestId ? { requestId } : {}),
              },
            },
            logContext: { sqlState },
            isServerError: false,
          };

        /* transaction conflict / deadlock — safe to retry, worth exposing */
        case 'retryable':
          return {
            status: HttpStatus.CONFLICT,
            body: {
              error: {
                code: ErrorCode.CONFLICT,
                message: 'The request conflicted with another change. Please try again.',
                ...(requestId ? { requestId } : {}),
              },
            },
            logContext: { sqlState },
            isServerError: false,
          };

        /* an unclassified database error is our bug: fall through to the 500 */
        default:
          break;
      }
    }

    /* ---- anything else ---- */
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: {
        error: {
          code: ErrorCode.UNKNOWN,
          message: 'Something went wrong',
          ...(requestId ? { requestId } : {}),
        },
      },
      isServerError: true,
    };
  }
}

function mapHttpStatus(status: number): ErrorCode {
  switch (status) {
    case HttpStatus.UNAUTHORIZED:
      return ErrorCode.NOT_AUTHENTICATED;
    case HttpStatus.FORBIDDEN:
      return ErrorCode.FORBIDDEN;
    case HttpStatus.NOT_FOUND:
      return ErrorCode.NOT_FOUND;
    case HttpStatus.TOO_MANY_REQUESTS:
      return ErrorCode.RATE_LIMITED;
    case HttpStatus.UNPROCESSABLE_ENTITY:
      return ErrorCode.VALIDATION;
    case HttpStatus.BAD_REQUEST:
      return ErrorCode.INVALID_INPUT;
    case HttpStatus.CONFLICT:
      return ErrorCode.CONFLICT;
    default:
      return ErrorCode.UNKNOWN;
  }
}

/**
 * Nest's exceptions can carry a message we authored, or one from a library.
 * Anything that looks like it came from the database or the runtime is replaced.
 */
function sanitiseHttpMessage(message: string): string {
  if (!message) return 'Request could not be completed';
  const suspicious =
    /prisma|postgres|sql|select |insert |update |delete from|at Object\.|node_modules/i;
  return suspicious.test(message) ? 'Request could not be completed' : message;
}
