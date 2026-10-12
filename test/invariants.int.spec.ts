/**
 * Constraint-existence tests.
 *
 * WHY THIS FILE EXISTS
 *
 * The guarantees that matter most in this schema — a locker key held by at most
 * one member, one open visit per member, one live place per member per session,
 * one active opening schedule — are PARTIAL UNIQUE INDEXES and CHECK
 * CONSTRAINTS. Prisma's schema language cannot express any of them, so they live
 * in hand-written SQL in `prisma/migrations/*_invariants/`.
 *
 * That makes them fragile in a specific and dangerous way: `prisma migrate dev`
 * regenerating a migration from schema.prisma will DROP them, and nothing will
 * fail. No error, no test failure, no symptom — until two receptionists hand out
 * the same locker key, months later, and a member's belongings are behind a door
 * assigned to someone else.
 *
 * So every invariant is asserted here the only way that actually proves it
 * exists: by attempting the illegal write and expecting the database to refuse.
 * A test that merely checked a catalogue table would pass against an index that
 * had been dropped.
 *
 * Requires a real PostgreSQL database. Point TEST_DATABASE_URL at a disposable
 * one; the suite truncates tables between tests.
 */

import { Prisma, PrismaClient } from '../src/generated/prisma/client';
import { createPgAdapter } from '../src/core/prisma/pg-adapter';
import { DbConstraint } from '../src/core/errors/db-constraints';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

