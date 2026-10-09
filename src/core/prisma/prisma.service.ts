/**
 * Prisma data access.
 *
 * There is exactly one PrismaClient for the process. Modules inject
 * `PrismaService` and use it directly — Prisma is already a typed data-access
 * layer, and wrapping it in a repository class per entity would add ceremony
 * without adding safety.
 *
 * Repositories are introduced only where the query itself is subtle enough to
 * be worth isolating:
 *   - LockerRepository        (the open-assignment lock)
 *   - PaymentRepository       (guarded transitions and idempotency)
 *   - EnrollmentRepository    (the capacity transaction)
 *   - AuditRepository         (append-only by contract)
 */

import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/app-config';

/** Anything slower than this is a missing index or an accidental N+1. */
const SLOW_QUERY_MS = 200;

/**
 * Pool sizing lives in the connection string for Prisma. It is set here rather
 * than in .env so it cannot drift from the validated config.
 */
function withPoolParams(rawUrl: string, connectionLimit: number, poolTimeoutSeconds: number): string {
  const url = new URL(rawUrl);
  url.searchParams.set('connection_limit', String(connectionLimit));
  url.searchParams.set('pool_timeout', String(poolTimeoutSeconds));
  return url.toString();
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor(config?: AppConfig) {
    const poolParams = config
      ? {
          limit: config.database.connectionLimit,
          timeout: config.database.poolTimeoutSeconds,
        }
      : { limit: 15, timeout: 10 };

    const url = withPoolParams(
      config?.database.url ?? process.env['DATABASE_URL'] ?? '',
      poolParams.limit,
      poolParams.timeout,
    );

    super({
      datasources: { db: { url } },
      log: [
        { emit: 'event', level: 'query' },
        { emit: 'stdout', level: 'warn' },
        { emit: 'stdout', level: 'error' },
      ],
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();

    // Slow-query visibility without a profiler. At this scale anything above
    // the threshold is a missing index or an N+1, and both are obvious from
    // the statement text alone.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this as any).$on('query', (event: { duration: number; query: string }) => {
      if (event.duration >= SLOW_QUERY_MS) {
        this.logger.warn(
          `Slow query ${event.duration}ms: ${event.query.slice(0, 300).replace(/\s+/g, ' ')}`,
        );
      }
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /* ---------------------------------------------------------------------- */
  /* Transaction helpers                                                     */
  /* ---------------------------------------------------------------------- */

  /**
   * The client handed to a transaction callback. Services accept this type so
   * the same method can be called inside or outside a transaction — which is
   * what stops a service from silently opening a second connection and
   * escaping the caller's transaction.
   */
  get client(): Prisma.TransactionClient {
    return this as unknown as Prisma.TransactionClient;
  }

  /**
   * A short interactive transaction.
   *
   * Rule enforced by convention throughout this codebase: no transaction ever
   * contains a network call. Provider requests happen before or after, never
   * inside — a transaction held open across a Whish round trip would serialise
   * every other writer behind one slow HTTP call.
   */
  async runInTransaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { timeoutMs?: number; maxWaitMs?: number; isolationLevel?: Prisma.TransactionIsolationLevel },
  ): Promise<T> {
    return this.$transaction(fn, {
      timeout: options?.timeoutMs ?? 10_000,
      maxWait: options?.maxWaitMs ?? 5_000,
      ...(options?.isolationLevel ? { isolationLevel: options.isolationLevel } : {}),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Job locking                                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * Run a scheduled job under a PostgreSQL advisory lock.
   *
   * Every job in this system is written to be idempotent, so running one twice
   * is harmless. The lock exists so that a second application instance — or a
   * run that overruns its interval — does not do the same work twice
   * concurrently and produce interleaved writes.
   *
   * Returns null when the lock is already held elsewhere, which callers treat
   * as "another instance is doing this".
   */
  async withAdvisoryLock<T>(
    lockKey: number,
    fn: () => Promise<T>,
  ): Promise<T | null> {
    const rows = await this.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(${lockKey}) AS locked
    `;
    if (rows[0]?.locked !== true) return null;

    try {
      return await fn();
    } finally {
      await this.$queryRaw`SELECT pg_advisory_unlock(${lockKey})`;
    }
  }

  /** Readiness probe. Cheap, and does not touch application tables. */
  async ping(): Promise<void> {
    await this.$queryRaw`SELECT 1`;
  }
}
