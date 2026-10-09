import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../../core/config/app-config';
import { AppError } from '../../../core/errors/app-error';
import { ErrorCode } from '../../../core/errors/error-codes';
import {
  WebhookSignatureError,
  type CreatePaymentAttemptInput,
  type CreatePaymentAttemptResult,
  type ParsedWebhookEvent,
  type PaymentProvider,
  type RawWebhookInput,
  type VerifyPaymentInput,
  type VerifyPaymentResult,
} from '../payment-provider';
import { verifyHmacSha256 } from '../webhook-signature';

/** The header Whish Pay signs its callbacks with. */
export const WHISH_SIGNATURE_HEADER = 'x-whish-signature';

/**
 * The real Whish Pay adapter.
 *
 * ### What is finished
 *
 * The webhook signature check. HMAC-SHA256 over the raw body, constant-time
 * comparison, fail-closed. That part is not a guess — it is the same primitive
 * the mock uses, and it is the control that decides whether a callback is
 * believed at all, so it is implemented rather than deferred.
 *
 * ### What is deliberately NOT finished
 *
 * Everything that depends on Whish's actual API contract, because there are no
 * credentials and no API documentation available yet. The three seams below are
 * marked `TODO(whish)` and each throws rather than guessing:
 *
 *   - the request format and endpoint for creating a payment
 *   - merchant authentication (how the merchant id/key is presented)
 *   - the transaction-status lookup and Whish's own status vocabulary
 *
 * Guessing these would be worse than leaving them: a plausible-looking adapter
 * that is wrong in its field names fails in production, with real money, in a
 * way that no test written against the guess would catch. The safe failure is
 * the one below — the process starts, the webhook path is real, and anything
 * that would spend money refuses to run until it is configured.
 *
 * Because `createAttempt` refuses, an unconfigured deployment cannot start a
 * payment at all. That is intended: `PAYMENT_PROVIDER=whish` without credentials
 * is a misconfiguration, not a partially-working mode.
 */
@Injectable()
export class WhishPaymentProvider implements PaymentProvider {
  readonly name = 'whish';

  private readonly logger = new Logger(WhishPaymentProvider.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private get whish() {
    return this.config.payments.whish;
  }

  /**
   * True when enough is configured to talk to Whish at all.
   *
   * The webhook secret alone is not enough — the secret only verifies inbound
   * callbacks, and a deployment that can receive but not send is broken.
   */
  get isConfigured(): boolean {
    return this.whish.baseUrl !== '' && this.whish.merchantId !== '';
  }

  async createAttempt(input: CreatePaymentAttemptInput): Promise<CreatePaymentAttemptResult> {
    this.assertConfigured('start an online payment');

    // TODO(whish): POST {baseUrl}/<payment-request-path> with the merchant id,
    // amount, currency, our paymentId as the merchant reference, and returnUrl.
    // The path, the authentication scheme and the field names must come from
    // Whish's own documentation. The response yields the provider reference and
    // the hosted redirect URL.
    throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
      message: 'Whish payment creation is not implemented yet',
      context: { amountMinor: input.amountMinor.toString(), currency: input.currencyCode },
    });
  }

  async verify(input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    this.assertConfigured('verify an online payment');

    // TODO(whish): GET the transaction by `input.providerReference`, then map
    // Whish's status vocabulary onto PAID | PENDING | FAILED | CANCELLED, and
    // return their amount and currency so the caller can compare them with what
    // we stored. Do NOT return our expected figures — that would make the
    // comparison in `payment-webhook.service.ts` compare a value with itself and
    // pass unconditionally.
    throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
      message: 'Whish transaction lookup is not implemented yet',
      context: { providerReference: input.providerReference },
    });
  }

  async parseWebhook(input: RawWebhookInput): Promise<ParsedWebhookEvent> {
    if (this.whish.webhookSecret === '') {
      // Fail closed. An unsigned callback is never accepted, and a deployment
      // with no secret cannot tell a real one from a forged one.
      throw new WebhookSignatureError('WHISH_WEBHOOK_SECRET is not configured');
    }

    if (!verifyHmacSha256(input.rawBody, this.whish.webhookSecret, input.headers[WHISH_SIGNATURE_HEADER])) {
      throw new WebhookSignatureError('Whish webhook signature did not verify');
    }

    // TODO(whish): the signature above is verified for real. The field names
    // below are the remaining unknown — they are Whish's payload schema and
    // must be confirmed against a real sandbox callback before this provider is
    // enabled. Until then this method is unreachable in practice, because
    // `createAttempt` refuses to create the transaction a callback would refer
    // to.
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(input.rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new WebhookSignatureError('Whish webhook body was not valid JSON');
    }

    const eventId = body['eventId'] ?? body['id'];
    const reference = body['reference'] ?? body['transactionId'];

    if (typeof eventId !== 'string' || eventId.length === 0) {
      throw new WebhookSignatureError('Whish webhook carried no event id');
    }

    this.logger.warn(
      `Whish webhook parsed with unverified field names — confirm against sandbox (event ${eventId})`,
    );

    return {
      providerEventId: eventId.slice(0, 128),
      eventType: typeof body['type'] === 'string' ? body['type'] : null,
      status: mapWhishStatus(body['status']),
      providerReference: typeof reference === 'string' ? reference : null,
      amountMinor: parseAmount(body['amount'] ?? body['amountMinor']),
      currencyCode: typeof body['currency'] === 'string' ? body['currency'] : null,
    };
  }

  private assertConfigured(action: string): void {
    if (!this.isConfigured) {
      throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
        message:
          `Cannot ${action}: Whish is not configured. ` +
          'Set WHISH_BASE_URL and WHISH_MERCHANT_ID, or use PAYMENT_PROVIDER=mock.',
        context: { provider: this.name, configured: false },
      });
    }
  }
}

/* -------------------------------------------------------------------------- */

/** Whish's own status words, mapped onto ours. Confirmed against docs later. */
function mapWhishStatus(value: unknown): ParsedWebhookEvent['status'] {
  switch (typeof value === 'string' ? value.toUpperCase() : '') {
    case 'PAID':
    case 'SUCCESS':
    case 'SUCCESSFUL':
    case 'CAPTURED':
    case 'COMPLETED':
      return 'PAID';
    case 'FAILED':
    case 'DECLINED':
    case 'ERROR':
      return 'FAILED';
    case 'CANCELLED':
    case 'CANCELED':
    case 'EXPIRED':
    case 'VOIDED':
      return 'CANCELLED';
    default:
      return 'IGNORED';
  }
}

function parseAmount(value: unknown): bigint | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}
