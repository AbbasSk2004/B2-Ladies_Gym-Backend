/**
 * Prisma data access.
 *
 * Prisma 8 has no generated client class to extend, so this service is a thin,
 * injectable façade over the process-wide `db` in `./db`: it re-exports the
 * contract-driven query surfaces (`orm`, `sql`, `raw`) and owns the handful of
 * cross-cutting helpers the application actually depends on — transactions,
 * the durable job lease, and the readiness probe.
 *
 * Modules inject `PrismaService` and use it directly — Prisma is already a
 * typed data-access layer, and wrapping it in a repository class per entity
 * would add ceremony without adding safety.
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
import { db, pool, type DbClient, type TxContext } from './db';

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
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  /**
   * The ORM and SQL-builder surfaces, keyed by PostgreSQL schema.
   *
   * Annotated rather than inferred: their inferred types come from inside the
   * runtime package and cannot be named in this class's declaration output
   * (`TS4029`). Anchoring them to `db` keeps the emitted `.d.ts` representable
   * and the types identical.
   */
  readonly orm: typeof db.orm = db.orm;
  readonly sql: typeof db.sql = db.sql;
  readonly raw: typeof db.raw = db.raw;
  readonly enums: typeof db.enums = db.enums;

  /** The execution runtime, for SQL-builder plans and prepared statements. */
  runtime() {
    return db.runtime();
  }

  /**
   * The client handed to a transaction callback. Services accept this type so
   * the same method can be called inside or outside a transaction — which is
   * what stops a service from silently opening a second connection and
   * escaping the caller's transaction.
   */
  get client(): DbClient {
    return db;
  }

  async onModuleInit(): Promise<void> {
    // ORM 8 connects lazily, so without this the first failure would surface on
    // the first request instead of at boot.
    await this.ping();
  }

  async onModuleDestroy(): Promise<void> {
    await db.close();
    // The client owns nothing but the runtime: it was handed a caller-supplied
    // pool, and ORM 8 deliberately does not close one it did not create.
    if (!pool.ended) await pool.end();
  }

  /* ---------------------------------------------------------------------- */
  /* Transaction helpers                                                     */
  /* ---------------------------------------------------------------------- */

  /**
   * A short interactive transaction.
   *
   * Rule enforced by convention throughout this codebase: no transaction ever
   * contains a network call. Provider requests happen before or after, never
   * inside — a transaction held open across a Whish round trip would serialise
   * every other writer behind one slow HTTP call.
   */
  async runInTransaction<T>(fn: (tx: TxContext) => Promise<T>): Promise<T> {
    return db.transaction(fn);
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
   * PostgreSQL endpoint gives you:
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
   * dies mid-job leaves a row that expires, where an advisory lock could be
   * held indefinitely.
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
    const acquired = await db.runtime().query(
      db.raw.sql`
        INSERT INTO job_locks (lock_key, holder, expires_at)
        VALUES (${lockKey}, ${holder}::uuid, now() + make_interval(secs => ${leaseMs / 1000}))
        ON CONFLICT (lock_key) DO UPDATE
          SET holder = EXCLUDED.holder,
              acquired_at = now(),
              expires_at = EXCLUDED.expires_at
          WHERE job_locks.expires_at < now()
        RETURNING lock_key
      `
        .returnsRow({ lock_key: 'pg/int4@1' })
        .build(),
    );

    if (acquired.length === 0) return null;

    try {
      return await fn();
    } finally {
      /**
       * Scoped to this holder. If the lease already expired and another
       * instance took it over, this deletes nothing — releasing someone else's
       * lock would be worse than leaving a stale row to expire on its own.
       */
      await db.runtime().execute(
        db.raw.sql`
          DELETE FROM job_locks WHERE lock_key = ${lockKey} AND holder = ${holder}::uuid
        `
          .affectedCount()
          .build(),
      );
    }
  }

  /** Readiness probe. Cheap, and does not touch application tables. */
  async ping(): Promise<void> {
    await db.runtime().query(db.raw.sql`SELECT 1 AS ok`.returnsRow({ ok: 'pg/int4@1' }).build());
  }
}
