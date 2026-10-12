/**
 * Application configuration.
 *
 * Every environment variable is read exactly once, here, and validated. The
 * rest of the codebase receives a frozen typed object and never touches
 * `process.env` — which means a missing or malformed variable fails at boot
 * with a precise message rather than at 11pm inside a request.
 *
 * No secret in this file is every logged or returned: `redacted()` exists so a
 * startup banner can show what was configured without showing the values.
 */

import { randomBytes } from 'node:crypto';

export const APP_CONFIG = Symbol('APP_CONFIG');

/**
 * How the frontend and this API are deployed relative to each other.
 *
 * This is the SINGLE decision that governs cookie and CORS behaviour. Nothing
 * else in the codebase inspects SameSite, cookie domain or CORS mode directly —
 * they all read the derived `cookies` / `cors` values below. Changing topology
 * is therefore one environment variable, not a hunt through the auth layer.
 *
 *   same-site  — the frontend and API share a registrable domain
 *                (gym.example + api.gym.example). The cookie is first-party and
 *                SameSite=Lax works, so no CSRF token dance and no
 *                credentialed-CORS complexity. This is the recommended shape.
 *
 *   cross-site — the API lives on an unrelated domain. The cookie must be
 *                SameSite=None; Secure, which re-opens CSRF for every
 *                state-changing route and is materially harder to get right.
 *                Prefer a BFF route in the frontend over this.
 */
export type DeploymentTopology = 'same-site' | 'cross-site';

/* -------------------------------------------------------------------------- */
/* Shape                                                                       */
/* -------------------------------------------------------------------------- */

export interface MailConfig {
  transport: 'log' | 'smtp';
  from: string;
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    password: string;
  };
}

export interface PaymentConfig {
  provider: 'mock' | 'whish';
  whish: {
    baseUrl: string;
    merchantId: string;
    webhookSecret: string;
    currency: string;
  };
}

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  isProduction: boolean;
  port: number;
  /** Address to bind. `::` is dual-stack; use `0.0.0.0` behind a port-forwarding host. */
  host: string;
  apiUrl: string;
  topology: DeploymentTopology;

  database: {
    url: string;
    connectionLimit: number;
    poolTimeoutSeconds: number;
  };

  cors: {
    allowedOrigins: string[];
  };

  cookies: {
    secure: boolean;
    sameSite: 'lax' | 'strict' | 'none';
    /** Distinct names per audience, so a member cookie is never read as admin. */
    memberName: string;
    adminName: string;
    member: { absoluteMs: number; idleMs: number };
    admin: { absoluteMs: number; idleMs: number };
  };

  csrf: {
    headerName: string;
    headerValue: string;
  };

  argon2: {
    memoryKib: number;
    timeCost: number;
    parallelism: number;
  };

  reset: {
    codeTtlMs: number;
    maxAttempts: number;
  };

  mail: MailConfig;
  payments: PaymentConfig;

  throttle: { enabled: boolean };
  jobs: { enabled: boolean };

  frontend: {
    revalidateUrl: string;
    revalidateSecret: string;
  };
}

/* -------------------------------------------------------------------------- */
/* Primitive readers                                                           */
/* -------------------------------------------------------------------------- */

class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    throw new ConfigError(
      `Missing required environment variable ${name}. See .env.example.`,
    );
  }
  return value.trim();
}

