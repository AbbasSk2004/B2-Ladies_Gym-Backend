import type { PaymentMethod } from '../../generated/prisma/client';

/**
 * The contract every payment provider implements.
 *
 * The application is written against this interface, never against Whish. That
 * is what lets the whole payment core — obligations, attempts, idempotency,
 * webhook dedupe, settling, reconciliation — be built and tested against
 * `MockPaymentProvider` before a single real credential exists.
 *
 * Note what is deliberately NOT here: there is no `settle()`, no `approve()`,
 * no `markPaid()`. The application never asks a provider to declare money
 * received, and no caller can tell the backend to settle. The only two ways a
 * payment becomes PAID are `verify()` returning an authoritative PAID, and a
 * signature-verified webhook. Both are provider-initiated statements about a
 * fact that already happened elsewhere.
 */
export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

/** Which methods this application treats as provider-backed (online). */
export const ONLINE_METHODS: readonly PaymentMethod[] = ['WHISH'] as const;

export interface CreatePaymentAttemptInput {
  /** Our durable obligation id. Sent so the provider can echo it back. */
  paymentId: string;
  /**
   * Both figures come from the stored obligation row — never from a request
   * body and never from the browser. See `payments.service.ts`.
   */
  amountMinor: bigint;
  currencyCode: string;
  /** Where the provider should send the member once she is done. */
  returnUrl: string;
  /** Forwarded so the provider can dedupe its own side of a retry. */
  idempotencyKey?: string | null;
}

export interface CreatePaymentAttemptResult {
  /** The provider's reference for this attempt. Stored, and unique. */
  providerReference: string;
  /** A second, provider-specific id when the provider has two concepts. */
  externalId: string | null;
  /** Where to send the browser. Null when no redirect is involved. */
  redirectUrl: string | null;
  /** The provider's own word for the state, recorded for diagnosis only. */
  rawStatus: string;
}

export interface VerifyPaymentInput {
  providerReference: string;
  /** Our stored figures, so the provider's answer can be checked against them. */
  expectedAmountMinor: bigint;
  expectedCurrencyCode: string;
}

/**
 * The provider's authoritative answer about a transaction.
 *
 * `amountMinor` and `currencyCode` are what the PROVIDER says, so the caller can
 * compare them with what we stored. They are never written to the payment.
 */
export interface VerifyPaymentResult {
  status: 'PAID' | 'PENDING' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
  providerReference: string;
  amountMinor: bigint | null;
  currencyCode: string | null;
  /** Safe diagnostics only — never card data, tokens or credentials. */
  metadata?: Record<string, unknown>;
}

export interface RawWebhookInput {
  /**
   * The exact bytes received.
   *
   * A signature is computed over bytes. Re-serialising a parsed object produces
   * different bytes (key order, spacing, number formatting), so the parsed body
   * cannot be used to check a signature — which is why `main.ts` enables
   * `rawBody` and why `@SkipCsrf()` is safe on this route.
   */
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
}

export interface ParsedWebhookEvent {
  /**
   * The provider's id for this event. UNIQUE(provider, providerEventId) is what
   * makes a replayed webhook harmless, so a provider that cannot supply a stable
   * one must have a fingerprint derived for it instead.
   */
  providerEventId: string;
  eventType: string | null;
  status: 'PAID' | 'FAILED' | 'CANCELLED' | 'IGNORED';
  providerReference: string | null;
  /** What the provider claims. Compared against the stored obligation. */
  amountMinor: bigint | null;
  currencyCode: string | null;
}

/**
 * Thrown when a webhook's signature does not verify.
 *
 * Distinct from every other provider failure because the correct response is
 * not "retry later" — it is "this did not come from the provider", and it must
 * be rejected before any business logic runs.
 */
export class WebhookSignatureError extends Error {
  constructor(message = 'Webhook signature verification failed') {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

/** Why a provider's figures were refused, or null when they agree. */
export type FigureMismatch = 'rejected_amount' | 'rejected_currency' | null;

/**
 * Compares a provider's figures with the stored obligation.
 *
 * This is the comparison the whole online path turns on, so it lives in exactly
 * one place: the webhook handler and the reconciliation sweep both call it, and
 * neither can drift into a laxer check than the other.
 *
 * Both provider figures must be present. A provider that omits the amount has
 * not told us it charged the right one, so absence is a mismatch — not a pass.
 */
export function compareProviderFigures(
  providerAmount: bigint | null,
  providerCurrency: string | null,
  storedAmount: bigint,
  storedCurrency: string,
): FigureMismatch {
  if (providerAmount === null || providerAmount !== storedAmount) return 'rejected_amount';
  if (providerCurrency === null || providerCurrency.toUpperCase() !== storedCurrency.toUpperCase()) {
    return 'rejected_currency';
  }
  return null;
}

export interface PaymentProvider {
  /** Matches `Payment.provider` and `PaymentEvent.provider` in the database. */
  readonly name: string;

  /**
   * Starts a trip to the provider. Called with NO database transaction open —
   * a transaction held across a provider round trip would serialise every other
   * writer behind one slow HTTP call (spec §79).
   */
  createAttempt(input: CreatePaymentAttemptInput): Promise<CreatePaymentAttemptResult>;

  /**
   * Asks the provider what actually happened to a transaction.
   *
   * This is the authoritative source used both by webhook handling (to confirm
   * a claim) and by reconciliation (to discover a payment the provider settled
   * while our database still says PENDING).
   */
  verify(input: VerifyPaymentInput): Promise<VerifyPaymentResult>;

  /**
   * Verifies the signature and parses a callback.
   *
   * MUST throw `WebhookSignatureError` when the signature does not verify, and
   * MUST NOT return a parsed event in that case.
   */
  parseWebhook(input: RawWebhookInput): Promise<ParsedWebhookEvent>;
}
