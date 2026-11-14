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

import { randomBytes } from "node:crypto";

export const APP_CONFIG = Symbol("APP_CONFIG");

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
export type DeploymentTopology = "same-site" | "cross-site";

/* -------------------------------------------------------------------------- */
/* Shape                                                                       */
/* -------------------------------------------------------------------------- */

export interface MailConfig {
  transport: "log" | "smtp";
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
  /**
   * `disabled` is the only value production accepts today. See the loader for
   * why, and for why the default differs by environment.
   */
  provider: "disabled" | "mock" | "whish";
  whish: {
    baseUrl: string;
    merchantId: string;
    webhookSecret: string;
    currency: string;
  };
}

export interface WhatsAppConfig {
  appId: string;
  appSecret: string;
  accessToken: string;
  phoneNumberId: string;
  businessAccountId: string;
  graphApiVersion: string;
  webhookVerifyToken: string;
  embeddedSignupConfigId: string;
  tokenEncryptionKey: string;
  signupVerificationEnabled: boolean;
  automationsEnabled: boolean;
  birthdayTemplateName: string;
  membershipExpiryTemplateName: string;
  templateLanguage: string;
}

export interface AppConfig {
  env: "development" | "test" | "production";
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
    sameSite: "lax" | "strict" | "none";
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

  /** Optional credentials; each WhatsApp operation checks only what it needs. */
  whatsapp: WhatsAppConfig;

  /**
   * Cloudinary, where the CMS's images live.
   *
   * Every field is optional, and an unconfigured deployment is a working one:
   * the website still renders, and the CMS still accepts an image URL typed by
   * hand. Only the upload button refuses, by name. See `CloudinaryService`.
   *
   * `apiSecret` is required in production only when the other two are set — a
   * half-configured Cloudinary is the one combination worth refusing at boot,
   * because it fails on the administrator's first upload instead.
   */
  cloudinary: {
    cloudName: string;
    apiKey: string;
    apiSecret: string;
  };

  throttle: { enabled: boolean };
  /** Durable future tasks remain inactive until their execution trigger is selected and verified. */
  automation: { enabled: boolean };
  scheduler: {
    enabled: boolean;
    workerUrl: string;
    syncSecret: string;
    callbackSecret: string;
  };

  /**
   * How many proxies in front of this process are believed when deriving the
   * client address from `X-Forwarded-For`. 0 means "believe none". Never a
   * boolean: `trust proxy: true` believes a header any client can set.
   */
  trustProxyHops: number;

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
    this.name = "ConfigError";
  }
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new ConfigError(
      `Missing required environment variable ${name}. See .env.example.`,
    );
  }
  return value.trim();
}

/** A secret that is only required in production; optional elsewhere. */
function requiredInProduction(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value === "") {
    if (process.env["NODE_ENV"] === "production") {
      throw new ConfigError(
        `${name} must be set in production. Refusing to start with an empty secret.`,
      );
    }
    // Development and test get a random value, so nothing can accidentally
    // depend on a well-known placeholder being present.
    return randomBytes(32).toString("hex");
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
}

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new ConfigError(`${name} must be an integer, got "${raw}".`);
  }
  if (parsed < min || parsed > max) {
    throw new ConfigError(
      `${name} must be between ${min} and ${max}, got ${parsed}.`,
    );
  }
  return parsed;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalised = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalised)) return true;
  if (["false", "0", "no", "off"].includes(normalised)) return false;
  throw new ConfigError(`${name} must be a boolean, got "${raw}".`);
}

