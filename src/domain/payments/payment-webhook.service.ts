import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { PrismaService } from '../../core/prisma/prisma.service';
import type { InputJsonValue } from '../../core/prisma/types';
import { asTimestamp, asVarchar } from '../../core/prisma/types';
import { PaymentEvents } from './payment-events';
import {
  WebhookSignatureError,
  compareProviderFigures,
  type ParsedWebhookEvent,
  type PaymentProvider,
  type RawWebhookInput,
} from './payment-provider';
import { PaymentsService } from './payments.service';
import { unverifiedFingerprint } from './webhook-signature';

/** What happened to a callback, for logging and for the HTTP response. */
export type WebhookOutcome =
  | 'settled'
  | 'already_settled'
  | 'duplicate'
  | 'failed'
  | 'unresolved'
  | 'rejected_amount'
  | 'rejected_currency'
  | 'not_payable';

/**
 * Handles provider callbacks.
 *
 * The order of operations below is the whole security model, and every step is
 * load-bearing:
 *
 *   1. verify the signature over the raw bytes   — is this from the provider?
 *   2. dedupe on (provider, providerEventId)     — have we seen this already?
 *   3. load the obligation from OUR database     — what was actually owed?
 *   4. ask the provider what happened (`verify`) — a claim is not proof
 *   5. compare the provider's amount and currency with ours
 *   6. settle and apply business effects in one short transaction
 *
 * Nothing in this file reads an amount, a currency or a "paid" flag from the
 * request. A callback can say anything; it only ever moves a payment to PAID if
 * the signature checks out, the obligation is ours, and the provider's own
 * status lookup agrees with the figures we stored.
 */
@Injectable()
export class PaymentWebhookService {
  private readonly logger = new Logger(PaymentWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly audit: AuditService,
    private readonly events: PaymentEvents,
  ) {}

