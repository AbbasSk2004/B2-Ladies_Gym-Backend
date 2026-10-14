/**
 * Environment preflight.
 *
 *   npm run preflight
 *   npm run preflight -- --env-file .env.production.local
 *
 * Answers one question before a deployment: does THIS environment satisfy the
 * configuration contract the application enforces at boot?
 *
 * ─── WHAT IT DOES NOT DO ─────────────────────────────────────────────────────
 *
 * It validates the environment of the process it runs in, and nothing else.
 *
 * Prisma Console environment variables are write-only: the API stores a value
 * and never reads it back, and a CI job has no credential that could. So this
 * script CANNOT confirm what a deployed service was actually given — running it
 * in CI validates CI's environment, not the deployment's. The only check that
 * sees a deployment's real configuration is the deployment itself: the
 * application validates once at boot and refuses to start when something is
 * missing, so a service that answers `/health` has already passed these same
 * checks against its own environment.
 *
 * What this adds is the ability to run them EARLY, against an environment built
 * from a local file, so a missing variable is found before a deploy rather than
 * by a service that will not come up.
 *
 * ─── NO VALUES ARE PRINTED ───────────────────────────────────────────────────
 *
 * Variable NAMES are printed; values never are, not even a prefix or a length.
 * `loadConfiguration()`'s own errors are safe to print for the same reason:
 * every secret is read through a reader that does not echo its input, and the
 * messages that do quote a value belong to non-secret variables such as
 * `SMTP_PORT`.
 */

import { existsSync } from 'node:fs';
import { loadConfiguration, redacted, type AppConfig } from '../src/core/config/app-config';

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

function argValue(flag: string): string | null {
  const withEquals = process.argv.find((argument) => argument.startsWith(`${flag}=`));
  if (withEquals) return withEquals.slice(flag.length + 1);

  const index = process.argv.indexOf(flag);
  if (index !== -1) return process.argv[index + 1] ?? null;

  return null;
}

const envFile = argValue('--env-file');
const showConfig = process.argv.includes('--show-redacted-config');

if (envFile !== null) {
  if (!existsSync(envFile)) {
    console.error(`No such file: ${envFile}`);
    process.exit(1);
  }
  // Existing variables win, exactly as they do for the application: this must
  // not be able to overwrite the environment it is being asked to check.
  process.loadEnvFile(envFile);
  console.log(`Loaded ${envFile} (variables already set in the environment win).`);
}

/* -------------------------------------------------------------------------- */
/* Checks                                                                      */
/* -------------------------------------------------------------------------- */

const targetEnv = process.env['NODE_ENV']?.trim() || 'development';

/**
 * Variables a production deployment must supply, by name.
 *
 * Presence only. A variable holding an empty string or whitespace is reported
 * as absent, because that is what the configuration layer does with it.
 */
const PRODUCTION_REQUIRED = [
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
  'FRONTEND_REVALIDATE_URL',
  'FRONTEND_REVALIDATE_SECRET',
] as const;

/** Required in production only when online payments are actually switched on. */
const PRODUCTION_REQUIRED_WHEN_WHISH = [
  'WHISH_BASE_URL',
  'WHISH_MERCHANT_ID',
  'WHISH_WEBHOOK_SECRET',
] as const;

function isSet(name: string): boolean {
  return (process.env[name]?.trim() ?? '') !== '';
}

console.log(`\nEnvironment preflight — NODE_ENV=${targetEnv}`);
console.log('Values are never printed. Names only.\n');

let failures = 0;

/* 1. The configuration contract, enforced the same way boot enforces it. */

let config: AppConfig | null = null;

try {
  config = loadConfiguration();
  console.log('PASS  loadConfiguration() — the configuration is valid.');
} catch (error) {
  failures += 1;
  console.log('FAIL  loadConfiguration()');
  console.log(`      ${error instanceof Error ? error.message : String(error)}`);
}

/* 2. The names a production deployment is expected to supply. */

if (targetEnv === 'production') {
  const missing = PRODUCTION_REQUIRED.filter((name) => !isSet(name));

  // `WHISH_*` only matter once the provider is switched on.
  const provider = process.env['PAYMENT_PROVIDER']?.trim() ?? 'disabled';
  const whishMissing =
    provider === 'whish'
      ? PRODUCTION_REQUIRED_WHEN_WHISH.filter((name) => !isSet(name))
      : [];

  if (missing.length === 0 && whishMissing.length === 0) {
    console.log('PASS  every production variable this deployment needs is present.');
  } else {
    failures += 1;
    console.log('FAIL  production variables that are missing or empty:');
    for (const name of [...missing, ...whishMissing]) console.log(`      - ${name}`);
  }

  console.log(
    provider === 'whish'
      ? '      PAYMENT_PROVIDER=whish — online payments are switched ON.'
      : `      PAYMENT_PROVIDER=${provider} — online payments are OFF. Desk (cash) payments are unaffected.`,
  );
} else {
  console.log(
    `SKIP  production variable checklist (NODE_ENV is ${targetEnv} — pass --env-file with a production set to run it).`,
  );
}

/* 3. What this cannot check, said plainly rather than left implied. */

console.log(
  '\nNOTE  Prisma Console environment variables are write-only and cannot be read\n' +
    '      back by CI or by this script. This validates the environment it ran in.\n' +
    '      The deployment validates its own environment at boot: a service that\n' +
    '      answers /health has already passed these checks.',
);

if (showConfig && config !== null) {
  // The same redacted banner the application logs at startup.
  console.log(`\nRedacted configuration:\n${JSON.stringify(redacted(config), null, 2)}`);
}

console.log(failures === 0 ? '\nPreflight passed.' : `\nPreflight failed (${failures} check(s)).`);
process.exit(failures === 0 ? 0 : 1);