function oneOf<T extends string>(
  name: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  // Case-insensitive on input, but always return the canonical spelling from
  // `allowed` — callers compare against values like "USD" and "LBP".
  const match = allowed.find(
    (option) => option.toLowerCase() === raw.toLowerCase(),
  );
  if (match === undefined) {
    throw new ConfigError(
      `${name} must be one of ${allowed.join(", ")}, got "${raw}".`,
    );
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
  const env = oneOf(
    "NODE_ENV",
    ["development", "test", "production"] as const,
    "development",
  );
  const isProduction = env === "production";

  const allowedOrigins = optional(
    "CORS_ALLOWED_ORIGINS",
    "http://127.0.0.1:3000",
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  if (allowedOrigins.includes("*")) {
    // Credentialed CORS with a wildcard is both invalid per spec and unsafe.
    throw new ConfigError(
      "CORS_ALLOWED_ORIGINS must list explicit origins. A wildcard is not permitted " +
        "because this API is called with credentials.",
    );
  }

  const topology = oneOf(
    "DEPLOYMENT_TOPOLOGY",
    ["same-site", "cross-site"] as const,
    "same-site",
  );

  const sameSite: "lax" | "strict" | "none" =
    topology === "cross-site" ? "none" : "lax";
  const cookieSecure = bool("COOKIE_SECURE", isProduction);

  if (topology === "cross-site" && !cookieSecure) {
    throw new ConfigError(
      "DEPLOYMENT_TOPOLOGY=cross-site requires COOKIE_SECURE=true. " +
        "SameSite=None without Secure is rejected by every browser.",
    );
  }
  if (isProduction && !cookieSecure) {
    throw new ConfigError(
      "COOKIE_SECURE must be true in production: session cookies must not travel over plain HTTP.",
    );
  }

  /* ---- Mail ------------------------------------------------------------- */

  /**
   * The transport is an explicit choice in production, and `log` is refused
   * there.
   *
   * `log` prints what would have been emailed — and the only mail this
   * application sends is a password-reset code, which is a live credential for
   * the account it belongs to. Shipping application logs to a third party is
   * ordinary practice, so a code in the log stream is a code in somebody else's
   * system. Refusing rather than warning is deliberate: a deployment that
   * silently sends nothing has a password-reset flow that cannot work, and the
   * operator hears about it from a member who cannot get back in.
   */
  if (isProduction && (process.env["MAIL_TRANSPORT"]?.trim() ?? "") === "") {
    throw new ConfigError(
      "MAIL_TRANSPORT must be set in production. There is no default here: " +
        '"log" would write password-reset codes to the log stream.',
    );
  }

  const mailTransport = oneOf(
    "MAIL_TRANSPORT",
    ["log", "smtp"] as const,
    "log",
  );

  if (isProduction && mailTransport === "log") {
    throw new ConfigError(
      "MAIL_TRANSPORT=log is refused in production: it writes password-reset " +
        "codes to the log stream and delivers nothing. Set MAIL_TRANSPORT=smtp.",
    );
  }

  const smtpHost = optional("SMTP_HOST", "");

  if (mailTransport === "smtp") {
    // Checked at boot rather than at the first send. A transport that cannot
    // deliver is a broken password-reset flow, and nothing discovers that until
    // a member cannot get back into her account.
    if (smtpHost === "") {
      throw new ConfigError("SMTP_HOST must be set when MAIL_TRANSPORT=smtp.");
    }
    if ((process.env["MAIL_FROM"]?.trim() ?? "") === "") {
      throw new ConfigError(
        "MAIL_FROM must be set when MAIL_TRANSPORT=smtp. The built-in default " +
          "uses a .example domain, which no receiving server will accept.",
      );
    }
  }

  /* ---- Payments --------------------------------------------------------- */

  /**
   * The default differs by environment on purpose, because no single value is
   * right for both.
   *
   * Development gets the mock provider: it is what makes the whole payment core
   * — obligations, attempts, idempotency, webhook dedupe, reconciliation —
   * testable with no credentials. Production gets `disabled`, which is a
   * visible, explicit "this deployment takes no online payments" and is the
   * truth until the Whish adapter is implemented and verified against a
   * sandbox. `mock` is refused outright there: it keeps its ledger in memory
   * and redirects the member to a URL that takes no money, so a member would be
   * shown a payment flow that cannot complete.
   */
  const configuredProvider = process.env["PAYMENT_PROVIDER"]?.trim() ?? "";

  const paymentProvider =
    configuredProvider === ""
      ? isProduction
        ? ("disabled" as const)
        : ("mock" as const)
      : oneOf(
          "PAYMENT_PROVIDER",
          ["disabled", "mock", "whish"] as const,
          "mock",
        );

  if (isProduction && paymentProvider === "mock") {
    throw new ConfigError(
      "PAYMENT_PROVIDER=mock is refused in production. The mock provider is a " +
        "development double: its ledger is in memory and its redirect takes no " +
        "money. Use PAYMENT_PROVIDER=disabled until Whish is implemented and " +
        "verified against a sandbox.",
    );
  }

  const whishBaseUrl = optional("WHISH_BASE_URL", "");
  const whishMerchantId = optional("WHISH_MERCHANT_ID", "");

  if (
    paymentProvider === "whish" &&
    (whishBaseUrl === "" || whishMerchantId === "")
  ) {
    throw new ConfigError(
      "PAYMENT_PROVIDER=whish requires WHISH_BASE_URL and WHISH_MERCHANT_ID. " +
        "Without them the deployment starts healthy and fails on the member’s " +
        "first payment attempt instead of at boot.",
    );
  }

  /**
   * Required only when Whish is the selected provider. Demanding it from a
   * deployment that takes no online payments is a boot failure with no purpose,
   * and it teaches an operator to set a credential she does not need.
   */
  const whishWebhookSecret =
    paymentProvider === "whish"
      ? requiredInProduction("WHISH_WEBHOOK_SECRET")
      : optional("WHISH_WEBHOOK_SECRET", "");

  /* ---- Cloudinary ------------------------------------------------------- */

  /**
   * Optional as a set, required as a group.
   *
   * All three empty is a normal state — a deployment that has not bought
   * Cloudinary yet still serves the website. One or two of them set is not: the
   * upload endpoint would be reachable, would fail, and would do so on the
   * administrator's first attempt rather than at boot where somebody can see it.
   * The secret is the one that is never echoed anywhere, so a missing secret is
   * the likeliest half-configuration and the one worth naming precisely.
   */
  const cloudinaryCloudName = optional("CLOUDINARY_CLOUD_NAME", "");
  const cloudinaryApiKey = optional("CLOUDINARY_API_KEY", "");
  const cloudinaryApiSecret = optional("CLOUDINARY_API_SECRET", "");
  const cloudinaryParts = [
    cloudinaryCloudName,
    cloudinaryApiKey,
    cloudinaryApiSecret,
  ].filter((part) => part !== "").length;

  if (cloudinaryParts !== 0 && cloudinaryParts !== 3) {
    throw new ConfigError(
      "CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET must " +
        `either all be set or all be empty; ${cloudinaryParts} of 3 are set. ` +
        "A half-configured Cloudinary fails on the first upload rather than at boot.",
    );
  }

  /* ---- WhatsApp --------------------------------------------------------- */

  // GET callback verification needs only the verify token. Missing outbound
  // credentials or the POST signing secret must not prevent that handshake
  // or stop an otherwise configured application from starting.
  const graphApiVersion = optional("WHATSAPP_GRAPH_API_VERSION", "");
  if (graphApiVersion !== "" && !/^v[1-9]\d*\.\d+$/.test(graphApiVersion)) {
    throw new ConfigError(
      "WHATSAPP_GRAPH_API_VERSION must use the format v<major>.<minor>.",
    );
  }
  const tokenEncryptionKey = optional("WHATSAPP_TOKEN_ENCRYPTION_KEY", "");
  if (
    tokenEncryptionKey &&
    (!/^[A-Za-z0-9+/]{43}=$/.test(tokenEncryptionKey) ||
      Buffer.from(tokenEncryptionKey, "base64").length !== 32)
  ) {
    throw new ConfigError(
      "WHATSAPP_TOKEN_ENCRYPTION_KEY must be a base64 encoded 32-byte key.",
    );
  }

  const schedulerEnabled = bool("AUTOMATION_SCHEDULER_ENABLED", false);
  const schedulerUrl = optional("CLOUDFLARE_SCHEDULER_URL", "");
  const syncSecret = optional("SCHEDULER_SYNC_SECRET", "");
  const callbackSecret = optional("SCHEDULER_CALLBACK_SECRET", "");
  if (schedulerEnabled) {
    let validOrigin = false;
    try {
      const url = new URL(schedulerUrl);
      validOrigin =
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        url.pathname === "/" &&
        (url.protocol === "https:" ||
          (!isProduction &&
            url.protocol === "http:" &&
            url.hostname === "localhost"));
    } catch {
      /* Invalid URLs are rejected without echoing their value. */
    }
    if (!validOrigin)
      throw new ConfigError(
        "CLOUDFLARE_SCHEDULER_URL must be an HTTPS origin (localhost HTTP is allowed outside production).",
      );
    if (
      Buffer.byteLength(syncSecret) < 32 ||
      Buffer.byteLength(callbackSecret) < 32 ||
      syncSecret === callbackSecret
    )
      throw new ConfigError(
        "Scheduler requires two distinct secrets of at least 32 bytes: SCHEDULER_SYNC_SECRET and SCHEDULER_CALLBACK_SECRET.",
      );
  }

  return Object.freeze({
    env,
    isProduction,
    port: int("PORT", 3001, 1, 65_535),
    host: optional("HOST", "::"),
    apiUrl: optional("API_URL", "http://localhost:3001").replace(/\/+$/, ""),
    topology,

    database: {
      url: required("DATABASE_URL"),
      connectionLimit: int("DATABASE_CONNECTION_LIMIT", 15, 1, 200),
      poolTimeoutSeconds: int("DATABASE_POOL_TIMEOUT", 10, 1, 300),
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
      memberName: `${cookieSecure ? "__Host-" : ""}gym_member`,
      adminName: `${cookieSecure ? "__Host-" : ""}gym_admin`,
      member: {
        absoluteMs:
          int("SESSION_MEMBER_ABSOLUTE_DAYS", 30, 1, 365) * MS_PER_DAY,
        idleMs: int("SESSION_MEMBER_IDLE_DAYS", 7, 1, 365) * MS_PER_DAY,
      },
      admin: {
        absoluteMs:
          int("SESSION_ADMIN_ABSOLUTE_HOURS", 8, 1, 720) * MS_PER_HOUR,
        idleMs: int("SESSION_ADMIN_IDLE_MINUTES", 30, 1, 1440) * MS_PER_MINUTE,
      },
    },

    csrf: {
      headerName: optional(
        "CSRF_HEADER_NAME",
        "x-requested-with",
      ).toLowerCase(),
      headerValue: optional("CSRF_HEADER_VALUE", "gym-portal"),
    },

    argon2: {
      memoryKib: int("ARGON2_MEMORY_KIB", 19_456, 4_096, 1_048_576),
      timeCost: int("ARGON2_TIME_COST", 2, 1, 20),
      parallelism: int("ARGON2_PARALLELISM", 1, 1, 16),
    },

    reset: {
      codeTtlMs: int("RESET_CODE_TTL_MINUTES", 15, 1, 1440) * MS_PER_MINUTE,
      maxAttempts: int("RESET_CODE_MAX_ATTEMPTS", 5, 1, 20),
    },

    mail: {
      transport: mailTransport,
      from: optional("MAIL_FROM", "Ladies Gym <no-reply@ladiesgym.example>"),
      smtp: {
        host: smtpHost,
        port: int("SMTP_PORT", 587, 1, 65_535),
        secure: bool("SMTP_SECURE", false),
        user: optional("SMTP_USER", ""),
        password: optional("SMTP_PASSWORD", ""),
      },
    },

    payments: {
      provider: paymentProvider,
      whish: {
        baseUrl: whishBaseUrl,
        merchantId: whishMerchantId,
        webhookSecret: whishWebhookSecret,
        currency: oneOf("WHISH_CURRENCY", ["USD", "LBP"] as const, "LBP"),
      },
    },

    whatsapp: {
      appId: optional("META_APP_ID", ""),
      appSecret: optional("META_APP_SECRET", ""),
      accessToken: optional("WHATSAPP_ACCESS_TOKEN", ""),
      phoneNumberId: optional("WHATSAPP_PHONE_NUMBER_ID", ""),
      businessAccountId: optional("WHATSAPP_BUSINESS_ACCOUNT_ID", ""),
      graphApiVersion,
      webhookVerifyToken: optional("WHATSAPP_WEBHOOK_VERIFY_TOKEN", ""),
      embeddedSignupConfigId: optional(
        "WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID",
        "",
      ),
      tokenEncryptionKey,
      signupVerificationEnabled: bool(
        "WHATSAPP_SIGNUP_VERIFICATION_ENABLED",
        false,
      ),
      automationsEnabled: bool("WHATSAPP_AUTOMATIONS_ENABLED", false),
      birthdayTemplateName: optional("WHATSAPP_BIRTHDAY_TEMPLATE_NAME", ""),
      membershipExpiryTemplateName: optional(
        "WHATSAPP_MEMBERSHIP_EXPIRY_TEMPLATE_NAME",
        "",
      ),
      templateLanguage: optional("WHATSAPP_TEMPLATE_LANGUAGE", ""),
    },

    throttle: { enabled: bool("THROTTLE_ENABLED", true) },
    automation: { enabled: bool("AUTOMATION_TASKS_ENABLED", false) },
    scheduler: {
      enabled: schedulerEnabled,
      workerUrl: schedulerUrl.replace(/\/+$/, ""),
      syncSecret,
      callbackSecret,
    },

    cloudinary: {
      cloudName: cloudinaryCloudName,
      apiKey: cloudinaryApiKey,
      apiSecret: cloudinaryApiSecret,
    },

    /**
     * One hop by default, which is the shape of a single platform router in
     * front of the process. See `configureApp` for why this is a count and not
     * a boolean, and §10 of docs/deployment.md for how to confirm the real
     * number for a deployment.
     */
    trustProxyHops: int("TRUST_PROXY_HOPS", 1, 0, 5),

    frontend: {
      revalidateUrl: optional("FRONTEND_REVALIDATE_URL", ""),
      revalidateSecret: requiredInProduction("FRONTEND_REVALIDATE_SECRET"),
    },
  }) satisfies AppConfig;
}

/** Names that must never appear in a log line, an error or a response. */
const SECRET_PATH_FRAGMENTS = [
  "password",
  "secret",
  "token",
  "webhookSecret",
  "revalidateSecret",
  "url",
  "user",
];

/**
 * A startup banner: confirms what was configured without printing any value
 * that could be a credential. Anything whose key looks secret is replaced.
 */
export function redacted(config: AppConfig): Record<string, unknown> {
  const walk = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((entry) => walk(entry, path));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
          key,
          walk(entry, `${path}.${key}`),
        ]),
      );
    }
    const key = path.split(".").pop() ?? "";
    if (
      SECRET_PATH_FRAGMENTS.some((fragment) =>
        key.toLowerCase().includes(fragment.toLowerCase()),
      )
    ) {
      return value === "" || value === undefined ? "<unset>" : "<redacted>";
    }
    return value;
  };
  return walk(config, "") as Record<string, unknown>;
}
