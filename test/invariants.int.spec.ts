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

import type { TimeString, TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { DbConstraint } from '../src/core/errors/db-constraints';
import { PrismaService } from '../src/core/prisma/prisma.service';
import { asNumeric, asTimestamp, asVarchar } from '../src/core/prisma/types';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

/** A `Date` as the branded timestamptz text the contract's write payload takes. */
const ts = (value: Date | string): TimestamptzString<6> =>
  asTimestamp<TimestamptzString<6>>(value);

describeIfDatabase('database invariants', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = new PrismaService();
  });

  afterAll(async () => {
    await prisma.onModuleDestroy();
  });

  beforeEach(async () => {
    // TRUNCATE rather than DELETE: the audit_log triggers reject row deletes,
    // which is the point of them. Truncate bypasses row-level triggers, which
    // is the deliberate escape hatch that no request path can reach.
    await prisma.runtime().execute(
      prisma.raw.sql`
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
      `
        .affectedCount()
        .build(),
    );
    await seedMinimum();
  });

  /* ---------------------------------------------------------------------- */
  /* Fixtures                                                                */
  /* ---------------------------------------------------------------------- */

  async function seedMinimum(): Promise<void> {
    // One statement per row rather than a `createMany`: ORM 8 has no multi-row
    // insert on the ORM lane, and two currencies appearing one-at-a-time would
    // let a suite observe a half-seeded table.
    await prisma.orm.public.Currencies.create({
      code: asVarchar<3>('USD'),
      exponent: 2,
      unitsPerUsd: asNumeric<18, 6>('1'),
      updatedAt: ts(new Date()),
    });
    await prisma.orm.public.Currencies.create({
      code: asVarchar<3>('LBP'),
      exponent: 0,
      unitsPerUsd: asNumeric<18, 6>('90000'),
      updatedAt: ts(new Date()),
    });
  }

  async function makeMember(label: string): Promise<{ userId: string; memberId: string }> {
    const phone = `+9617${label.padStart(6, '0')}`;
    const user = await prisma.orm.public.Users.create({
      role: 'MEMBER',
      firstName: asVarchar<80>(label),
      fatherName: asVarchar<80>(''),
      familyName: asVarchar<80>('Test'),
      phone: asVarchar<32>(phone),
      phoneNormalized: asVarchar<20>(phone),
      updatedAt: ts(new Date()),
    });
    const member = await prisma.orm.public.Members.create({
      userId: user.id,
      updatedAt: ts(new Date()),
    });
    return { userId: user.id, memberId: member.id };
  }

  async function makeLocker(label: string): Promise<string> {
    const key = await prisma.orm.public.LockerKeys.create({
      label: asVarchar<32>(label),
      updatedAt: ts(new Date()),
    });
    return key.id;
  }

  async function makeSession(): Promise<string> {
    const session = await prisma.orm.public.ClassSessions.create({
      title: { en: 'Test class', ar: 'حصة تجريبية' },
      description: { en: 'd', ar: 'و' },
      coachLabel: { en: 'Coach', ar: 'مدرّبة' },
      startsAt: ts(new Date(Date.now() + 86_400_000)),
      durationMinutes: 60,
      enrollmentDeadline: ts(new Date(Date.now() + 43_200_000)),
      minParticipants: 1,
      maxParticipants: 10,
      status: 'OPEN',
      priceMinor: 400_000n,
      currencyCode: asVarchar<3>('LBP'),
      updatedAt: ts(new Date()),
    });
    return session.id;
  }

  async function makePlan(): Promise<string> {
    const plan = await prisma.orm.public.MembershipPlans.create({
      name: { en: 'P', ar: 'خ' },
      description: { en: 'd', ar: 'و' },
      period: 'MONTHLY',
      durationDays: 30,
      priceMinor: 5500n,
      currencyCode: asVarchar<3>('USD'),
      benefits: [],
      limitations: [],
      status: 'PUBLISHED',
      updatedAt: ts(new Date()),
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
   * The rejection alone is not enough. The driver reports column names rather
   * than the index name for a multi-column violation (`Unique constraint failed
   * on the fields: (member_id, date)`), so matching the index name against the
   * error message only works for single-column constraints. Checking the
   * catalogue is what proves the SPECIFIC named index is present — which is the
   * thing that silently disappears if a migration is regenerated from
   * schema.prisma alone.
   */
  async function indexExists(name: string): Promise<boolean> {
    const rows = await prisma.runtime().query(
      prisma.raw.sql`
        SELECT EXISTS (
          SELECT 1 FROM pg_indexes WHERE indexname = ${name}
        ) AS present
      `
        .returnsRow({ present: 'pg/bool@1' })
        .build(),
    );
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

      const sessionA = await prisma.orm.public.Attendance.create({
        memberId: a.memberId,
      });
      const sessionB = await prisma.orm.public.Attendance.create({
        memberId: b.memberId,
      });

      await prisma.orm.public.LockerAssignments.create({
        lockerKeyId: keyId,
        memberId: a.memberId,
        attendanceId: sessionA.id,
      });

      await expectRejection(
        prisma.orm.public.LockerAssignments.create({
          lockerKeyId: keyId,
          memberId: b.memberId,
          attendanceId: sessionB.id,
        }),
      );

      expect(await indexExists(DbConstraint.LOCKER_ASSIGNMENTS_ONE_OPEN_PER_KEY)).toBe(true);
    });

    it('permits reassignment after the key is released, and keeps the history', async () => {
      const a = await makeMember('1');
      const b = await makeMember('2');
      const keyId = await makeLocker('14');

      const attendanceA = await prisma.orm.public.Attendance.create({ memberId: a.memberId });
      const first = await prisma.orm.public.LockerAssignments.create({
        lockerKeyId: keyId,
        memberId: a.memberId,
        attendanceId: attendanceA.id,
      });

      // Release it.
      await prisma.orm.public.LockerAssignments.where({ id: first.id }).update({
        releasedAt: ts(new Date()),
      });
      await prisma.orm.public.Attendance.where({ id: attendanceA.id }).update({
        checkedOutAt: ts(new Date()),
      });

      const attendanceB = await prisma.orm.public.Attendance.create({ memberId: b.memberId });
      await prisma.orm.public.LockerAssignments.create({
        lockerKeyId: keyId,
        memberId: b.memberId,
        attendanceId: attendanceB.id,
      });

      // The first holder's record still exists, with both timestamps.
      const history = await prisma.orm.public.LockerAssignments
        .where({ lockerKeyId: keyId })
        .orderBy((row) => row.assignedAt.asc())
        .all();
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
      await prisma.orm.public.Attendance.create({ memberId: member.memberId });

      await expectRejection(
        prisma.orm.public.Attendance.create({ memberId: member.memberId }),
      );
      expect(await indexExists(DbConstraint.ATTENDANCE_ONE_OPEN_PER_MEMBER)).toBe(true);
    });

    it('permits a new visit once the previous one is closed', async () => {
      const member = await makeMember('1');
      const first = await prisma.orm.public.Attendance.create({ memberId: member.memberId });
      await prisma.orm.public.Attendance.where({ id: first.id }).update({
        checkedOutAt: ts(new Date()),
      });

      await expect(
        prisma.orm.public.Attendance.create({ memberId: member.memberId }),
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

      await prisma.orm.public.ClassEnrollments.create({
        sessionId,
        memberId: member.memberId,
        status: 'ACCEPTED',
        coveredByPlan: false,
        source: 'MEMBER',
      });

      await expectRejection(
        prisma.orm.public.ClassEnrollments.create({
          sessionId,
          memberId: member.memberId,
          status: 'ACCEPTED',
          coveredByPlan: false,
          source: 'MEMBER',
        }),
      );
      expect(await indexExists(DbConstraint.ENROLLMENTS_ONE_LIVE_PER_MEMBER_SESSION)).toBe(true);
    });

    it('permits re-booking after a cancellation', async () => {
      const member = await makeMember('1');
      const sessionId = await makeSession();

      const first = await prisma.orm.public.ClassEnrollments.create({
        sessionId,
        memberId: member.memberId,
        status: 'CANCELLED',
        coveredByPlan: false,
        source: 'MEMBER',
        cancelledAt: ts(new Date()),
      });
      expect(first.status).toBe('CANCELLED');

      await expect(
        prisma.orm.public.ClassEnrollments.create({
          sessionId,
          memberId: member.memberId,
          status: 'ACCEPTED',
          coveredByPlan: false,
          source: 'MEMBER',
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

      await prisma.orm.public.Subscriptions.create({
        memberId: member.memberId,
        planId,
        planNameSnapshot: { en: 'P', ar: 'خ' },
        priceAtPurchaseMinor: 5500n,
        currencyAtPurchaseCode: asVarchar<3>('USD'),
        durationDaysAtPurchase: 30,
        entitlementSnapshot: { mode: 'NONE' },
        status: 'ACTIVE',
        startsAt: ts(new Date()),
        endsAt: ts(new Date(Date.now() + 86_400_000 * 30)),
        updatedAt: ts(new Date()),
      });

      // The renewal is what a single "at most one open" index would have broken.
      await expect(
        prisma.orm.public.Subscriptions.create({
          memberId: member.memberId,
          planId,
          planNameSnapshot: { en: 'P', ar: 'خ' },
          priceAtPurchaseMinor: 5500n,
          currencyAtPurchaseCode: asVarchar<3>('USD'),
          durationDaysAtPurchase: 30,
          entitlementSnapshot: { mode: 'NONE' },
          status: 'PENDING_PAYMENT',
          isRenewal: true,
          updatedAt: ts(new Date()),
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
        currencyAtPurchaseCode: asVarchar<3>('USD'),
        durationDaysAtPurchase: 30,
        entitlementSnapshot: { mode: 'NONE' },
      };

      await prisma.orm.public.Subscriptions.create({
        ...base,
        status: 'ACTIVE',
        updatedAt: ts(new Date()),
      });

      await expectRejection(
        prisma.orm.public.Subscriptions.create({
          ...base,
          status: 'ACTIVE',
          updatedAt: ts(new Date()),
        }),
      );
      expect(await indexExists(DbConstraint.SUBSCRIPTIONS_ONE_ACTIVE_PER_MEMBER_PLAN)).toBe(true);
    });

    it('refuses two pending requests at once', async () => {
      const member = await makeMember('1');
      const planId = await makePlan();

      const base = {
        memberId: member.memberId,
        planId,
        planNameSnapshot: { en: 'P', ar: 'خ' },
        priceAtPurchaseMinor: 5500n,
        currencyAtPurchaseCode: asVarchar<3>('USD'),
        durationDaysAtPurchase: 30,
        entitlementSnapshot: { mode: 'NONE' },
      };

      await prisma.orm.public.Subscriptions.create({
        ...base,
        status: 'PENDING_PAYMENT',
        updatedAt: ts(new Date()),
      });

      await expectRejection(
        prisma.orm.public.Subscriptions.create({
          ...base,
          status: 'PENDING_APPROVAL',
          updatedAt: ts(new Date()),
        }),
      );
      expect(await indexExists(DbConstraint.SUBSCRIPTIONS_ONE_PENDING_PER_MEMBER)).toBe(true);
    });
  });

  /* ---------------------------------------------------------------------- */
  /* OPENING SCHEDULES                                                       */
  /* ---------------------------------------------------------------------- */

  describe('opening schedules', () => {
    it('refuses a second active schedule', async () => {
      await prisma.orm.public.OpeningSchedules.create({
        name: { en: 'Regular', ar: 'عادي' },
        isActive: true,
        status: 'PUBLISHED',
        updatedAt: ts(new Date()),
      });

      await expectRejection(
        prisma.orm.public.OpeningSchedules.create({
          name: { en: 'Summer', ar: 'صيف' },
          isActive: true,
          status: 'PUBLISHED',
          updatedAt: ts(new Date()),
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

      await prisma.orm.public.Users.where({ id: a.userId }).update({
        email: asVarchar<254>('x@example.com'),
        emailNormalized: asVarchar<254>('x@example.com'),
      });

      await expectRejection(
        prisma.orm.public.Users.where({ id: b.userId }).update({
          email: asVarchar<254>('X@example.com'),
          emailNormalized: asVarchar<254>('x@example.com'),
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
      const subscription = await prisma.orm.public.Subscriptions.create({
        memberId: member.memberId,
        planId,
        planNameSnapshot: { en: 'P', ar: 'خ' },
        priceAtPurchaseMinor: 5500n,
        currencyAtPurchaseCode: asVarchar<3>('USD'),
        durationDaysAtPurchase: 30,
        entitlementSnapshot: { mode: 'NONE' },
        status: 'PENDING_PAYMENT',
        updatedAt: ts(new Date()),
      });

      // purpose = CLASS but linked to a subscription: contradictory.
      await expectRejection(
        prisma.orm.public.Payments.create({
          memberId: member.memberId,
          purpose: 'CLASS',
          status: 'REQUIRED',
          amountMinor: 5500n,
          currencyCode: asVarchar<3>('USD'),
          subscriptionId: subscription.id,
          updatedAt: ts(new Date()),
        }),
      );
    });

    it('refuses a membership for both a subscription and an enrolment', async () => {
      const member = await makeMember('1');
      const sessionId = await makeSession();
      const enrollment = await prisma.orm.public.ClassEnrollments.create({
        sessionId,
        memberId: member.memberId,
        status: 'ACCEPTED',
        coveredByPlan: false,
        source: 'MEMBER',
      });

      await expectRejection(
        prisma.orm.public.Payments.create({
          memberId: member.memberId,
          purpose: 'MEMBERSHIP',
          status: 'REQUIRED',
          amountMinor: 5500n,
          currencyCode: asVarchar<3>('USD'),
          enrollmentId: enrollment.id,
          updatedAt: ts(new Date()),
        }),
      );
    });

    it('refuses a negative amount', async () => {
      const member = await makeMember('1');
      await expectRejection(
        prisma.orm.public.Payments.create({
          memberId: member.memberId,
          purpose: 'CLASS',
          status: 'REQUIRED',
          amountMinor: -1n,
          currencyCode: asVarchar<3>('USD'),
          updatedAt: ts(new Date()),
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
      const enrollment = await prisma.orm.public.ClassEnrollments.create({
        sessionId,
        memberId: member.memberId,
        status: 'ACCEPTED',
        coveredByPlan: false,
        source: 'MEMBER',
      });

      const obligation = {
        memberId: member.memberId,
        purpose: 'CLASS' as const,
        status: 'REQUIRED' as const,
        amountMinor: 5500n,
        currencyCode: asVarchar<3>('USD'),
        enrollmentId: enrollment.id,
        updatedAt: ts(new Date()),
      };

      await prisma.orm.public.Payments.create(obligation);

      await expectRejection(prisma.orm.public.Payments.create(obligation));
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
        currencyAtPurchaseCode: asVarchar<3>('USD'),
        durationDaysAtPurchase: 30,
        entitlementSnapshot: { mode: 'NONE' },
      };

      // Two consecutive memberships: two obligations, both with a NULL
      // enrollment_id. A plain unique index would have refused the second.
      const first = await prisma.orm.public.Subscriptions.create({
        ...snapshot,
        status: 'EXPIRED',
        updatedAt: ts(new Date()),
      });
      const second = await prisma.orm.public.Subscriptions.create({
        ...snapshot,
        status: 'PENDING_PAYMENT',
        updatedAt: ts(new Date()),
      });

      for (const subscriptionId of [first.id, second.id]) {
        await prisma.orm.public.Payments.create({
          memberId: member.memberId,
          purpose: 'MEMBERSHIP',
          status: 'REQUIRED',
          amountMinor: 5500n,
          currencyCode: asVarchar<3>('USD'),
          subscriptionId,
          updatedAt: ts(new Date()),
        });
      }

      const { n: paymentCount } = await prisma.orm.public.Payments
        .where({ memberId: member.memberId })
        .aggregate((aggregate) => ({ n: aggregate.count() }));
      expect(paymentCount).toBe(2);
    });

    it('refuses both a birth date and a birth year', async () => {
      const member = await makeMember('1');
      await expectRejection(
        prisma.orm.public.Members.where({ id: member.memberId }).update({
          birthDate: '1994-03-17',
          birthYear: 1994,
        }),
      );
    });

    it('refuses a class whose minimum exceeds its maximum', async () => {
      await expectRejection(
        prisma.orm.public.ClassSessions.create({
          title: { en: 'T', ar: 'ح' },
          description: { en: 'd', ar: 'و' },
          coachLabel: { en: 'C', ar: 'م' },
          startsAt: ts(new Date(Date.now() + 86_400_000)),
          durationMinutes: 60,
          enrollmentDeadline: ts(new Date(Date.now() + 3600_000)),
          minParticipants: 10,
          maxParticipants: 5,
          status: 'DRAFT',
          priceMinor: 0n,
          currencyCode: asVarchar<3>('LBP'),
          updatedAt: ts(new Date()),
        }),
      );
    });

    it('refuses an opening period that closes before it opens', async () => {
      const schedule = await prisma.orm.public.OpeningSchedules.create({
        name: { en: 'S', ar: 'ج' },
        isActive: false,
        status: 'DRAFT',
        updatedAt: ts(new Date()),
      });
      const day = await prisma.orm.public.OpeningDays.create({
        scheduleId: schedule.id,
        weekday: 'MON',
        closed: false,
      });

      await expectRejection(
        prisma.orm.public.OpeningPeriods.create({
          dayId: day.id,
          opensAt: asTimestamp<TimeString<0>>('21:00:00'),
          closesAt: asTimestamp<TimeString<0>>('08:00:00'),
        }),
      );
    });

    it('refuses an empty localised name', async () => {
      await expectRejection(
        prisma.orm.public.MembershipPlans.create({
          name: { en: 'Plan', ar: '' },
          description: { en: 'd', ar: 'و' },
          period: 'MONTHLY',
          durationDays: 30,
          priceMinor: 100n,
          currencyCode: asVarchar<3>('USD'),
          benefits: [],
          limitations: [],
          status: 'DRAFT',
          updatedAt: ts(new Date()),
        }),
      );
    });

    it('refuses a published content section with no published payload', async () => {
      await expectRejection(
        prisma.orm.public.ContentSections.create({
          key: 'HERO',
          draft: { a: 1 },
          published: null,
          status: 'PUBLISHED',
          updatedAt: ts(new Date()),
        }),
      );
    });
  });

  /* ---------------------------------------------------------------------- */
  /* AUDIT LOG append-only                                                   */
  /* ---------------------------------------------------------------------- */

  describe('audit log', () => {
    it('refuses an update', async () => {
      const entry = await prisma.orm.public.AuditLog.create({
        action: 'SIGN_IN',
        entity: 'SECURITY',
        subject: asVarchar<255>('test'),
      });
      await expectRejection(
        prisma.orm.public.AuditLog.where({ id: entry.id }).update({
          subject: asVarchar<255>('tampered'),
        }),
      );
    });

    it('refuses a delete', async () => {
      const entry = await prisma.orm.public.AuditLog.create({
        action: 'SIGN_IN',
        entity: 'SECURITY',
        subject: asVarchar<255>('test'),
      });
      await expectRejection(prisma.orm.public.AuditLog.where({ id: entry.id }).delete());
    });
  });

  /* ---------------------------------------------------------------------- */
  /* Progress                                                                */
  /* ---------------------------------------------------------------------- */

  describe('weight entries', () => {
    it('refuses two readings on the same day', async () => {
      const member = await makeMember('1');
      const date = '2026-10-01';

      await prisma.orm.public.WeightEntries.create({
        memberId: member.memberId,
        date,
        weightKg: asNumeric<5, 2>('62.00'),
      });

      await expectRejection(
        prisma.orm.public.WeightEntries.create({
          memberId: member.memberId,
          date,
          weightKg: asNumeric<5, 2>('61.00'),
        }),
      );
      expect(await indexExists(DbConstraint.WEIGHT_ENTRIES_MEMBER_DATE_KEY)).toBe(true);
    });
  });
});
