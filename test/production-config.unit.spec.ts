import { loadConfiguration, type AppConfig } from '../src/core/config/app-config';

/**
 * The production startup guards.
 *
 * Every case here is a misconfiguration that would otherwise be discovered by a
 * member rather than by an operator: a payment flow that cannot complete, a
 * password-reset code written to a log stream, an administrator account with no
 * second factor. `loadConfiguration()` runs once at boot, before the process
 * listens, so refusing to start is the only place these can be caught cheaply.
 *
 * The cases also pin the DEVELOPMENT side of the contract. A guard that fired
 * outside production would break local sign-in and the whole test suite, so
 * "production is strict, development is convenient" is asserted in both
 * directions rather than left to the implementation.
 */
describe('configuration — production startup guards', () => {
  /** Every variable these cases touch, so each can be restored exactly. */
  const MANAGED = [
    'NODE_ENV',
    'DATABASE_URL',
    'API_URL',
    'CORS_ALLOWED_ORIGINS',
    'DEPLOYMENT_TOPOLOGY',
    'COOKIE_SECURE',
    'ADMIN_TOTP_SECRET',
    'MAIL_TRANSPORT',
    'MAIL_FROM',
    'SMTP_HOST',
    'PAYMENT_PROVIDER',
    'WHISH_BASE_URL',
    'WHISH_MERCHANT_ID',
    'WHISH_WEBHOOK_SECRET',
    'FRONTEND_REVALIDATE_URL',
    'FRONTEND_REVALIDATE_SECRET',
    'TRUST_PROXY_HOPS',
  ] as const;

  /**
   * A production environment that satisfies every guard. Each case removes or
   * changes exactly one entry, so a failure names the guard under test rather
   * than an unrelated missing variable.
   */
  const PRODUCTION: Record<string, string> = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://gym:pw@db.example.com:5432/ladies_gym?schema=public',
    API_URL: 'https://api.b2-ladies-gym.com',
    CORS_ALLOWED_ORIGINS: 'https://b2-ladies-gym.com',
    DEPLOYMENT_TOPOLOGY: 'same-site',
    COOKIE_SECURE: 'true',
    ADMIN_TOTP_SECRET: 'JBSWY3DPEHPK3PXP',
    MAIL_TRANSPORT: 'smtp',
    MAIL_FROM: 'Ladies Gym <no-reply@b2-ladies-gym.com>',
    SMTP_HOST: 'smtp.provider.example',
    FRONTEND_REVALIDATE_URL: 'https://b2-ladies-gym.com/api/revalidate',
    FRONTEND_REVALIDATE_SECRET: 'revalidate-secret-value',
  };

  let saved: Map<string, string | undefined>;

  beforeAll(() => {
    saved = new Map(MANAGED.map((key) => [key, process.env[key]]));
  });

  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** Applies exactly the variables given, clearing every other managed one. */
  function environment(values: Record<string, string | undefined>): void {
    for (const key of MANAGED) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) process.env[key] = value;
    }
  }

  function loadProduction(overrides: Record<string, string | undefined> = {}): AppConfig {
    environment({ ...PRODUCTION, ...overrides });
    return loadConfiguration();
  }

  it('accepts a fully-configured production environment', () => {
    const config = loadProduction();

    expect(config.isProduction).toBe(true);
    expect(config.cookies.secure).toBe(true);
    // `same-site` keeps the cookie first-party, which is what makes SameSite=Lax
    // and the __Host- prefix usable.
    expect(config.cookies.sameSite).toBe('lax');
    expect(config.cookies.memberName).toBe('__Host-gym_member');
    expect(config.cookies.adminName).toBe('__Host-gym_admin');
  });

  /* ---- Cookies ---------------------------------------------------------- */

  it('refuses production without secure cookies', () => {
    expect(() => loadProduction({ COOKIE_SECURE: 'false' })).toThrow(/COOKIE_SECURE must be true/);
  });

  it('refuses a cross-site topology without secure cookies', () => {
    // SameSite=None is rejected by every browser without Secure, so a session
    // would silently never be sent.
    expect(() =>
      loadProduction({ DEPLOYMENT_TOPOLOGY: 'cross-site', COOKIE_SECURE: 'false' }),
    ).toThrow(/cross-site requires COOKIE_SECURE=true/);
  });

  it('refuses a wildcard CORS origin', () => {
    expect(() => loadProduction({ CORS_ALLOWED_ORIGINS: '*' })).toThrow(/wildcard is not permitted/);
  });

  /* ---- Mail ------------------------------------------------------------- */

  it('refuses production with no MAIL_TRANSPORT decision', () => {
    expect(() => loadProduction({ MAIL_TRANSPORT: undefined })).toThrow(
      /MAIL_TRANSPORT must be set in production/,
    );
  });

  it('refuses the log transport in production', () => {
    // This is the guard that keeps a password-reset code — a live credential for
    // the account it belongs to — out of the log stream.
    expect(() => loadProduction({ MAIL_TRANSPORT: 'log' })).toThrow(
      /MAIL_TRANSPORT=log is refused in production/,
    );
  });

  it('refuses smtp without a host', () => {
    expect(() => loadProduction({ SMTP_HOST: undefined })).toThrow(
      /SMTP_HOST must be set when MAIL_TRANSPORT=smtp/,
    );
  });

  it('refuses smtp without MAIL_FROM', () => {
    // The built-in default uses a .example domain, which no receiving server
    // accepts — a reset mail that is always rejected is a reset flow that never
    // works.
    expect(() => loadProduction({ MAIL_FROM: undefined })).toThrow(
      /MAIL_FROM must be set when MAIL_TRANSPORT=smtp/,
    );
  });

  /* ---- The administrator's second factor -------------------------------- */

  it('refuses production with no admin second factor', () => {
    expect(() => loadProduction({ ADMIN_TOTP_SECRET: undefined })).toThrow(
      /ADMIN_TOTP_SECRET must be set in production/,
    );
  });

  /* ---- Payments --------------------------------------------------------- */

  it('defaults production to disabled online payments', () => {
    const config = loadProduction({ PAYMENT_PROVIDER: undefined });

    expect(config.payments.provider).toBe('disabled');
    expect(config.payments.whish.webhookSecret).toBe('');
  });

  it('refuses the mock provider in production', () => {
    expect(() => loadProduction({ PAYMENT_PROVIDER: 'mock' })).toThrow(
      /PAYMENT_PROVIDER=mock is refused in production/,
    );
  });

  it('refuses whish without credentials', () => {
    // The failure this prevents is a deployment that boots healthy and fails on
    // a member's first payment attempt.
    expect(() =>
      loadProduction({ PAYMENT_PROVIDER: 'whish', WHISH_WEBHOOK_SECRET: 'secret' }),
    ).toThrow(/PAYMENT_PROVIDER=whish requires WHISH_BASE_URL and WHISH_MERCHANT_ID/);
  });

  it('requires the whish webhook secret only when whish is selected', () => {
    // Disabled is the production default, and demanding a Whish credential from
    // a deployment that takes no online payments teaches an operator to set a
    // secret she does not need.
    expect(() => loadProduction({ PAYMENT_PROVIDER: 'disabled' })).not.toThrow();
    expect(() =>
      loadProduction({
        PAYMENT_PROVIDER: 'whish',
        WHISH_BASE_URL: 'https://whish.example',
        WHISH_MERCHANT_ID: 'merchant-1',
        WHISH_WEBHOOK_SECRET: undefined,
      }),
    ).toThrow(/WHISH_WEBHOOK_SECRET must be set in production/);
  });

  /* ---- Proxy trust ------------------------------------------------------ */

  it('treats the proxy hop count as a number and bounds it', () => {
    expect(loadProduction().trustProxyHops).toBe(1);
    expect(loadProduction({ TRUST_PROXY_HOPS: '0' }).trustProxyHops).toBe(0);
    expect(() => loadProduction({ TRUST_PROXY_HOPS: 'true' })).toThrow(
      /TRUST_PROXY_HOPS must be an integer/,
    );
    // A large count is how a forged X-Forwarded-For entry becomes the client
    // address, so the ceiling is enforced rather than advised.
    expect(() => loadProduction({ TRUST_PROXY_HOPS: '9' })).toThrow(
      /TRUST_PROXY_HOPS must be between 0 and 5/,
    );
  });

  /* ---- Nothing secret is echoed ----------------------------------------- */

  it('never puts a secret value into an error message', () => {
    // A boot failure is printed to a log and pasted into tickets. The message
    // may name the missing variable; it may not quote a credential.
    const secret = 'SUPER-SECRET-REVALIDATE-VALUE';

    let message = '';
    try {
      loadProduction({ FRONTEND_REVALIDATE_SECRET: secret, SMTP_HOST: undefined });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toMatch(/SMTP_HOST/);
    expect(message).not.toContain(secret);
    expect(message).not.toContain('pw@db.example.com');
  });

  /* ---- Development stays usable ----------------------------------------- */

  describe('development and test', () => {
    it('defaults to the mock provider and a log transport', () => {
      environment({ NODE_ENV: 'test', DATABASE_URL: PRODUCTION['DATABASE_URL'] });
      const config = loadConfiguration();

      expect(config.isProduction).toBe(false);
      expect(config.payments.provider).toBe('mock');
      expect(config.mail.transport).toBe('log');
      // A random value here would switch the second factor ON with a secret
      // nobody can produce a code for, locking the developer out.
      expect(config.admin.totpSecret).toBe('');
    });

    it('still refuses a log transport when explicitly asked for smtp without a host', () => {
      environment({
        NODE_ENV: 'development',
        DATABASE_URL: PRODUCTION['DATABASE_URL'],
        MAIL_TRANSPORT: 'smtp',
        MAIL_FROM: PRODUCTION['MAIL_FROM'],
      });

      expect(() => loadConfiguration()).toThrow(/SMTP_HOST must be set/);
    });
  });
});
