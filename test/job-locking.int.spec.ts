/**
 * Scheduled-job locking.
 *
 * The jobs previously serialised themselves with a session-level advisory lock.
 * That is unsafe against a transaction-pooled connection — which is exactly what
 * a managed PostgreSQL endpoint hands you — because the acquire, the job and the
 * release are separate statements that the pooler may route to different
 * backends. The unlock then lands on a session that never held the lock and is
 * discarded, while the lock stays held on the original session. The job never
 * runs again and nothing reports a problem.
 *
 * The replacement is a lease row, acquired and released by single self-contained
 * statements, so it is correct under any pooling mode. These tests pin the four
 * properties that make it a lock rather than a decoration:
 *
 *   1. Mutual exclusion  — two callers cannot hold the same key at once.
 *   2. Release           — a completed job leaves no lock behind.
 *   3. Failure recovery  — a throwing job releases its lock, and does not
 *                          swallow the error.
 *   4. Expiry            — a crashed holder cannot wedge a job forever.
 *
 * None of these touch real member data: the "job" in every case is a local
 * closure that returns a sentinel.
 */

import { PrismaService } from '../src/core/prisma/prisma.service';

describe('scheduled-job locking', () => {
  let prisma: PrismaService;

  /** A key no other suite uses, so a leaked row cannot confuse another test. */
  const KEY = 9_001;
  const OTHER_KEY = 9_002;

  /** Both keys this suite owns, cleared before each run and after the last. */
  const clearLocks = () =>
    prisma.runtime().execute(
      prisma.raw.sql`
        DELETE FROM job_locks WHERE lock_key IN (${KEY}, ${OTHER_KEY})
      `
        .affectedCount()
        .build(),
    );

  /** Rows for one key, straight from the table rather than through the lock. */
  const lockRows = (key: number) =>
    prisma.runtime().query(
      prisma.raw.sql`SELECT count(*) AS count FROM job_locks WHERE lock_key = ${key}`
        .returnsRow({ count: 'pg/int8@1' })
        .build(),
    );

  /** Keep the winning lease active until every acquisition has completed. */
  const contendForLock = async () => {
    const contenderCount = 10;
    let remaining = contenderCount;
    let acquisitionsFinished!: () => void;
    let finishJobs!: () => void;
    const allAcquisitionsFinished = new Promise<void>((resolve) => {
      acquisitionsFinished = resolve;
    });
    const jobsMayFinish = new Promise<void>((resolve) => {
      finishJobs = resolve;
    });
    const reportAcquisition = () => {
      if (--remaining === 0) acquisitionsFinished();
    };

    const attempts = Array.from({ length: contenderCount }, async (_, index) => {
      let entered = false;
      try {
        return await prisma.withAdvisoryLock(KEY, async () => {
          entered = true;
          reportAcquisition();
          await jobsMayFinish;
          return index;
        });
      } finally {
        // Rejected and failed acquisitions also count. Even a broken lock
        // admitting multiple owners must finish and fail the assertions.
        if (!entered) reportAcquisition();
      }
    });
    const settled = Promise.allSettled(attempts);

    try {
      await allAcquisitionsFinished;
      const held = await lockRows(KEY);
      expect(Number(held[0]!.count)).toBe(1);
    } finally {
      finishJobs();
      // Drain jobs even if inspecting the lease fails, before fixture cleanup.
      await settled;
    }

    return Promise.all(attempts);
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.ping();
  });

  afterAll(async () => {
    await clearLocks();
    await prisma.onModuleDestroy();
  });

  beforeEach(async () => {
    await clearLocks();
  });

  /* ---------------------------------------------------------------------- */
  /* 1. Acquisition and release                                             */
  /* ---------------------------------------------------------------------- */

  it('runs the job and leaves no lock behind', async () => {
    const result = await prisma.withAdvisoryLock(KEY, async () => 'ran');

    expect(result).toBe('ran');

    const remaining = await lockRows(KEY);
    expect(Number(remaining[0]!.count)).toBe(0);
  });

  it('returns null without running the job when the lock is already held', async () => {
    let innerRan = false;
    let outerRan = false;

    const outer = await prisma.withAdvisoryLock(KEY, async () => {
      // A second caller arrives while the first still holds the lease.
      const inner = await prisma.withAdvisoryLock(KEY, async () => {
        innerRan = true;
        return 'inner';
      });
      outerRan = true;
      return inner;
    });

    // The inner call must be refused, and its body must never execute.
    expect(outer).toBeNull();
    expect(outerRan).toBe(true);
    expect(innerRan).toBe(false);
  });

  it('does not block a different lock key', async () => {
    // Two different jobs must be able to run at the same time; only the same
    // key is exclusive.
    const held = await prisma.withAdvisoryLock(KEY, async () =>
      prisma.withAdvisoryLock(OTHER_KEY, async () => 'both-ran'),
    );

    expect(held).toBe('both-ran');
  });

  /* ---------------------------------------------------------------------- */
  /* 2. Mutual exclusion under real concurrency                             */
  /* ---------------------------------------------------------------------- */

  it('admits exactly one caller when many contend at once', async () => {
    // A fixed sleep can release the lease before a cold pool has delivered
    // every contender to PostgreSQL, allowing legitimate successive owners.
    const results = await contendForLock();
    const winners = results.filter((r) => r !== null);

    expect(winners).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(9);
  });

  /* ---------------------------------------------------------------------- */
  /* 3. Failure recovery                                                    */
  /* ---------------------------------------------------------------------- */

  it('releases the lock and propagates the error when the job throws', async () => {
    await expect(
      prisma.withAdvisoryLock(KEY, async () => {
        throw new Error('job exploded');
      }),
    ).rejects.toThrow('job exploded');

    // The `finally` must have released it, or a single transient failure would
    // disable the job until the lease expired.
    const lockable = await prisma.withAdvisoryLock(KEY, async () => 'recovered');
    expect(lockable).toBe('recovered');
  });

  it('rolls back a failed job transaction and releases its lease', async () => {
    await expect(
      prisma.withAdvisoryLock(KEY, () =>
        prisma.runInTransaction(async (tx) => {
          await tx.execute(
            prisma.raw.sql`
              INSERT INTO job_locks (lock_key, holder, expires_at)
              VALUES (${OTHER_KEY}, gen_random_uuid(), now() + interval '1 hour')
            `
              .affectedCount()
              .build(),
          );
          throw new Error('transaction exploded');
        }),
      ),
    ).rejects.toThrow('transaction exploded');

    expect(Number((await lockRows(OTHER_KEY))[0]!.count)).toBe(0);
    expect(Number((await lockRows(KEY))[0]!.count)).toBe(0);
    expect(await prisma.withAdvisoryLock(KEY, async () => 'recovered')).toBe('recovered');
  });

  /* ---------------------------------------------------------------------- */
  /* 4. Expiry — the crash-recovery path                                    */
  /* ---------------------------------------------------------------------- */

  it('lets a caller take over a lease whose expiry has passed', async () => {
    // Simulate a process that died mid-job: a row exists, but its lease is stale.
    await prisma.runtime().execute(
      prisma.raw.sql`
        INSERT INTO job_locks (lock_key, holder, expires_at)
        VALUES (${KEY}, gen_random_uuid(), now() - interval '1 second')
      `
        .affectedCount()
        .build(),
    );

    const result = await prisma.withAdvisoryLock(KEY, async () => 'stole-it');
    expect(result).toBe('stole-it');
  });

  it('admits exactly one concurrent caller after a lease expires', async () => {
    await prisma.runtime().execute(
      prisma.raw.sql`
        INSERT INTO job_locks (lock_key, holder, expires_at)
        VALUES (${KEY}, gen_random_uuid(), now() - interval '1 second')
      `
        .affectedCount()
        .build(),
    );

    const results = await contendForLock();
    const winners = results.filter((r) => r !== null);

    expect(winners).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(9);
    expect(Number((await lockRows(KEY))[0]!.count)).toBe(0);
  });

  it('refuses to run while a lease is still live', async () => {
    await prisma.runtime().execute(
      prisma.raw.sql`
        INSERT INTO job_locks (lock_key, holder, expires_at)
        VALUES (${KEY}, gen_random_uuid(), now() + interval '1 hour')
      `
        .affectedCount()
        .build(),
    );

    const result = await prisma.withAdvisoryLock(KEY, async () => 'should-not-run');
    expect(result).toBeNull();
  });

  it('does not delete a lease that a different holder took over', async () => {
    // The subtle case. A job overruns its lease; another instance legitimately
    // takes over; then the first one finishes and releases. Releasing by key
    // alone would delete the NEW holder's lock and let a third caller in.
    const staleHolder = '00000000-0000-0000-0000-000000000abc';

    await prisma.withAdvisoryLock(KEY, async () => {
      // While this holder is running, expire its lease and hand it to someone
      // else — exactly what happens if the job outlives its lease.
      await prisma.runtime().execute(
        prisma.raw.sql`
          UPDATE job_locks
             SET holder = ${staleHolder}::uuid, expires_at = now() + interval '1 hour'
           WHERE lock_key = ${KEY}
        `
          .affectedCount()
          .build(),
      );
      return 'done';
    });

    const remaining = await prisma.runtime().query(
      prisma.raw.sql`SELECT holder FROM job_locks WHERE lock_key = ${KEY}`
        .returnsRow({ holder: 'pg/uuid@1' })
        .build(),
    );

    // The other holder's lease must survive.
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.holder).toBe(staleHolder);
  });
});
