import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import type { Request, Response } from 'express';
import { AppError } from './app-error';
import {
  CONSTRAINT_MESSAGE,
  CONSTRAINT_TO_ERROR,
  type DbConstraint,
} from './db-constraints';
import { ErrorCode, type ApiErrorBody } from './error-codes';

/**
 * The single place an error becomes an HTTP response.
 *
 * Three rules, all of them about what must NOT reach a client:
 *   1. No stack trace, ever.
 *   2. No Prisma or SQL message. Prisma's errors quote table and column names
 *      and sometimes query fragments.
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

    const { status, body, logContext, isServerError } = this.translate(exception, requestId);

    if (isServerError) {
      this.logger.error(
        `${request?.method} ${request?.url} → ${status} ${body.error.code}` +
          (requestId ? ` [${requestId}]` : ''),
        exception instanceof Error ? exception.stack : String(exception),
      );
    } else {
      this.logger.warn(
        `${request?.method} ${request?.url} → ${status} ${body.error.code}` +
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
            message: sanitiseHttpMessage(exception.message),
            ...(details ? { details } : {}),
            ...(requestId ? { requestId } : {}),
          },
        },
        isServerError: status >= 500,
      };
    }

    /* ---- Prisma ---- */
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      return this.translatePrisma(exception, requestId);
    }

    if (exception instanceof Prisma.PrismaClientValidationError) {
      // This means the application built a malformed query. That is our bug,
      // never the caller's, so the caller gets nothing but a 500.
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

  private translatePrisma(
    exception: Prisma.PrismaClientKnownRequestError,
    requestId?: string,
  ): {
    status: number;
    body: ApiErrorBody;
    logContext?: Record<string, unknown>;
    isServerError: boolean;
  } {
    const target = extractConstraintName(exception);

    switch (exception.code) {
      /* unique violation */
      case 'P2002': {
        const code = (target && CONSTRAINT_TO_ERROR[target]) || ErrorCode.CONFLICT;
        const message =
          (target && CONSTRAINT_MESSAGE[target as DbConstraint]) ||
          'That change conflicts with an existing record';
        return {
          status: HttpStatus.CONFLICT,
          body: {
            error: { code, message, ...(requestId ? { requestId } : {}) },
          },
          logContext: { prismaCode: exception.code, constraint: target },
          isServerError: false,
        };
      }

      /* record required for the operation was not found */
      case 'P2025':
        return {
          status: HttpStatus.NOT_FOUND,
          body: {
            error: {
              code: ErrorCode.NOT_FOUND,
              message: 'Resource not found',
              ...(requestId ? { requestId } : {}),
            },
          },
          logContext: { prismaCode: exception.code },
          isServerError: false,
        };

      /* foreign key violation — a client-supplied id that does not exist */
      case 'P2003':
        return {
          status: HttpStatus.CONFLICT,
          body: {
            error: {
              code: ErrorCode.INVALID_STATE,
              message: 'That change references something that does not exist',
              ...(requestId ? { requestId } : {}),
            },
          },
          logContext: { prismaCode: exception.code, constraint: target },
          isServerError: false,
        };

      /* a CHECK constraint fired */
      case 'P2011':
      case 'P2012':
      case 'P2013':
      case 'P2019':
        return {
          status: HttpStatus.UNPROCESSABLE_ENTITY,
          body: {
            error: {
              code: ErrorCode.INVALID_INPUT,
              message: 'That value is not allowed',
              ...(requestId ? { requestId } : {}),
            },
          },
          logContext: { prismaCode: exception.code },
          isServerError: false,
        };

      /* transaction conflict / deadlock — safe to retry, worth exposing */
      case 'P2034':
        return {
          status: HttpStatus.CONFLICT,
          body: {
            error: {
              code: ErrorCode.CONFLICT,
              message: 'The request conflicted with another change. Please try again.',
              ...(requestId ? { requestId } : {}),
            },
          },
          logContext: { prismaCode: exception.code },
          isServerError: false,
        };

      default:
        // Unknown Prisma code: log it fully, tell the client nothing.
        return {
          status: HttpStatus.INTERNAL_SERVER_ERROR,
          body: {
            error: {
              code: ErrorCode.UNKNOWN,
              message: 'Something went wrong',
              ...(requestId ? { requestId } : {}),
            },
          },
          logContext: { prismaCode: exception.code, constraint: target },
          isServerError: true,
        };
    }
  }
}

/**
 * Prisma reports the violated constraint in `meta.target` — sometimes as an
 * array of column names, sometimes as the index name. Only an index name maps
 * to a domain code; column names are ignored and fall through to CONFLICT.
 */
function extractConstraintName(
  exception: Prisma.PrismaClientKnownRequestError,
): string | null {
  const target = (exception.meta as { target?: unknown } | undefined)?.target;
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) {
    // A single string entry is an index name; several are column names.
    if (target.length === 1 && typeof target[0] === 'string') return target[0];
    return null;
  }
  return null;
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
