/**
 * The PostgreSQL driver adapter.
 *
 * `engineType = "client"` (see prisma/schema.prisma) removes the Rust query
 * engine, so there is no engine to open a connection on its own — every
 * `PrismaClient` must be handed an adapter, or construction fails with
 * "Missing configured driver adapter". That is why this factory exists rather
 * than each caller passing `datasources`, which is the option the engine-based
 * client used and which the client-only engine ignores.
 *
 * Keeping it in one place also keeps the pool sizing consistent: the client,
 * the seed and the integration tests all connect the same way, so a limit
 * discovered in production is reproducible in a test.
 */

import { PrismaPg } from '@prisma/adapter-pg';

/** Matches the validated default in app-config.ts. */
const DEFAULT_POOL_LIMIT = 15;
const DEFAULT_POOL_TIMEOUT_MS = 10_000;

export interface PgPoolOptions {
  /** Maximum connections this process may hold. */
  max?: number;
  /** How long to wait for a free connection before failing. */
  connectionTimeoutMillis?: number;
}

/**
 * Builds an adapter for `connectionString`, falling back to `DATABASE_URL`.
 *
 * A missing URL is left for the driver to report, so the error names the
 * connection problem rather than throwing a bare "DATABASE_URL is not set"
 * from here before the caller has a chance to log its own context.
 */
export function createPgAdapter(
  connectionString?: string,
  pool: PgPoolOptions = {},
): PrismaPg {
  return new PrismaPg({
    connectionString: connectionString ?? process.env['DATABASE_URL'] ?? '',
    max: pool.max ?? DEFAULT_POOL_LIMIT,
    connectionTimeoutMillis: pool.connectionTimeoutMillis ?? DEFAULT_POOL_TIMEOUT_MS,
  });
}
