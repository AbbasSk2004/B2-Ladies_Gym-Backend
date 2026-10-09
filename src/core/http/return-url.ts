import type { AppConfig } from '../config/app-config';
import { AppError, errors } from '../errors/app-error';
import { ErrorCode } from '../errors/error-codes';

/**
 * Resolves where a payment provider may send a member back to.
 *
 * Shared because two flows need it: starting a membership payment and choosing
 * how to pay for a class place. Both hand the value to a provider, and a
 * provider will redirect to whatever it was given.
 *
 * The value is therefore checked against the configured CORS origins rather
 * than trusted. Without that check this field is an open redirect that carries
 * the provider reference in its query string — a phishing primitive handed to
 * anyone who can start a payment for themselves.
 *
 * A missing value falls back to the first allowed origin, which is the
 * frontend's own address.
 */
export function resolveReturnUrl(config: AppConfig, requested?: string): string {
  const fallback = config.cors.allowedOrigins[0];

  if (!requested) {
    if (!fallback) {
      throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
        message: 'No frontend origin is configured to return to',
      });
    }
    return fallback;
  }

  let parsed: URL;
  try {
    parsed = new URL(requested);
  } catch {
    throw errors.validation({ returnUrl: ['isUrl'] });
  }

  if (!config.cors.allowedOrigins.includes(parsed.origin)) {
    throw new AppError(ErrorCode.INVALID_INPUT, {
      message: 'returnUrl must be on an allowed origin',
      context: { origin: parsed.origin },
    });
  }

  return parsed.toString();
}