  async handle(provider: PaymentProvider, input: RawWebhookInput): Promise<{ outcome: WebhookOutcome }> {
    /* ---- 1. Signature, before any business logic and before any DB write -- */

    let event: ParsedWebhookEvent;
    try {
      event = await provider.parseWebhook(input);
    } catch (error) {
      if (error instanceof WebhookSignatureError) {
        await this.recordRejected(provider.name, input.rawBody, error.message);
        throw new AppError(ErrorCode.FORBIDDEN, {
          message: 'Webhook signature verification failed',
          context: { provider: provider.name, reason: error.message },
        });
      }
      throw error;
    }

    /* ---- 2. Resolve the obligation, then dedupe ------------------------- */

    const providerReference = event.providerReference;
    const paymentId = providerReference
      ? await this.payments.findPaymentIdByProviderReference(provider.name, providerReference)
      : null;

    const { id: eventId, duplicate } = await this.payments.recordEvent({
      provider: provider.name,
      providerEventId: event.providerEventId,
      eventType: event.eventType,
      signatureValid: true,
      paymentId,
      status: 'RECEIVED',
      payload: this.safePayload(event, input.rawBody),
    });

    if (duplicate) {
      const recorded = await this.prisma.orm.public.PaymentEvents
        .where({ id: eventId }).select('status').first();
      // An interrupted callback is still open. A provider retry must be able
      // to finish it after verification or its settlement transaction failed.
      if (recorded?.status !== 'RECEIVED') {
        this.logger.debug(`Duplicate ${provider.name} webhook ${event.providerEventId} ignored`);
        return { outcome: 'duplicate' };
      }
    }

    if (!paymentId || !providerReference) {
      // A genuine callback we cannot match to an obligation. This is not an
      // error to the provider — returning non-2xx would make it retry forever —
      // but it must be visible, because it means a reference we never stored.
      await this.closeEvent(eventId, 'IGNORED', 'unknown_reference');
      this.logger.warn(
        `${provider.name} webhook ${event.providerEventId} referenced unknown transaction`,
      );
      return { outcome: 'unresolved' };
    }

    /* ---- 3. The obligation is authoritative ----------------------------- */

    const payment = await this.prisma.orm.public.Payments
      .where({ id: paymentId })
      .select(
        'id',
        'memberId',
        'purpose',
        'status',
        'amountMinor',
        'currencyCode',
        'subscriptionId',
        'enrollmentId',
      )
      .first();
    if (!payment) throw errors.notFound('payment');

    /* ---- Failure and cancellation never settle -------------------------- */

    if (event.status !== 'PAID') {
      await this.prisma.runInTransaction(async (tx) => {
        await this.payments.failFromProvider(tx, {
          paymentId,
          provider: provider.name,
          providerReference,
        });
        await this.payments.markEventProcessed(tx, eventId, 'PROCESSED');
      });
      return { outcome: 'failed' };
    }

    /* ---- 4. Compare the claim with what was owed ------------------------ */

    const mismatch = compareProviderFigures(
      event.amountMinor,
      event.currencyCode,
      payment.amountMinor,
      payment.currencyCode,
    );
    if (mismatch) {
      await this.rejectFigures(eventId, paymentId, provider.name, mismatch, {
        claimedAmount: event.amountMinor?.toString() ?? null,
        claimedCurrency: event.currencyCode,
      });
      return { outcome: mismatch };
    }

    /* ---- 5. A claim is not proof: ask the provider ---------------------- */

    let verified;
    try {
      verified = await provider.verify({
        providerReference,
        expectedAmountMinor: payment.amountMinor,
        expectedCurrencyCode: payment.currencyCode,
      });
    } catch (error) {
      // The provider could not confirm. Leave the event open (RECEIVED, not
      // processed), and answer 503 so the provider
      // delivers again rather than assuming we handled it.
      this.logger.error(
        `Could not verify ${provider.name} transaction ${providerReference}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
        message: 'Payment provider verification unavailable',
        context: { provider: provider.name },
      });
    }

    if (verified.status !== 'PAID') {
      await this.closeEvent(eventId, 'IGNORED', `provider_says_${verified.status.toLowerCase()}`);
      return { outcome: 'unresolved' };
    }

    // The provider's own lookup is compared too — a webhook that claims one
    // amount while the provider's record says another is exactly the case this
    // guards, and it must not settle on either figure.
    const verifiedMismatch = compareProviderFigures(
      verified.amountMinor,
      verified.currencyCode,
      payment.amountMinor,
      payment.currencyCode,
    );
    if (verifiedMismatch) {
      await this.rejectFigures(eventId, paymentId, provider.name, verifiedMismatch, {
        verifiedAmount: verified.amountMinor?.toString() ?? null,
        verifiedCurrency: verified.currencyCode,
      });
      return { outcome: verifiedMismatch };
    }

    /* ---- 6. Settle, in one short transaction ---------------------------- */

    let changed = false;
    try {
      const result = await this.prisma.runInTransaction(async (tx) => {
        const settled = await this.payments.settleFromProvider(tx, {
          paymentId,
          provider: provider.name,
          providerReference,
        });

        if (settled.changed) {
          await this.audit.record(
            {
              action: 'PAYMENT_ONLINE_SETTLED',
              entity: 'PAYMENT',
              entityId: paymentId,
              metadata: {
                provider: provider.name,
                providerReference,
                providerEventId: event.providerEventId,
                amountMinor: payment.amountMinor.toString(),
                currency: payment.currencyCode,
              },
            },
            tx,
          );
        }

        await this.events.emitSettled({
          paymentId,
          purpose: settled.payment.purpose,
          memberId: settled.payment.memberId,
          subscriptionId: settled.payment.subscriptionId,
          enrollmentId: settled.payment.enrollmentId,
          provider: provider.name,
          amountMinor: settled.payment.amountMinor,
          currencyCode: settled.payment.currencyCode,
          settledAt: new Date(),
        }, tx);
        await this.payments.markEventProcessed(tx, eventId, 'PROCESSED');

        return settled;
      });

      changed = result.changed;
    } catch (error) {
      if (error instanceof AppError && error.code === ErrorCode.PAYMENT_NOT_PAYABLE) {
        await this.closeEvent(eventId, 'IGNORED', 'not_payable');
        return { outcome: 'not_payable' };
      }
      throw error;
    }

    if (!changed) {
      // A second, differently-identified callback for an already-settled
      // payment. The dedupe index did not catch it because the provider gave it
      // a new event id; the guarded UPDATE did.
      return { outcome: 'already_settled' };
    }

    this.logger.log(
      `Settled payment ${paymentId} via ${provider.name} (${providerReference})`,
    );

    return { outcome: 'settled' };
  }

  /* ------------------------------------------------------------------ */

  private async rejectFigures(
    eventId: string,
    paymentId: string,
    provider: string,
    outcome: 'rejected_amount' | 'rejected_currency',
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.closeEvent(eventId, 'REJECTED', outcome);

    /**
     * No audit entry.
     *
     * `audit_log` records mutations an actor performed, and this is not one —
     * the obligation is deliberately left untouched. The durable record of a
     * refused settlement is the `payment_events` row just closed as REJECTED,
     * with `signatureValid`, the reason and the payload fingerprint on it. That
     * row is what the admin payment view surfaces, and writing a
     * `PAYMENT_ONLINE_SETTLED` entry here would file a refusal under the action
     * name for a success.
     */
    this.logger.error(
      `Rejected a ${provider} settlement for payment ${paymentId}: ${outcome} ` +
        `(${JSON.stringify(detail)}). The obligation is unchanged.`,
    );
  }

  private async closeEvent(
    eventId: string,
    status: 'PROCESSED' | 'IGNORED' | 'REJECTED',
    reason: string,
  ): Promise<void> {
    await this.prisma.orm.public.PaymentEvents.where({ id: eventId })
      .where((event) => event.status.eq('RECEIVED')).updateAndCount({
      status,
      processedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      rejectionReason: asVarchar<128>(reason.slice(0, 128)),
    });
  }

  /**
   * Records a callback whose signature did not verify.
   *
   * Deliberately no `paymentId`: nothing on an unverified payload can be
   * trusted, including which payment it names. The id is a fingerprint of the
   * raw bytes so a replay collapses onto the same row.
   */
  private async recordRejected(provider: string, rawBody: Buffer, reason: string): Promise<void> {
    await this.payments.recordEvent({
      provider,
      providerEventId: unverifiedFingerprint(rawBody),
      eventType: null,
      signatureValid: false,
      paymentId: null,
      status: 'REJECTED',
      rejectionReason: `signature: ${reason}`.slice(0, 128),
    });

    this.logger.warn(`Rejected an unsigned/invalid ${provider} webhook`);
  }

  /**
   * A safe projection of the callback for the audit trail.
   *
   * The raw body is not stored. `payload` is documented as needing to be free of
   * credentials, and a provider's raw JSON is exactly the sort of blob that
   * carries a token or a card fragment into a table nobody thinks to scrub. The
   * fields below are the ones that matter for reconstruction, and the body hash
   * proves which bytes produced them.
   */
  private safePayload(event: ParsedWebhookEvent, rawBody: Buffer): InputJsonValue {
    return {
      providerEventId: event.providerEventId,
      eventType: event.eventType,
      status: event.status,
      providerReference: event.providerReference,
      amountMinor: event.amountMinor?.toString() ?? null,
      currencyCode: event.currencyCode,
      bodySha256: createHash('sha256').update(rawBody).digest('hex'),
    };
  }
}
