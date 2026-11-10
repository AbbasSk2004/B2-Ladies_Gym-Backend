/**
 * Jest setup, loaded before every suite.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { jest } from "@jest/globals";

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

  for (const rawLine of readFileSync(path, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;

    const separator = line.indexOf("=");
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

loadEnv(".env");

process.env["NODE_ENV"] = "test";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];

if (!testDatabaseUrl) {
  throw new Error(
    "TEST_DATABASE_URL must be set (see .env.example). Integration tests truncate tables; " +
      "they must never run against the development or production database.",
  );
}

const developmentUrl = process.env["DATABASE_URL"];
const testDestination = new URL(testDatabaseUrl);
if (
  !["postgres:", "postgresql:"].includes(testDestination.protocol) ||
  testDestination.hostname !== "localhost" ||
  decodeURIComponent(testDestination.pathname) !== "/ladies_gym_test"
) {
  throw new Error(
    "Tests require the disposable localhost ladies_gym_test database. Remote targets are refused.",
  );
}
if (developmentUrl && testDatabaseUrl === developmentUrl) {
  throw new Error(
    "TEST_DATABASE_URL must differ from DATABASE_URL. The integration suite truncates every " +
      "table it touches.",
  );
}

// The application reads DATABASE_URL; point it at the disposable database.
process.env["DATABASE_URL"] = testDatabaseUrl;

// Throttling off so a suite making a dozen auth calls is not fighting the
// limiter. Forced rather than defaulted: .env sets THROTTLE_ENABLED=true for
// local development, and a suite that trips the limiter fails for a reason
// unrelated to what it is testing.
// ratelimit.int.spec.ts overrides this before booting its own application.
process.env["THROTTLE_ENABLED"] = "false";

// Never send real mail from a test.
process.env["MAIL_TRANSPORT"] = "log";

// Suites invoke jobs explicitly. Wall-clock cron callbacks must not mutate
// fixtures while assertions run or while another suite truncates the database.
process.env["JOBS_ENABLED"] = "false";

/**
 * The CommonJS globals the production sources still use.
 *
 * Jest's ESM runtime gives a module no `require` and no `module` — they exist
 * only inside the CommonJS wrapper Jest builds for CJS files. Three production
 * modules use them, and none of them may change for the test runner:
 *
 *   - `src/core/auth/password.ts` pulls `randomInt` in with
 *     `require('node:crypto')`.
 *   - `prisma/seed.ts` and `prisma/content-bootstrap.ts` load the database
 *     client with `require(...)` rather than `import`, so the `pg.Pool` is not
 *     built before `.env` has been read (see the comment above that line).
 *   - `src/main.ts` guards its bootstrap with `require.main === module`.
 *
 * Node's own `require` is the faithful stand-in: it is exactly what those
 * modules get outside Jest (`npm run db:seed` is `tsx prisma/seed.ts`, i.e. a
 * CommonJS require). `tsx/cjs` is registered so a relative require still
 * resolves when the target is TypeScript, and a relative specifier is resolved
 * against the calling module — the rule CommonJS itself uses — so no path is
 * special-cased here. `module` exists only so `require.main === module` can be
 * evaluated; it is never the main module, so `main.ts` does not self-start.
 */
const nodeModule = (
  process as unknown as {
    getBuiltinModule?: (id: string) => typeof import("node:module");
  }
).getBuiltinModule?.("module");

if (nodeModule) {
  const requireFrom = nodeModule.createRequire(
    resolve(process.cwd(), "package.json"),
  );

  // Teaches the CommonJS loader to transpile TypeScript, so `require` of a
  // `.ts` module behaves as it does under `tsx` in development.
  requireFrom("tsx/cjs");

  /** The file that called `require`, read from the call stack. */
  const callerFile = (): string | undefined => {
    const previous = Error.prepareStackTrace;
    Error.prepareStackTrace = (_error, frames) => frames;
    const frames = new Error().stack as unknown as NodeJS.CallSite[];
    Error.prepareStackTrace = previous;
    return frames[2]?.getFileName() ?? undefined;
  };

  const shimRequire = (specifier: string): unknown => {
    if (!specifier.startsWith(".") && !isAbsolute(specifier)) {
      return requireFrom(specifier);
    }

    const from = callerFile();
    const absolute =
      from === undefined
        ? resolve(process.cwd(), specifier)
        : resolve(dirname(from), specifier);

    return requireFrom(absolute);
  };

  Object.assign(globalThis, { require: shimRequire, module: { exports: {} } });
}

/**
 * `structuredClone`, evaluated in the test realm.
 *
 * Jest runs every module inside a V8 context of its own, but copies Node's
 * non-intrinsic globals into that context — `structuredClone` is the host
 * realm's function, so the objects it returns belong to the host realm. The
 * ORM 8 runtime identifies a plain record by
 * `Object.getPrototypeOf(value) === Object.prototype`, which a host-realm
 * object fails, and its own enum accessor and frozen codec ref both clone with
 * `structuredClone`. The visible symptom is an enum write failing with
 * `pg/enum: typeName must be a string (was missing)`: the column's parameters
 * are cloned, fail the plain-record test, and are dropped.
 *
 * Cloning here instead keeps the whole object graph in one realm, which is the
 * state the application has in production. The implementations match
 * `structuredClone` for the value kinds a contract carries.
 */
function cloneInRealm<T>(value: T, seen: Map<object, unknown>): T {
  if (value === null || typeof value !== "object") return value;

  const alreadyCloned = seen.get(value);
  if (alreadyCloned !== undefined) return alreadyCloned as T;

  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (value instanceof RegExp)
    return new RegExp(value.source, value.flags) as T;
  if (value instanceof ArrayBuffer) return value.slice(0) as T;
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView & { length?: number };
    const buffer = cloneInRealm(view.buffer as ArrayBuffer, seen);
    const TypedArrayView = value.constructor as new (
      buffer: ArrayBuffer,
      byteOffset: number,
      length?: number,
    ) => T;
    return new TypedArrayView(buffer, view.byteOffset, view.length);
  }

  if (value instanceof Map) {
    const clone = new Map();
    seen.set(value, clone);
    for (const [key, item] of value)
      clone.set(cloneInRealm(key, seen), cloneInRealm(item, seen));
    return clone as T;
  }

  if (value instanceof Set) {
    const clone = new Set();
    seen.set(value, clone);
    for (const item of value) clone.add(cloneInRealm(item, seen));
    return clone as T;
  }

  if (Array.isArray(value)) {
    const clone: unknown[] = [];
    seen.set(value, clone);
    for (const item of value) clone.push(cloneInRealm(item, seen));
    return clone as T;
  }

  const clone: Record<string, unknown> = {};
  seen.set(value, clone);
  for (const key of Object.keys(value)) {
    clone[key] = cloneInRealm((value as Record<string, unknown>)[key], seen);
  }
  return clone as T;
}

Object.assign(globalThis, {
  structuredClone: <T>(value: T): T => cloneInRealm(value, new Map()),
});
