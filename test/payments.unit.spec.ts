import {
  WebhookSignatureError,
  compareProviderFigures,
} from '../src/domain/payments/payment-provider';
import {
  MOCK_SIGNATURE_HEADER,
  MockPaymentProvider,
} from '../src/domain/payments/providers/mock-payment.provider';
import {
  signHmacSha256,
  unverifiedFingerprint,
  verifyHmacSha256,
} from '../src/domain/payments/webhook-signature';

const SECRET = 'a'.repeat(64);

function headers(signature?: string | string[]): Record<string, string | string[] | undefined> {
  return signature === undefined ? {} : { [MOCK_SIGNATURE_HEADER]: signature };
}

/* ========================================================================== */
/* Amount and currency comparison                                              */
/* ========================================================================== */

describe('compareProviderFigures', () => {
  it('accepts a provider figure that matches the stored obligation', () => {
    expect(compareProviderFigures(5500n, 'USD', 5500n, 'USD')).toBeNull();
  });

  it('compares currency case-insensitively', () => {
    expect(compareProviderFigures(5500n, 'usd', 5500n, 'USD')).toBeNull();
  });

  it('rejects one minor unit of difference', () => {
    // The whole point: an amount that is "nearly right" is not right.
    expect(compareProviderFigures(5499n, 'USD', 5500n, 'USD')).toBe('rejected_amount');
    expect(compareProviderFigures(5501n, 'USD', 5500n, 'USD')).toBe('rejected_amount');
  });

  it('treats a missing provider amount as a mismatch, not a pass', () => {
    // A provider that did not say what it charged has not told us it charged
    // the right figure.
    expect(compareProviderFigures(null, 'USD', 5500n, 'USD')).toBe('rejected_amount');
  });

  it('rejects a mismatched currency', () => {
    expect(compareProviderFigures(5500n, 'LBP', 5500n, 'USD')).toBe('rejected_currency');
  });

  it('treats a missing provider currency as a mismatch', () => {
    expect(compareProviderFigures(5500n, null, 5500n, 'USD')).toBe('rejected_currency');
  });

  it('handles large exponent-0 amounts exactly', () => {
    // LBP has exponent 0, so real amounts exceed Number.MAX_SAFE_INTEGER's
    // comfortable range. bigint comparison must not go through a float.
    const huge = 9_007_199_254_740_993n;
    expect(compareProviderFigures(huge, 'LBP', huge, 'LBP')).toBeNull();
    expect(compareProviderFigures(huge + 1n, 'LBP', huge, 'LBP')).toBe('rejected_amount');
  });
});

/* ========================================================================== */
/* Signature verification                                                      */
/* ========================================================================== */

describe('verifyHmacSha256', () => {
  const body = Buffer.from(JSON.stringify({ hello: 'world' }), 'utf8');
  const valid = signHmacSha256(body, SECRET);

  it('accepts a correct signature', () => {
    expect(verifyHmacSha256(body, SECRET, valid)).toBe(true);
  });

  it('accepts the conventional sha256= prefix', () => {
    expect(verifyHmacSha256(body, SECRET, `sha256=${valid}`)).toBe(true);
  });

  it('accepts an array header, using the first value', () => {
    expect(verifyHmacSha256(body, SECRET, [valid, 'nonsense'])).toBe(true);
  });

  it('rejects a signature computed with a different secret', () => {
    expect(verifyHmacSha256(body, SECRET, signHmacSha256(body, 'b'.repeat(64)))).toBe(false);
  });

  it('rejects a body that differs by a single byte', () => {
    // This is why the raw bytes are required: a body that re-serialises to
    // different bytes is a different body as far as the signature is concerned.
    const tampered = Buffer.from(JSON.stringify({ hello: 'World' }), 'utf8');
    expect(verifyHmacSha256(tampered, SECRET, valid)).toBe(false);
  });

  it('rejects a missing, empty or non-string signature', () => {
    expect(verifyHmacSha256(body, SECRET, undefined)).toBe(false);
    expect(verifyHmacSha256(body, SECRET, '')).toBe(false);
  });

  it('rejects malformed hex rather than throwing', () => {
    expect(verifyHmacSha256(body, SECRET, 'not-hex-at-all')).toBe(false);
    // Correct length, wrong content.
    expect(verifyHmacSha256(body, SECRET, 'f'.repeat(valid.length))).toBe(false);
  });
});

describe('unverifiedFingerprint', () => {
  it('is stable for the same bytes and differs across bodies', () => {
    const a = Buffer.from('{"a":1}');
    const b = Buffer.from('{"a":2}');
    expect(unverifiedFingerprint(a)).toBe(unverifiedFingerprint(Buffer.from('{"a":1}')));
    expect(unverifiedFingerprint(a)).not.toBe(unverifiedFingerprint(b));
  });

  it('is distinguishable from a provider-supplied event id', () => {
    expect(unverifiedFingerprint(Buffer.from('x'))).toMatch(/^unverified:/);
  });
});

/* ========================================================================== */
/* Mock provider                                                               */
/* ========================================================================== */