describeIfDatabase('database invariants', () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = new PrismaClient({
      // `datasources` is the engine-based option and is ignored by the
      // client-only engine; the connection must arrive as an adapter.
      adapter: createPgAdapter(TEST_DATABASE_URL as string),
    });
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    // TRUNCATE rather than DELETE: the audit_log triggers reject row deletes,
    // which is the point of them. Truncate bypasses row-level triggers, which
    // is the deliberate escape hatch that no request path can reach.
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "locker_assignments", "locker_keys", "attendance",
        "class_enrollments", "class_sessions",
        "payments", "payment_attempts", "payment_events",
        "subscriptions", "membership_plans",
        "weight_entries", "notifications",
        "opening_periods", "opening_days", "opening_schedules",
        "audit_log", "sessions", "password_reset_codes", "credentials",
        "members", "users", "currencies"
      RESTART IDENTITY CASCADE
    `);
    await seedMinimum();
  });

  /* ---------------------------------------------------------------------- */
  /* Fixtures                                                                */
  /* ---------------------------------------------------------------------- */

  async function seedMinimum(): Promise<void> {
    await prisma.currency.createMany({
      data: [
        { code: 'USD', exponent: 2, unitsPerUsd: '1' },
        { code: 'LBP', exponent: 0, unitsPerUsd: '90000' },
      ],
    });
  }

  async function makeMember(label: string): Promise<{ userId: string; memberId: string }> {
    const user = await prisma.user.create({
      data: {
        role: 'MEMBER',
        firstName: label,
        fatherName: '',
        familyName: 'Test',
        phone: `+9617${label.padStart(6, '0')}`,
        phoneNormalized: `+9617${label.padStart(6, '0')}`,
      },
    });
    const member = await prisma.member.create({ data: { userId: user.id } });
    return { userId: user.id, memberId: member.id };
  }

  async function makeLocker(label: string): Promise<string> {
    const key = await prisma.lockerKey.create({ data: { label } });
    return key.id;
  }

  async function makeSession(): Promise<string> {
    const session = await prisma.classSession.create({
      data: {
        title: { en: 'Test class', ar: 'حصة تجريبية' },
        description: { en: 'd', ar: 'و' },
        coachLabel: { en: 'Coach', ar: 'مدرّبة' },
        startsAt: new Date(Date.now() + 86_400_000),
        durationMinutes: 60,
        enrollmentDeadline: new Date(Date.now() + 43_200_000),
        minParticipants: 1,
        maxParticipants: 10,
        status: 'OPEN',
        priceMinor: 400_000n,
        currencyCode: 'LBP',
      },
    });
    return session.id;
  }

  async function makePlan(): Promise<string> {
    const plan = await prisma.membershipPlan.create({
      data: {
        name: { en: 'P', ar: 'خ' },
        description: { en: 'd', ar: 'و' },
        period: 'MONTHLY',
        durationDays: 30,
        priceMinor: 5500n,
        currencyCode: 'USD',
        benefits: [],
        limitations: [],
        status: 'PUBLISHED',
      },
    });
    return plan.id;
  }

  /** Convenience: expect the promise to reject, and return the error. */
  async function expectRejection(promise: Promise<unknown>): Promise<Error> {
    try {
      await promise;
    } catch (error) {
      return error as Error;
    }
    throw new Error('Expected the database to reject this write, but it succeeded.');
  }

  /**
   * Asserts a named index or constraint actually exists in the catalogue.
   *
   * The rejection alone is not enough. Prisma reports column names rather than
   * the index name for a multi-column violation (`Unique constraint failed on
   * the fields: (member_id, date)`), so matching the index name against the
   * error message only works for single-column constraints. Checking the
   * catalogue is what proves the SPECIFIC named index is present — which is the
   * thing that silently disappears if a migration is regenerated from
   * schema.prisma alone.
   */
  async function indexExists(name: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<{ present: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_indexes WHERE indexname = ${name}
      ) AS present
    `;
    return rows[0]?.present === true;
  }

  /* ---------------------------------------------------------------------- */
  /* LOCKERS — the single most important invariant                           */
  /* ---------------------------------------------------------------------- */

  describe('locker assignments', () => {
    it('refuses to give one key to two members at the same time', async () => {
      const a = await makeMember('1');
      const b = await makeMember('2');
      const keyId = await makeLocker('14');

      const sessionA = await prisma.attendance.create({
        data: { memberId: a.memberId },
      });
      const sessionB = await prisma.attendance.create({
        data: { memberId: b.memberId },
      });

      await prisma.lockerAssignment.create({
        data: { lockerKeyId: keyId, memberId: a.memberId, attendanceId: sessionA.id },
      });

      await expectRejection(
        prisma.lockerAssignment.create({
          data: { lockerKeyId: keyId, memberId: b.memberId, attendanceId: sessionB.id },
        }),
      );

      expect(await indexExists(DbConstraint.LOCKER_ASSIGNMENTS_ONE_OPEN_PER_KEY)).toBe(true);
    });

    it('permits reassignment after the key is released, and keeps the history', async () => {
      const a = await makeMember('1');
      const b = await makeMember('2');
      const keyId = await makeLocker('14');

      const attendanceA = await prisma.attendance.create({ data: { memberId: a.memberId } });
      const first = await prisma.lockerAssignment.create({
        data: { lockerKeyId: keyId, memberId: a.memberId, attendanceId: attendanceA.id },
      });

      // Release it.
      await prisma.lockerAssignment.update({
        where: { id: first.id },
        data: { releasedAt: new Date() },
      });
      await prisma.attendance.update({
        where: { id: attendanceA.id },
        data: { checkedOutAt: new Date() },
      });

      const attendanceB = await prisma.attendance.create({ data: { memberId: b.memberId } });
      await prisma.lockerAssignment.create({
        data: { lockerKeyId: keyId, memberId: b.memberId, attendanceId: attendanceB.id },
      });

      // The first holder's record still exists, with both timestamps.
      const history = await prisma.lockerAssignment.findMany({
        where: { lockerKeyId: keyId },
        orderBy: { assignedAt: 'asc' },
      });
      expect(history).toHaveLength(2);
      expect(history[0]?.releasedAt).not.toBeNull();
      expect(history[1]?.releasedAt).toBeNull();
    });
  });

  /* ---------------------------------------------------------------------- */
  /* ATTENDANCE                                                              */
  /* ---------------------------------------------------------------------- */

  describe('attendance', () => {
    it('refuses a second open visit for the same member', async () => {
      const member = await makeMember('1');
      await prisma.attendance.create({ data: { memberId: member.memberId } });

      await expectRejection(
        prisma.attendance.create({ data: { memberId: member.memberId } }),
      );
      expect(await indexExists(DbConstraint.ATTENDANCE_ONE_OPEN_PER_MEMBER)).toBe(true);
    });

    it('permits a new visit once the previous one is closed', async () => {
      const member = await makeMember('1');
      const first = await prisma.attendance.create({ data: { memberId: member.memberId } });
      await prisma.attendance.update({
        where: { id: first.id },
        data: { checkedOutAt: new Date() },
      });

      await expect(
        prisma.attendance.create({ data: { memberId: member.memberId } }),
      ).resolves.toBeDefined();
    });
  });

  /* ---------------------------------------------------------------------- */
  /* CLASS ENROLMENT                                                         */
  /* ---------------------------------------------------------------------- */

  describe('class enrolments', () => {
    it('refuses two live places for one member in one session', async () => {
      const member = await makeMember('1');
      const sessionId = await makeSession();

      await prisma.classEnrollment.create({
        data: {
          sessionId,
          memberId: member.memberId,
          status: 'ACCEPTED',
          coveredByPlan: false,
          source: 'MEMBER',
        },
      });

      await expectRejection(
        prisma.classEnrollment.create({
          data: {
            sessionId,
            memberId: member.memberId,
            status: 'ACCEPTED',
            coveredByPlan: false,
            source: 'MEMBER',
          },
        }),
      );
      expect(await indexExists(DbConstraint.ENROLLMENTS_ONE_LIVE_PER_MEMBER_SESSION)).toBe(true);
    });

    it('permits re-booking after a cancellation', async () => {
      const member = await makeMember('1');
      const sessionId = await makeSession();

      const first = await prisma.classEnrollment.create({
        data: {
          sessionId,
          memberId: member.memberId,
          status: 'CANCELLED',
          coveredByPlan: false,
          source: 'MEMBER',
          cancelledAt: new Date(),
        },
      });
      expect(first.status).toBe('CANCELLED');

      await expect(
        prisma.classEnrollment.create({
          data: {
            sessionId,
            memberId: member.memberId,
            status: 'ACCEPTED',
            coveredByPlan: false,
            source: 'MEMBER',
          },
        }),
      ).resolves.toBeDefined();
    });
  });

  /* ---------------------------------------------------------------------- */
  /* SUBSCRIPTIONS                                                           */
  /* ---------------------------------------------------------------------- */

  describe('subscriptions', () => {
    it('permits one ACTIVE membership plus one pending renewal', async () => {
      const member = await makeMember('1');
      const planId = await makePlan();

      await prisma.subscription.create({
        data: {
          memberId: member.memberId,
          planId,
          planNameSnapshot: { en: 'P', ar: 'خ' },
          priceAtPurchaseMinor: 5500n,
          currencyAtPurchaseCode: 'USD',
          durationDaysAtPurchase: 30,
          entitlementSnapshot: { mode: 'NONE' },
          status: 'ACTIVE',
          startsAt: new Date(),
          endsAt: new Date(Date.now() + 86_400_000 * 30),
        },
      });

      // The renewal is what a single "at most one open" index would have broken.
      await expect(
        prisma.subscription.create({
          data: {
            memberId: member.memberId,
            planId,
            planNameSnapshot: { en: 'P', ar: 'خ' },
            priceAtPurchaseMinor: 5500n,
            currencyAtPurchaseCode: 'USD',
            durationDaysAtPurchase: 30,
            entitlementSnapshot: { mode: 'NONE' },
            status: 'PENDING_PAYMENT',
            isRenewal: true,
          },
        }),
      ).resolves.toBeDefined();
    });

    it('refuses a second ACTIVE membership', async () => {
      const member = await makeMember('1');
      const planId = await makePlan();

      const base = {
        memberId: member.memberId,
        planId,
        planNameSnapshot: { en: 'P', ar: 'خ' },
        priceAtPurchaseMinor: 5500n,
        currencyAtPurchaseCode: 'USD',
        durationDaysAtPurchase: 30,
        entitlementSnapshot: { mode: 'NONE' },
      };

      await prisma.subscription.create({ data: { ...base, status: 'ACTIVE' } });

      await expectRejection(
        prisma.subscription.create({ data: { ...base, status: 'ACTIVE' } }),
      );
      expect(await indexExists(DbConstraint.SUBSCRIPTIONS_ONE_ACTIVE_PER_MEMBER)).toBe(true);
    });

    it('refuses two pending requests at once', async () => {
      const member = await makeMember('1');
      const planId = await makePlan();

      const base = {
        memberId: member.memberId,
        planId,
        planNameSnapshot: { en: 'P', ar: 'خ' },
        priceAtPurchaseMinor: 5500n,
        currencyAtPurchaseCode: 'USD',
        durationDaysAtPurchase: 30,
        entitlementSnapshot: { mode: 'NONE' },
      };

      await prisma.subscription.create({ data: { ...base, status: 'PENDING_PAYMENT' } });

      await expectRejection(
        prisma.subscription.create({ data: { ...base, status: 'PENDING_APPROVAL' } }),
      );
      expect(await indexExists(DbConstraint.SUBSCRIPTIONS_ONE_PENDING_PER_MEMBER)).toBe(true);
    });
  });

  /* ---------------------------------------------------------------------- */
  /* OPENING SCHEDULES                                                       */
  /* ---------------------------------------------------------------------- */

  describe('opening schedules', () => {
    it('refuses a second active schedule', async () => {
      await prisma.openingSchedule.create({
        data: { name: { en: 'Regular', ar: 'عادي' }, isActive: true, status: 'PUBLISHED' },
      });

      await expectRejection(
        prisma.openingSchedule.create({
          data: { name: { en: 'Summer', ar: 'صيف' }, isActive: true, status: 'PUBLISHED' },
        }),
      );
      expect(await indexExists(DbConstraint.OPENING_SCHEDULES_SINGLE_ACTIVE)).toBe(true);
    });
  });

  /* ---------------------------------------------------------------------- */
  /* UNIQUENESS                                                              */
  /* ---------------------------------------------------------------------- */

  describe('identity uniqueness', () => {
    it('refuses a duplicate normalised phone', async () => {
      await makeMember('1');
      await expectRejection(makeMember('1'));
      expect(await indexExists(DbConstraint.USERS_PHONE_NORMALIZED_KEY)).toBe(true);
    });

    it('allows many members with no email, but only one per email', async () => {
      const a = await makeMember('1');
      const b = await makeMember('2');
      expect(a.memberId).not.toBe(b.memberId);

      await prisma.user.update({
        where: { id: a.userId },
        data: { email: 'x@example.com', emailNormalized: 'x@example.com' },
      });

      await expectRejection(
        prisma.user.update({
          where: { id: b.userId },
          data: { email: 'X@example.com', emailNormalized: 'x@example.com' },
        }),
      );
      expect(await indexExists(DbConstraint.USERS_EMAIL_NORMALIZED_KEY)).toBe(true);
    });
  });

  /* ---------------------------------------------------------------------- */
  /* CHECK CONSTRAINTS                                                       */
  /* ---------------------------------------------------------------------- */

  describe('check constraints', () => {
    it('refuses a payment whose purpose does not match its link', async () => {
      const member = await makeMember('1');
      const planId = await makePlan();
      const subscription = await prisma.subscription.create({
        data: {
          memberId: member.memberId,
          planId,
          planNameSnapshot: { en: 'P', ar: 'خ' },
          priceAtPurchaseMinor: 5500n,
          currencyAtPurchaseCode: 'USD',
          durationDaysAtPurchase: 30,
          entitlementSnapshot: { mode: 'NONE' },
          status: 'PENDING_PAYMENT',
        },
      });

      // purpose = CLASS but linked to a subscription: contradictory.
      await expectRejection(
        prisma.payment.create({
          data: {
            memberId: member.memberId,
            purpose: 'CLASS',
            status: 'REQUIRED',
            amountMinor: 5500n,
            currencyCode: 'USD',
            subscriptionId: subscription.id,
          },
        }),
      );
    });

    it('refuses a membership for both a subscription and an enrolment', async () => {
      const member = await makeMember('1');
      const sessionId = await makeSession();
      const enrollment = await prisma.classEnrollment.create({
        data: {
          sessionId,
          memberId: member.memberId,
          status: 'ACCEPTED',
          coveredByPlan: false,
          source: 'MEMBER',
        },
      });

      await expectRejection(
        prisma.payment.create({
          data: {
            memberId: member.memberId,
            purpose: 'MEMBERSHIP',
            status: 'REQUIRED',
            amountMinor: 5500n,
            currencyCode: 'USD',
            enrollmentId: enrollment.id,
          },
        }),
      );
    });

    it('refuses a negative amount', async () => {
      const member = await makeMember('1');
      await expectRejection(
        prisma.payment.create({
          data: {
            memberId: member.memberId,
            purpose: 'CLASS',
            status: 'REQUIRED',
            amountMinor: -1n,
            currencyCode: 'USD',
          },
        }),
      );
    });

    /**
     * The duplicate-obligation guarantee, at the level that cannot be bypassed.
     *
     * Confirming a class raises a fee for every uncovered place, and a retry, a
     * second desk terminal or a reconciliation replay must not raise a second
     * one. The service returns an existing obligation rather than creating
     * another, and this index is what makes that a property of the database
     * rather than of every caller remembering.
     *
     * Two membership payments are unaffected: their enrollment_id is NULL, and
     * the predicate excludes NULLs.
     */
    it('refuses a second obligation for the same place', async () => {
      const member = await makeMember('1');
      const sessionId = await makeSession();
      const enrollment = await prisma.classEnrollment.create({
        data: {
          sessionId,
          memberId: member.memberId,
          status: 'ACCEPTED',
          coveredByPlan: false,
          source: 'MEMBER',
        },
      });

      const obligation = {
        memberId: member.memberId,
        purpose: 'CLASS' as const,
        status: 'REQUIRED' as const,
        amountMinor: 5500n,
        currencyCode: 'USD',
        enrollmentId: enrollment.id,
      };

      await prisma.payment.create({ data: obligation });

      await expectRejection(prisma.payment.create({ data: obligation }));
      expect(await indexExists(DbConstraint.PAYMENTS_ONE_PER_ENROLLMENT)).toBe(true);
    });

    it('still allows many membership payments for one member', async () => {
      const member = await makeMember('1');
      const planId = await makePlan();
      const snapshot = {
        memberId: member.memberId,
        planId,
        planNameSnapshot: { en: 'P', ar: 'خ' },
        priceAtPurchaseMinor: 5500n,
        currencyAtPurchaseCode: 'USD',
        durationDaysAtPurchase: 30,
        entitlementSnapshot: { mode: 'NONE' },
      };

      // Two consecutive memberships: two obligations, both with a NULL
      // enrollment_id. A plain unique index would have refused the second.
      const first = await prisma.subscription.create({
        data: { ...snapshot, status: 'EXPIRED' },
      });
      const second = await prisma.subscription.create({
        data: { ...snapshot, status: 'PENDING_PAYMENT' },
      });

      for (const subscriptionId of [first.id, second.id]) {
        await prisma.payment.create({
          data: {
            memberId: member.memberId,
            purpose: 'MEMBERSHIP',
            status: 'REQUIRED',
            amountMinor: 5500n,
            currencyCode: 'USD',
            subscriptionId,
          },
        });
      }

      expect(await prisma.payment.count({ where: { memberId: member.memberId } })).toBe(2);
    });

    it('refuses both a birth date and a birth year', async () => {
      const member = await makeMember('1');
      await expectRejection(
        prisma.member.update({
          where: { id: member.memberId },
          data: { birthDate: new Date('1994-03-17'), birthYear: 1994 },
        }),
      );
    });

    it('refuses a class whose minimum exceeds its maximum', async () => {
      await expectRejection(
        prisma.classSession.create({
          data: {
            title: { en: 'T', ar: 'ح' },
            description: { en: 'd', ar: 'و' },
            coachLabel: { en: 'C', ar: 'م' },
            startsAt: new Date(Date.now() + 86_400_000),
            durationMinutes: 60,
            enrollmentDeadline: new Date(Date.now() + 3600_000),
            minParticipants: 10,
            maxParticipants: 5,
            status: 'DRAFT',
            priceMinor: 0n,
            currencyCode: 'LBP',
          },
        }),
      );
    });

    it('refuses an opening period that closes before it opens', async () => {
      const schedule = await prisma.openingSchedule.create({
        data: { name: { en: 'S', ar: 'ج' }, isActive: false, status: 'DRAFT' },
      });
      const day = await prisma.openingDay.create({
        data: { scheduleId: schedule.id, weekday: 'MON', closed: false },
      });

      await expectRejection(
        prisma.openingPeriod.create({
          data: {
            dayId: day.id,
            opensAt: new Date('1970-01-01T21:00:00Z'),
            closesAt: new Date('1970-01-01T08:00:00Z'),
          },
        }),
      );
    });

    it('refuses an empty localised name', async () => {
      await expectRejection(
        prisma.membershipPlan.create({
          data: {
            name: { en: 'Plan', ar: '' },
            description: { en: 'd', ar: 'و' },
            period: 'MONTHLY',
            durationDays: 30,
            priceMinor: 100n,
            currencyCode: 'USD',
            benefits: [],
            limitations: [],
            status: 'DRAFT',
          },
        }),
      );
    });

    it('refuses a published content section with no published payload', async () => {
      await expectRejection(
        prisma.contentSection.create({
          data: {
            key: 'HERO',
            draft: { a: 1 },
            published: Prisma.DbNull,
            status: 'PUBLISHED',
          },
        }),
      );
    });
  });

  /* ---------------------------------------------------------------------- */
  /* AUDIT LOG append-only                                                   */
  /* ---------------------------------------------------------------------- */

  describe('audit log', () => {
    it('refuses an update', async () => {
      const entry = await prisma.auditLog.create({
        data: { action: 'SIGN_IN', entity: 'SECURITY', subject: 'test' },
      });
      await expectRejection(
        prisma.auditLog.update({
          where: { id: entry.id },
          data: { subject: 'tampered' },
        }),
      );
    });

    it('refuses a delete', async () => {
      const entry = await prisma.auditLog.create({
        data: { action: 'SIGN_IN', entity: 'SECURITY', subject: 'test' },
      });
      await expectRejection(prisma.auditLog.delete({ where: { id: entry.id } }));
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Progress                                                                */
  /* ---------------------------------------------------------------------- */

  describe('weight entries', () => {
    it('refuses two readings on the same day', async () => {
      const member = await makeMember('1');
      const date = new Date('2026-10-01');

      await prisma.weightEntry.create({
        data: { memberId: member.memberId, date, weightKg: 62 },
      });

      await expectRejection(
        prisma.weightEntry.create({
          data: { memberId: member.memberId, date, weightKg: 61 },
        }),
      );
      expect(await indexExists(DbConstraint.WEIGHT_ENTRIES_MEMBER_DATE_KEY)).toBe(true);
    });
  });
});
