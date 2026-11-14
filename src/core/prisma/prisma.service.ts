/**
 * Prisma data access.
 *
 * Prisma 8 has no generated client class to extend, so this service is a thin,
 * injectable façade over the process-wide `db` in `./db`: it re-exports the
 * contract-driven query surfaces (`orm`, `sql`, `raw`) and owns the handful of
 * cross-cutting helpers the application actually depends on — transactions,
 * and the readiness probe.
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

import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { db, pool, type DbClient, type TxContext } from "./db";

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private readonly commitHooks = new WeakMap<
    TxContext,
    Map<string, () => void | Promise<void>>
  >();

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
    const hooks = new Map<string, () => void | Promise<void>>();
    const result = await db.transaction(async (tx) => {
      this.commitHooks.set(tx, hooks);
      try {
        return await fn(tx);
      } finally {
        this.commitHooks.delete(tx);
      }
    });
    // Only reached after COMMIT. A notification failure cannot undo committed business work.
    for (const hook of hooks.values()) {
      try {
        await hook();
      } catch {
        this.logger.error(
          "Post-commit notification failed; external reconciliation will recover",
        );
      }
    }
    return result;
  }

  afterCommit(
    tx: TxContext,
    key: string,
    callback: () => void | Promise<void>,
  ): void {
    const hooks = this.commitHooks.get(tx);
    if (!hooks)
      throw new Error(
        "Post-commit hooks require PrismaService.runInTransaction",
      );
    hooks.set(key, callback);
  }

  /** Readiness probe. Cheap, and does not touch application tables. */
  async ping(): Promise<void> {
    await db
      .runtime()
      .query(
        db.raw.sql`SELECT 1 AS ok`.returnsRow({ ok: "pg/int4@1" }).build(),
      );
  }
}
