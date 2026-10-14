import { Injectable, Logger } from '@nestjs/common';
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

/**
 * The provider a production deployment runs until Whish is real.
 *
 * It is not a fallback and not a no-op that pretends to work: every method that
 * could move money refuses, loudly and by name. That is the point. The
 * alternative — leaving the mock selected in production — would show a member a
 * payment flow that redirects her to a URL which takes no money and then leaves
 * the payment PENDING forever, which reads as a bug in the gym rather than as a
 * feature that is not switched on.
 *
 * `disabled` is therefore a value an operator chooses and can see in the
 * startup banner (`payments.provider: disabled`), not an accident.
 *
 * The webhook path fails closed as well: with no provider selected there is no
 * secret that could authenticate a callback, so every callback is rejected
 * rather than being parsed on trust. `PaymentsService.initiateOnline` cannot
 * even reach this provider for a payment that is not WHISH-method, and
 * `parseWebhook` is the only route a callback has.
 */
@Injectable()
export class DisabledPaymentProvider implements PaymentProvider {
  readonly name = 'disabled';

  private readonly logger = new Logger(DisabledPaymentProvider.name);

  async createAttempt(_input: CreatePaymentAttemptInput): Promise<CreatePaymentAttemptResult> {
    throw this.refuse('start an online payment');
  }

  async verify(_input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    throw this.refuse('check an online payment');
  }

  async parseWebhook(_input: RawWebhookInput): Promise<ParsedWebhookEvent> {
    // A WebhookSignatureError rather than an AppError: the caller's contract is
    // that this throw means "this did not come from a provider we trust", and
    // the webhook handler answers it with a rejection rather than a retry.
    this.logger.warn('A payment webhook arrived while PAYMENT_PROVIDER=disabled');
    throw new WebhookSignatureError('Online payments are disabled on this deployment');
  }

  private refuse(action: string): AppError {
    return new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
      message:
        `Cannot ${action}: online payments are disabled on this deployment. ` +
        'Desk payments are unaffected.',
      context: { provider: this.name, enabled: false },
    });
  }
}
