-- Durable lease locks for scheduled jobs.
--
-- WHY THIS EXISTS
-- The scheduled jobs used to serialise themselves with a session-level advisory
-- lock (`pg_try_advisory_lock` / `pg_advisory_unlock`). That is not safe against
-- a transaction-pooled connection, which is what a managed PostgreSQL endpoint
-- provides: the acquire, the job and the release are three separate statements,
-- and transaction pooling may serve each one from a different backend. The
-- unlock then runs on a session that never held the lock, returns false, and is
-- discarded — while the original session keeps holding it. The job never runs
-- again and nothing reports a problem.
--
-- Holding one connection for the whole job is not an option either: the jobs
-- send email and call the payment provider, and no transaction in this codebase
-- is allowed to wrap a network call.
--
-- A row leased by single, self-contained statements is correct under any
-- pooling mode, and the `expires_at` column means a process that dies mid-job
-- cannot wedge a job permanently — the lease simply lapses.
--
-- NOTE FOR FUTURE MIGRATIONS
-- `prisma migrate dev` regenerates this table's DDL correctly, but it also
-- proposes dropping objects it cannot see in schema.prisma — the partial
-- indexes and CHECK constraints added by `20261009000000_invariants`. Review
-- any generated migration for destructive statements before applying it.

-- CreateTable
CREATE TABLE "job_locks" (
    "lock_key" INTEGER NOT NULL,
    "holder" UUID NOT NULL,
    "acquired_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "job_locks_pkey" PRIMARY KEY ("lock_key")
);

-- CreateIndex
CREATE INDEX "job_locks_expires_at_idx" ON "job_locks"("expires_at");