describe('MockPaymentProvider', () => {
  let provider: MockPaymentProvider;

  beforeEach(() => {
    provider = new MockPaymentProvider();
  });

  const attemptInput = {
    paymentId: 'payment-1',
    amountMinor: 5500n,
    currencyCode: 'USD',
    returnUrl: 'https://gym.example/portal/return',
  };

  function webhookBody(overrides: Record<string, unknown> = {}) {
    return {
      eventId: 'evt_1',
      type: 'payment.settled',
      reference: 'mock_ref',
      status: 'PAID',
      amountMinor: '5500',
      currency: 'USD',
      ...overrides,
    };
  }

  it('issues a reference and a redirect that carries it', async () => {
    const result = await provider.createAttempt(attemptInput);

    expect(result.providerReference).toMatch(/^mock_/);
    expect(result.redirectUrl).toContain(result.providerReference);
    expect(result.redirectUrl).toContain('gym.example');
  });

  it('reports a reference it never issued as UNKNOWN rather than throwing', async () => {
    const result = await provider.verify({
      providerReference: 'mock_never_issued',
      expectedAmountMinor: 5500n,
      expectedCurrencyCode: 'USD',
    });

    expect(result.status).toBe('UNKNOWN');
  });

  it('reports PENDING until settled, then PAID with the stored figures', async () => {
    const { providerReference } = await provider.createAttempt(attemptInput);

    const before = await provider.verify({
      providerReference,
      expectedAmountMinor: 5500n,
      expectedCurrencyCode: 'USD',
    });
    expect(before.status).toBe('PENDING');

    provider.settle(providerReference);

    const after = await provider.verify({
      providerReference,
      expectedAmountMinor: 5500n,
      expectedCurrencyCode: 'USD',
    });
    expect(after.status).toBe('PAID');
    expect(after.amountMinor).toBe(5500n);
    expect(after.currencyCode).toBe('USD');
  });

  it('does not silently adopt the expected figures when reporting a settlement', async () => {
    // If verify() echoed our own expectation back, the amount comparison in the
    // webhook handler would compare a value with itself and always pass.
    const { providerReference } = await provider.createAttempt(attemptInput);
    provider.settle(providerReference, { amountMinor: 1n, currencyCode: 'LBP' });

    const result = await provider.verify({
      providerReference,
      expectedAmountMinor: 5500n,
      expectedCurrencyCode: 'USD',
    });

    expect(result.amountMinor).toBe(1n);
    expect(result.currencyCode).toBe('LBP');
  });

  it('parses a correctly signed callback', async () => {
    const body = webhookBody();
    const parsed = await provider.parseWebhook({
      rawBody: Buffer.from(JSON.stringify(body), 'utf8'),
      headers: headers(provider.sign(body)),
    });

    expect(parsed).toEqual({
      providerEventId: 'evt_1',
      eventType: 'payment.settled',
      status: 'PAID',
      providerReference: 'mock_ref',
      amountMinor: 5500n,
      currencyCode: 'USD',
    });
  });

  it('refuses a callback signed with the wrong secret', async () => {
    const body = webhookBody();
    await expect(
      provider.parseWebhook({
        rawBody: Buffer.from(JSON.stringify(body), 'utf8'),
        headers: headers('f'.repeat(64)),
      }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it('refuses an unsigned callback', async () => {
    const body = webhookBody();
    await expect(
      provider.parseWebhook({
        rawBody: Buffer.from(JSON.stringify(body), 'utf8'),
        headers: headers(),
      }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it('refuses a correctly signed body that is not usable JSON', async () => {
    const rawBody = Buffer.from('not json', 'utf8');
    await expect(
      provider.parseWebhook({
        rawBody,
        headers: headers(signHmacSha256(rawBody, provider.secret)),
      }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it('refuses a signed callback with no event id', async () => {
    const body = webhookBody({ eventId: undefined });
    await expect(
      provider.parseWebhook({
        rawBody: Buffer.from(JSON.stringify(body), 'utf8'),
        headers: headers(provider.sign(body)),
      }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it('maps an unrecognised provider status to IGNORED, never to PAID', async () => {
    const body = webhookBody({ status: 'SOMETHING_NEW' });
    const parsed = await provider.parseWebhook({
      rawBody: Buffer.from(JSON.stringify(body), 'utf8'),
      headers: headers(provider.sign(body)),
    });

    expect(parsed.status).toBe('IGNORED');
  });

  it('maps known failure statuses explicitly', async () => {
    for (const [providerWord, expected] of [
      ['FAILED', 'FAILED'],
      ['DECLINED', 'FAILED'],
      ['CANCELLED', 'CANCELLED'],
      ['VOIDED', 'CANCELLED'],
    ] as const) {
      const body = webhookBody({ status: providerWord });
      const parsed = await provider.parseWebhook({
        rawBody: Buffer.from(JSON.stringify(body), 'utf8'),
        headers: headers(provider.sign(body)),
      });
      expect(parsed.status).toBe(expected);
    }
  });
});