/** A secret that is only required in production; optional elsewhere. */
function requiredInProduction(name: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (value === '') {
    if (process.env['NODE_ENV'] === 'production') {
      throw new ConfigError(
        `${name} must be set in production. Refusing to start with an empty secret.`,
      );
    }
    // Development and test get a random value, so nothing can accidentally
    // depend on a well-known placeholder being present.
    return randomBytes(32).toString('hex');
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new ConfigError(`${name} must be an integer, got "${raw}".`);
  }
  if (parsed < min || parsed > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max}, got ${parsed}.`);
  }
  return parsed;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const normalised = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalised)) return true;
  if (['false', '0', 'no', 'off'].includes(normalised)) return false;
  throw new ConfigError(`${name} must be a boolean, got "${raw}".`);
}

function oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  // Case-insensitive on input, but always return the canonical spelling from
  // `allowed` — callers compare against values like "USD" and "LBP".
  const match = allowed.find((option) => option.toLowerCase() === raw.toLowerCase());
  if (match === undefined) {
    throw new ConfigError(`${name} must be one of ${allowed.join(', ')}, got "${raw}".`);
  }
  return match;
}

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/* -------------------------------------------------------------------------- */
/* Loader                                                                      */
/* -------------------------------------------------------------------------- */

export function loadConfiguration(): AppConfig {
  const env = oneOf('NODE_ENV', ['development', 'test', 'production'] as const, 'development');
  const isProduction = env === 'production';

  const allowedOrigins = optional('CORS_ALLOWED_ORIGINS', 'http://127.0.0.1:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  if (allowedOrigins.includes('*')) {
    // Credentialed CORS with a wildcard is both invalid per spec and unsafe.
    throw new ConfigError(
      'CORS_ALLOWED_ORIGINS must list explicit origins. A wildcard is not permitted ' +
        'because this API is called with credentials.',
    );
  }

  const topology = oneOf(
    'DEPLOYMENT_TOPOLOGY',
    ['same-site', 'cross-site'] as const,
    'same-site',
  );

  const sameSite: 'lax' | 'strict' | 'none' = topology === 'cross-site' ? 'none' : 'lax';
  const cookieSecure = bool('COOKIE_SECURE', isProduction);

  if (topology === 'cross-site' && !cookieSecure) {
    throw new ConfigError(
      'DEPLOYMENT_TOPOLOGY=cross-site requires COOKIE_SECURE=true. ' +
        'SameSite=None without Secure is rejected by every browser.',
    );
  }
  if (isProduction && !cookieSecure) {
    throw new ConfigError(
      'COOKIE_SECURE must be true in production: session cookies must not travel over plain HTTP.',
    );
  }

  const mailTransport = oneOf('MAIL_TRANSPORT', ['log', 'smtp'] as const, 'log');

  return Object.freeze({
    env,
    isProduction,
    port: int('PORT', 3001, 1, 65_535),
    host: optional('HOST', '::'),
    apiUrl: optional('API_URL', 'http://localhost:3001').replace(/\/+$/, ''),
    topology,

    database: {
      url: required('DATABASE_URL'),
      connectionLimit: int('DATABASE_CONNECTION_LIMIT', 15, 1, 200),
      poolTimeoutSeconds: int('DATABASE_POOL_TIMEOUT', 10, 1, 300),
    },

    cors: { allowedOrigins },

    cookies: {
      secure: cookieSecure,
      sameSite,
      // The `__Host-` prefix is only valid on a Secure cookie — browsers (and
      // curl) silently drop a `__Host-` cookie that lacks the Secure attribute,
      // which would mean no session at all over plain HTTP. The prefix is
      // therefore applied only when the cookie is actually secure, so local
      // development over http:// still works.
      memberName: `${cookieSecure ? '__Host-' : ''}gym_member`,
      adminName: `${cookieSecure ? '__Host-' : ''}gym_admin`,
      member: {
        absoluteMs: int('SESSION_MEMBER_ABSOLUTE_DAYS', 30, 1, 365) * MS_PER_DAY,
        idleMs: int('SESSION_MEMBER_IDLE_DAYS', 7, 1, 365) * MS_PER_DAY,
      },
      admin: {
        absoluteMs: int('SESSION_ADMIN_ABSOLUTE_HOURS', 8, 1, 720) * MS_PER_HOUR,
        idleMs: int('SESSION_ADMIN_IDLE_MINUTES', 30, 1, 1440) * MS_PER_MINUTE,
      },
    },

    csrf: {
      headerName: optional('CSRF_HEADER_NAME', 'x-requested-with').toLowerCase(),
      headerValue: optional('CSRF_HEADER_VALUE', 'gym-portal'),
    },

    argon2: {
      memoryKib: int('ARGON2_MEMORY_KIB', 19_456, 4_096, 1_048_576),
      timeCost: int('ARGON2_TIME_COST', 2, 1, 20),
      parallelism: int('ARGON2_PARALLELISM', 1, 1, 16),
    },

    reset: {
      codeTtlMs: int('RESET_CODE_TTL_MINUTES', 15, 1, 1440) * MS_PER_MINUTE,
      maxAttempts: int('RESET_CODE_MAX_ATTEMPTS', 5, 1, 20),
    },

    mail: {
      transport: mailTransport,
      from: optional('MAIL_FROM', 'Ladies Gym <no-reply@ladiesgym.example>'),
      smtp: {
        host: optional('SMTP_HOST', ''),
        port: int('SMTP_PORT', 587, 1, 65_535),
        secure: bool('SMTP_SECURE', false),
        user: optional('SMTP_USER', ''),
        password: optional('SMTP_PASSWORD', ''),
      },
    },

    payments: {
      provider: oneOf('PAYMENT_PROVIDER', ['mock', 'whish'] as const, 'mock'),
      whish: {
        baseUrl: optional('WHISH_BASE_URL', ''),
        merchantId: optional('WHISH_MERCHANT_ID', ''),
        webhookSecret: requiredInProduction('WHISH_WEBHOOK_SECRET'),
        currency: oneOf('WHISH_CURRENCY', ['USD', 'LBP'] as const, 'LBP'),
      },
    },

    throttle: { enabled: bool('THROTTLE_ENABLED', true) },
    jobs: { enabled: bool('JOBS_ENABLED', true) },

    frontend: {
      revalidateUrl: optional('FRONTEND_REVALIDATE_URL', ''),
      revalidateSecret: requiredInProduction('FRONTEND_REVALIDATE_SECRET'),
    },
  }) satisfies AppConfig;
}

/** Names that must never appear in a log line, an error or a response. */
const SECRET_PATH_FRAGMENTS = [
  'password',
  'secret',
  'token',
  'webhookSecret',
  'revalidateSecret',
  'url',
  'user',
];

/**
 * A startup banner: confirms what was configured without printing any value
 * that could be a credential. Anything whose key looks secret is replaced.
 */
export function redacted(config: AppConfig): Record<string, unknown> {
  const walk = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((entry) => walk(entry, path));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
          key,
          walk(entry, `${path}.${key}`),
        ]),
      );
    }
    const key = path.split('.').pop() ?? '';
    if (SECRET_PATH_FRAGMENTS.some((fragment) => key.toLowerCase().includes(fragment.toLowerCase()))) {
      return value === '' || value === undefined ? '<unset>' : '<redacted>';
    }
    return value;
  };
  return walk(config, '') as Record<string, unknown>;
}
