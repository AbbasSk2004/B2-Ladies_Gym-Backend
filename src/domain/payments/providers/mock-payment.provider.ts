import { Injectable, Logger } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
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
import { signHmacSha256, verifyHmacSha256 } from '../webhook-signature';

/** The header the mock signs with. Mirrors a real gateway's convention. */
export const MOCK_SIGNATURE_HEADER = 'x-mock-signature';

interface MockTransaction {
  reference: string;
  paymentId: string;
  amountMinor: bigint;
  currencyCode: string;
  status: 'PENDING' | 'PAID' | 'FAILED' | 'CANCELLED';
}

/**
 * A provider that behaves like a real one without leaving the process.
 *
 * This is not a stub that returns "paid" — that would make every test pass for
 * the wrong reason. It keeps a ledger, issues references, answers `verify()`
 * honestly, and verifies a real HMAC signature on webhooks. The payment core
 * built on top of it is therefore exercised end to end: attempts are created,
 * references are stored, signatures are checked, duplicates are rejected.
 *
 * The ledger is in memory, so a restart forgets it. That is acceptable precisely
 * because this provider is for development and tests; a deployment that needs
 * durable transactions uses a real provider.
 */
@Injectable()
export class MockPaymentProvider implements PaymentProvider {
  readonly name = 'mock';

  private readonly logger = new Logger(MockPaymentProvider.name);
  private readonly transactions = new Map<string, MockTransaction>();

  /**
   * Generated per process rather than configured.
   *
   * A well-known placeholder secret is worse than none: it invites a deployment
   * that verifies signatures while anyone can forge them. Tests read this value
   * to sign their own callbacks, which is the only legitimate use.
   */
  private readonly webhookSecret = randomBytes(32).toString('hex');

  /** Test/dev affordance: the secret to sign callbacks with. */
  get secret(): string {
    return this.webhookSecret;
  }

  async createAttempt(input: CreatePaymentAttemptInput): Promise<CreatePaymentAttemptResult> {
    const reference = `mock_${randomUUID().replace(/-/g, '').slice(0, 24)}`;

    this.transactions.set(reference, {
      reference,
      paymentId: input.paymentId,
      amountMinor: input.amountMinor,
      currencyCode: input.currencyCode,
      status: 'PENDING',
    });

    const returnUrl = new URL(input.returnUrl);
    returnUrl.searchParams.set('provider', this.name);
    returnUrl.searchParams.set('reference', reference);

    return {
      providerReference: reference,
      externalId: null,
      redirectUrl: returnUrl.toString(),
      rawStatus: 'PENDING',
    };
  }

  async verify(input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    const transaction = this.transactions.get(input.providerReference);

    if (!transaction) {
      // A reference we never issued. Not an error to retry — an answer.
      return {
        status: 'UNKNOWN',
        providerReference: input.providerReference,
        amountMinor: null,
        currencyCode: null,
      };
    }

    return {
      status: transaction.status,
      providerReference: transaction.reference,
      amountMinor: transaction.amountMinor,
      currencyCode: transaction.currencyCode,
      metadata: { paymentId: transaction.paymentId },
    };
  }

  async parseWebhook(input: RawWebhookInput): Promise<ParsedWebhookEvent> {
    if (!verifyHmacSha256(input.rawBody, this.webhookSecret, input.headers[MOCK_SIGNATURE_HEADER])) {
      throw new WebhookSignatureError('Mock webhook signature did not verify');
    }

    const body = parseJsonObject(input.rawBody);

    return {
      providerEventId: requireString(body, 'eventId'),
      eventType: typeof body['type'] === 'string' ? body['type'] : null,
      status: mapStatus(body['status']),
      providerReference: typeof body['reference'] === 'string' ? body['reference'] : null,
      amountMinor: parseAmount(body['amountMinor']),
      currencyCode: typeof body['currency'] === 'string' ? body['currency'] : null,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Test / development controls                                         */
  /* ------------------------------------------------------------------ */

  /**
   * Marks a transaction settled at the provider, as a real gateway would when
   * the member completes payment. Reconciliation tests use this to create the
   * "provider says PAID, our database says PENDING" state on purpose.
   */
  settle(reference: string, overrides?: { amountMinor?: bigint; currencyCode?: string }): void {
    const transaction = this.transactions.get(reference);
    if (!transaction) throw new Error(`Unknown mock reference ${reference}`);

    transaction.status = 'PAID';
    if (overrides?.amountMinor !== undefined) transaction.amountMinor = overrides.amountMinor;
    if (overrides?.currencyCode !== undefined) transaction.currencyCode = overrides.currencyCode;

    this.logger.debug(`mock transaction ${reference} settled`);
  }

  fail(reference: string): void {
    const transaction = this.transactions.get(reference);
    if (transaction) transaction.status = 'FAILED';
  }

  /** Produces a valid signature for a callback body. */
  sign(body: unknown): string {
    return signHmacSha256(Buffer.from(JSON.stringify(body), 'utf8'), this.webhookSecret);
  }

  /** Forgets every transaction. Called between tests. */
  reset(): void {
    this.transactions.clear();
  }
}

/* -------------------------------------------------------------------------- */

function parseJsonObject(rawBody: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new WebhookSignatureError('Webhook body was not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WebhookSignatureError('Webhook body was not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new WebhookSignatureError(`Webhook field "${key}" is missing or unusable`);
  }
  return value;
}

/**
 * Amounts travel as strings.
 *
 * A JSON number would be parsed as a float64, and a large LBP figure — the
 * currency here has exponent 0 — is exactly the kind of value that loses
 * precision on the way through. Money is never parsed as a float.
 */
function parseAmount(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function mapStatus(value: unknown): ParsedWebhookEvent['status'] {
  switch (value) {
    case 'PAID':
    case 'SUCCESS':
    case 'CAPTURED':
      return 'PAID';
    case 'FAILED':
    case 'DECLINED':
      return 'FAILED';
    case 'CANCELLED':
    case 'VOIDED':
      return 'CANCELLED';
    default:
      return 'IGNORED';
  }
}
