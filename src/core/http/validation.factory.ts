import { HttpStatus, type ValidationError } from '@nestjs/common';
import { AppError } from '../errors/app-error';
import { ErrorCode } from '../errors/error-codes';

/**
 * Turns class-validator failures into the API's VALIDATION error.
 *
 * Using this as the `exceptionFactory` of the global ValidationPipe means a
 * validation failure never becomes a generic Nest 400 with an array of English
 * sentences — the frontend receives field names it can map to its own bilingual
 * copy, which is how every other error in this API works.
 *
 * Nested errors are flattened to dotted paths (`program.days.0.title`) so the
 * shape is stable and does not require the client to walk a tree.
 */
export function validationExceptionFactory(errors: ValidationError[]): AppError {
  const details: Record<string, string[]> = {};

  const walk = (list: ValidationError[], prefix: string): void => {
    for (const error of list) {
      const path = prefix ? `${prefix}.${error.property}` : error.property;

      if (error.constraints) {
        // Messages are the constraint keys, not prose: "isNotEmpty", "maxLength".
        // The frontend resolves wording; the key is the stable contract.
        const messages = Object.keys(error.constraints);
        details[path] = [...(details[path] ?? []), ...messages];
      }

      if (error.children && error.children.length > 0) {
        walk(error.children, path);
      }
    }
  };

  walk(errors, '');

  if (Object.keys(details).length === 0) {
    // Validation failed but produced no constraints — almost always a
    // non-whitelisted property being rejected. Say which, without echoing it.
    return new AppError(ErrorCode.VALIDATION, {
      message: 'Validation failed',
      details: { _: ['unknownProperty'] },
    });
  }

  return new AppError(ErrorCode.VALIDATION, {
    message: 'Validation failed',
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    details,
  });
}
