/**
 * The Prisma 8 database client.
 *
 * Prisma 8 replaces the generated `PrismaClient` with a contract-driven
 * runtime: `contract.json` + `contract.d.ts` (both emitted by
 * `prisma contract emit`, neither hand-edited) describe the data model, and
 * the runtime reads them to build the typed `db.orm` / `db.sql` surfaces.
 *
 * There is exactly one client for the process. Modules inject `PrismaService`
 * and use it directly — Prisma is already a typed data-access layer, and
 * wrapping it in a repository class per entity would add ceremony without
 * adding safety.
 *
 * ─── WHY ONE MODULE-LEVEL SINGLETON ──────────────────────────────────────────
 *
 * The factory connects lazily — `db.orm` / `db.sql` exist immediately, and the
 * pool opens its first connection on the first query — so this is safe to load
 * before the environment is ready. It must NOT be constructed per request:
 * `db.close()` is scoped to the client, so a client built inside a handler
 * would tear down its pool after every request.
 *
 * ─── WHY THE POOL IS OURS ────────────────────────────────────────────────────
 *
 * ORM 8 exposes only `connectionTimeoutMillis` / `idleTimeoutMillis` through
 * `poolOptions`; the connection ceiling has no config field. That ceiling is
 * `DATABASE_CONNECTION_LIMIT` here, so the `pg.Pool` is built explicitly and
 * handed over through `pg:`. One consequence is deliberate and worth knowing:
 * a client given a caller's pool does not close it, so `db.close()` releases
 * the runtime while the pool's own lifecycle stays with this module — which is
 * what `PrismaService.onModuleDestroy` ends.
 */

import { Pool } from 'pg';
import contractJson from '../../../prisma/contract.json';
import postgres from '@prisma/orm-postgres/runtime';
import type { Contract } from '../../../prisma/contract.d';

/** Matches the validated defaults in app-config.ts. */
const DEFAULT_POOL_LIMIT = 15;
const DEFAULT_POOL_TIMEOUT_MS = 10_000;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Built here rather than from `AppConfig` so that this module stays importable
 * from scripts and tests that never boot the Nest container. The two read the
 * same variables with the same defaults, so the sizing cannot drift.
 */
export const pool = new Pool({
  connectionString: process.env['DATABASE_URL'],
  max: envInt('DATABASE_CONNECTION_LIMIT', DEFAULT_POOL_LIMIT),
  connectionTimeoutMillis: envInt('DATABASE_POOL_TIMEOUT', DEFAULT_POOL_TIMEOUT_MS / 1000) * 1000,
});

export const db = postgres<Contract>({
  contractJson,
  pg: pool,
});

/**
 * The client handed to a `db.transaction` callback.
 *
 * Services accept this type so the same method can be called inside or outside
 * a transaction — which is what stops a service from silently opening a second
 * connection and escaping the caller's transaction. It exposes the same `orm`
 * and `sql` surfaces as `db`, so a service body reads identically either way.
 */
export type TxContext = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Either the process-wide client or an open transaction. */
export type DbClient = typeof db | TxContext;
