/**
 * Jest setup, loaded before every suite.
 */

import { existsSync, readFileSync } from 'node:fs';

jest.setTimeout(30_000);

/**
 * Minimal .env reader.
 *
 * `process.loadEnvFile` is not used because its interaction with variables the
 * Jest worker already holds is not reliable enough to trust with the one value
 * that decides which database the destructive integration tests run against.
 * Existing variables always win, so a CI-provided DATABASE_URL is respected.
 */
function loadEnv(path: string): void {
  if (!existsSync(path)) return;

  for (const rawLine of readFileSync(path, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;

    const separator = line.indexOf('=');
    if (separator === -1) continue;

    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv('.env');

process.env['NODE_ENV'] = 'test';

const testDatabaseUrl = process.env['TEST_DATABASE_URL'];

if (!testDatabaseUrl) {
  throw new Error(
    'TEST_DATABASE_URL must be set (see .env.example). Integration tests truncate tables; ' +
      'they must never run against the development or production database.',
  );
}

const developmentUrl = process.env['DATABASE_URL'];
if (developmentUrl && testDatabaseUrl === developmentUrl) {
  throw new Error(
    'TEST_DATABASE_URL must differ from DATABASE_URL. The integration suite truncates every ' +
      'table it touches.',
  );
}

// The application reads DATABASE_URL; point it at the disposable database.
process.env['DATABASE_URL'] = testDatabaseUrl;

// Throttling off so a suite making a dozen auth calls is not fighting the
// limiter. Forced rather than defaulted: .env sets THROTTLE_ENABLED=true for
// local development, and a suite that trips the limiter fails for a reason
// unrelated to what it is testing.
// ratelimit.int.spec.ts overrides this before booting its own application.
process.env['THROTTLE_ENABLED'] = 'false';

// Never send real mail from a test.
process.env['MAIL_TRANSPORT'] = 'log';
