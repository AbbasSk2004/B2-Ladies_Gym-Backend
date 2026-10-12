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
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import type { AppConfig } from '../config/app-config';
import { createPgAdapter } from './pg-adapter';

/** Anything slower than this is a missing index or an accidental N+1. */
const SLOW_QUERY_MS = 200;

/**
 * How long a job lock stays valid before another instance may steal it.
 *
 * This is the crash recovery mechanism, and it is the reason the lock is a
 * table row rather than a PostgreSQL advisory lock. An advisory lock is held by
 * a *session*; if the process dies the session eventually closes and the lock
 * is released, but if the process merely wedges — or the connection is returned
 * to a pooler that keeps it open — the lock is held indefinitely and the job
 * silently never runs again. A lease expires on its own, so the worst case is
 * one delayed run rather than a permanently dead job.
 *
 * It must comfortably exceed the slowest job, or two instances will overlap.
 */
const JOB_LOCK_LEASE_MS = 5 * 60_000;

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

    /**
     * The connection is handed to the JavaScript driver rather than to the
     * Prisma query engine, which is what allows `engineType = "client"`.
     *
     * Pool sizing therefore moves out of the connection string and into the
     * `pg` Pool options: `connection_limit` / `pool_timeout` are engine-only
     * query parameters that `pg` does not understand. `max` is the same knob as
     * `connectionLimit`, and the pool timeout is converted to milliseconds.
     */
    const adapter = createPgAdapter(config?.database.url, {
      max: poolParams.limit,
      connectionTimeoutMillis: poolParams.timeout * 1000,
    });

    super({
      adapter,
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
   * Run a scheduled job under a durable, database-backed lease.
   *
   * Every job in this system is written to be idempotent, so running one twice
   * is harmless. The lock exists so that a second application instance — or a
   * run that overruns its interval — does not do the same work twice
   * concurrently and produce interleaved writes.
   *
   * Returns null when the lock is already held elsewhere, which callers treat
   * as "another instance is doing this".
   *
   * WHY NOT AN ADVISORY LOCK
   * ------------------------
   * This previously used `pg_try_advisory_lock` / `pg_advisory_unlock`. That is
   * wrong against a transaction-pooled connection, which is what a managed
   * PostgreSQL endpoint gives you (Prisma Postgres pools through PgBouncer in
   * transaction mode):
   *
   *   - A session-level advisory lock belongs to a backend *session*, but the
   *     acquire, the job and the release are three separate statements, so
   *     under transaction pooling each one may be served by a different backend.
   *     The unlock then lands on a session that never held the lock, returns
   *     false, and is discarded — while the lock stays held on the original
   *     session. The job never runs again, and nothing reports a problem.
   *   - Holding one connection for the whole job is not an option either: jobs
   *     send email and call the payment provider, and this codebase's rule is
   *     that no transaction ever wraps a network call.
   *
   * A lease row is acquired and released by single, self-contained statements,
   * so it is correct under any pooling mode. It also self-heals: a process that
   * dies mid-job leaves a row that expires, where an advisory lock could be held
   * indefinitely.
   *
   * The lease must comfortably exceed the slowest job. If it does not, two
   * instances can overlap — which is survivable here precisely because the jobs
   * are idempotent, but it is still the reason the value is generous.
   */
  async withAdvisoryLock<T>(
    lockKey: number,
    fn: () => Promise<T>,
    leaseMs: number = JOB_LOCK_LEASE_MS,
  ): Promise<T | null> {
    /**
     * One statement, so it is atomic under transaction pooling. The ON CONFLICT
     * clause takes over a row only when the existing lease has expired, and
     * `RETURNING` is empty when a live lease is held by someone else — which is
     * the "another instance is doing this" case.
     */
    const holder = randomUUID();
    const acquired = await this.$queryRaw<{ lock_key: number }[]>`
      INSERT INTO job_locks (lock_key, holder, expires_at)
      VALUES (${lockKey}, ${holder}::uuid, now() + make_interval(secs => ${leaseMs / 1000}))
      ON CONFLICT (lock_key) DO UPDATE
        SET holder = EXCLUDED.holder,
            acquired_at = now(),
            expires_at = EXCLUDED.expires_at
        WHERE job_locks.expires_at < now()
      RETURNING lock_key
    `;

    if (acquired.length === 0) return null;

    try {
      return await fn();
    } finally {
      /**
       * Scoped to this holder. If the lease already expired and another
       * instance took it over, this deletes nothing — releasing someone else's
       * lock would be worse than leaving a stale row to expire on its own.
       */
      await this.$executeRaw`
        DELETE FROM job_locks WHERE lock_key = ${lockKey} AND holder = ${holder}::uuid
      `;
    }
  }

  /** Readiness probe. Cheap, and does not touch application tables. */
  async ping(): Promise<void> {
    await this.$queryRaw`SELECT 1`;
  }
}
