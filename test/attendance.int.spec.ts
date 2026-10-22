import request from 'supertest';
import { hashPassword } from '../src/core/auth/password';
import {
  asTimestamp,
  asVarchar,
  type ClassEnrollment,
  type ClassSession,
  type InputJsonValue,
  type Payment,
} from '../src/core/prisma/types';
import { CSRF_HEADERS, createTestApp, resetDatabase, type TestContext } from './helpers/test-app';

const API = '/api/v1';
const DAY = 86_400_000;

/** `findUniqueOrThrow`'s contract: the row is required to be there. */
function mustExist<T>(row: T | null, label: string): T {
  if (row === null) throw new Error(`expected ${label} to exist`);
  return row;
}

/**
 * Attendance and lockers — Phase 7.
 *
 * The floor's rules are database constraints, so the tests worth having are the
 * ones that try to break them concurrently, or that prove a fact survives. Each
 * is asserted against the table as well as through the API where it can be: a
 * service that happens to order its writes correctly is not the same thing as a
 * database that refuses the illegal write.
 */
describe('attendance & lockers (integration)', () => {
  let ctx: TestContext;
  let adminCookies: string[];

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);

    const { hash, params } = await hashPassword('AdminPass!2345678');
    const admin = await ctx.prisma.orm.public.Users.create({
      role: 'ADMIN',
      firstName: asVarchar<80>('Studio'),
      fatherName: asVarchar<80>(''),
      familyName: asVarchar<80>('Owner'),
      email: asVarchar<254>('admin@test.example'),
      emailNormalized: asVarchar<254>('admin@test.example'),
      phone: asVarchar<32>('+96170000000'),
      phoneNormalized: asVarchar<20>('+96170000000'),
      updatedAt: asTimestamp(new Date()),
    });
    await ctx.prisma.orm.public.Credentials.create({
      userId: admin.id,
      passwordHash: asVarchar<255>(hash),
      params: params as unknown as InputJsonValue,
      updatedAt: asTimestamp(new Date()),
    });

    const login = await request(ctx.app.getHttpServer())
      .post(`${API}/admin/auth/login`)
      .set(CSRF_HEADERS)
      .send({ email: 'admin@test.example', password: 'AdminPass!2345678' });
    expect(login.status).toBe(200);
    adminCookies = login.headers['set-cookie'] as unknown as string[];
  });

  /* ================================================================== */
  /* Fixtures                                                            */
  /* ================================================================== */

  async function createMember(phone: string, status: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE') {
    const user = await ctx.prisma.orm.public.Users.create({
      role: 'MEMBER',
      status,
      firstName: asVarchar<80>('Rita'),
      fatherName: asVarchar<80>('Elias'),
      familyName: asVarchar<80>('Khoury'),
      displayName: asVarchar<160>('Rita Khoury'),
      phone: asVarchar<32>(phone),
      phoneNormalized: asVarchar<20>(phone),
      updatedAt: asTimestamp(new Date()),
    });
    const member = await ctx.prisma.orm.public.Members.create({
      userId: user.id,
      updatedAt: asTimestamp(new Date()),
    });
    return member.id;
  }

  function createKey(label: string, state: 'AVAILABLE' | 'OUT_OF_SERVICE' = 'AVAILABLE') {
    return ctx.prisma.orm.public.LockerKeys.create({
      label: asVarchar<32>(label),
      state,
      updatedAt: asTimestamp(new Date()),
    });
  }

  const admin = (method: 'get' | 'post' | 'patch', url: string) =>
    request(ctx.app.getHttpServer())[method](`${API}${url}`)
      .set(CSRF_HEADERS)
      .set('Cookie', adminCookies);

  const checkIn = (body: Record<string, unknown>) => admin('post', '/admin/attendance/check-in').send(body);
  const checkOut = (id: string, body: Record<string, unknown> = {}) =>
    admin('post', `/admin/attendance/${id}/check-out`).send(body);

  /** One finished class with one confirmed place on it. */
  async function finishedClassWithPlace() {
    const memberId = await createMember('+96171111111');
    const session = await ctx.prisma.orm.public.ClassSessions.create({
      title: { en: 'Pilates', ar: 'بيلاتس' },
      description: { en: 'Low impact', ar: 'هادئ' },
      coachLabel: { en: 'Coach', ar: 'مدربة' },
      startsAt: asTimestamp<ClassSession['startsAt']>(new Date(Date.now() - 2 * 60 * 60 * 1000)),
      durationMinutes: 55,
      enrollmentDeadline: asTimestamp<ClassSession['enrollmentDeadline']>(
        new Date(Date.now() - 3 * 60 * 60 * 1000),
      ),
      minParticipants: 1,
      maxParticipants: 12,
      status: 'CONFIRMED',
      priceMinor: 400_000n,
      currencyCode: asVarchar<3>('LBP'),
      updatedAt: asTimestamp(new Date()),
    });
    const place = await ctx.prisma.orm.public.ClassEnrollments.create({
      sessionId: session.id,
      memberId,
      status: 'ACCEPTED',
      coveredByPlan: true,
      source: 'ADMIN',
      confirmedAt: asTimestamp<NonNullable<ClassEnrollment['confirmedAt']>>(new Date()),
    });
    return { memberId, session, place };
  }

  const complete = (sessionId: string) =>
    admin('post', `/admin/classes/${sessionId}/status`).send({ status: 'COMPLETED' });

  /* ================================================================== */
  /* Check-in                                                            */
  /* ================================================================== */

  describe('check-in', () => {
    it('opens a visit, and reports the membership without gating on it', async () => {
      const memberId = await createMember('+96171111111');

      const response = await checkIn({ memberId });
      expect(response.status).toBe(201);
      expect(response.body.isInside).toBe(true);
      expect(response.body.member.displayName).toBe('Rita Khoury');
      // No subscription at all — reported, and it did not refuse the visit.
      expect(response.body.membership.status).toBe('NONE');
    });

    it('turns away a member whose account is suspended', async () => {
      const memberId = await createMember('+96171111111', 'SUSPENDED');

      const response = await checkIn({ memberId });
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('USER_SUSPENDED');
      const visits = await ctx.prisma.orm.public.Attendance.aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(0);
    });

    it('refuses a second open visit for the same member', async () => {
      const memberId = await createMember('+96171111111');
      expect((await checkIn({ memberId })).status).toBe(201);

      const second = await checkIn({ memberId });
      expect(second.status).toBe(409);
      const visits = await ctx.prisma.orm.public.Attendance
        .where((visit) => visit.memberId.eq(memberId))
        .aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(1);
    });

    it('gives one key to one caller when two check in at once', async () => {
      const rita = await createMember('+96171111111');
      const nadia = await createMember('+96172222222');
      const key = await createKey('14');

      /**
       * The test this phase exists for: two receptionists reaching for key 14 at
       * the same moment. The row lock serialises them and
       * `locker_assignments_one_open_per_key` is the backstop, so exactly one
       * wins — the frontend's check-then-write let both read AVAILABLE.
       */
      const [first, second] = await Promise.all([
        checkIn({ memberId: rita, lockerKeyId: key.id }),
        checkIn({ memberId: nadia, lockerKeyId: key.id }),
      ]);

      expect([first.status, second.status].sort()).toEqual([201, 409]);
      expect((first.status === 409 ? first : second).body.error.code).toBe('LOCKER_NOT_AVAILABLE');

      // One assignment, and — the failure mode the audit singles out — no visit
      // left behind for the member whose check-in lost.
      const openAssignments = await ctx.prisma.orm.public.LockerAssignments
        .where((assignment) => assignment.releasedAt.isNull())
        .aggregate((a) => ({ n: a.count() }));
      expect(openAssignments.n).toBe(1);
      const visits = await ctx.prisma.orm.public.Attendance.aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(1);

      const holder = mustExist(
        await ctx.prisma.orm.public.LockerAssignments
          .where((assignment) => assignment.releasedAt.isNull())
          .first(),
        'open assignment',
      );
      expect(holder.memberId).toBe(first.status === 201 ? rita : nadia);
    });

    it('refuses a key that is out of service', async () => {
      const memberId = await createMember('+96171111111');
      const key = await createKey('7', 'OUT_OF_SERVICE');

      const response = await checkIn({ memberId, lockerKeyId: key.id });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('LOCKER_OUT_OF_SERVICE');
      const visits = await ctx.prisma.orm.public.Attendance.aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(0);
    });
  });

  /* ================================================================== */
  /* Check-out                                                           */
  /* ================================================================== */

  describe('check-out', () => {
    it('closes the visit and puts the key back on the board', async () => {
      const memberId = await createMember('+96171111111');
      const key = await createKey('14');
      const opened = await checkIn({ memberId, lockerKeyId: key.id });

      const closed = await checkOut(opened.body.id);
      expect(closed.status).toBe(200);
      expect(closed.body.isInside).toBe(false);
      // The key is still reported, read from the assignment rather than a field
      // on the visit — the frontend nulled it and lost the fact entirely.
      expect(closed.body.locker).toMatchObject({ label: '14' });
      expect(closed.body.locker.releasedAt).not.toBeNull();

      const board = await admin('get', '/admin/lockers');
      expect(board.body).toHaveLength(1);
      expect(board.body[0]).toMatchObject({ status: 'AVAILABLE', holder: null });
      const history = await admin('get', '/admin/attendance');
      expect(history.body.items[0].locker).toMatchObject({ id: key.id, label: '14' });
    });

    it('links a handed-out key to an open visit and keeps it after return and reuse', async () => {
      const memberId = await createMember('+96171111111');
      const key = await createKey('12');
      const visit = await checkIn({ memberId });
      const assigned = await admin('post', `/admin/lockers/${key.id}/assign`)
        .send({ attendanceId: visit.body.id });
      expect(assigned.status).toBe(200);
      expect(assigned.body).toMatchObject({ attendanceId: visit.body.id, holder: { id: memberId } });
      expect((await admin('post', `/admin/lockers/${key.id}/release`)).status).toBe(200);
      expect((await checkOut(visit.body.id)).status).toBe(200);
      const nextMember = await createMember('+96172222222');
      expect((await checkIn({ memberId: nextMember, lockerKeyId: key.id })).status).toBe(201);
      const history = await admin('get', '/admin/attendance');
      const previous = history.body.items.find((row: { id: string }) => row.id === visit.body.id);
      expect(previous.locker).toMatchObject({ id: key.id, label: '12' });
      expect(previous.checkedOutAt).not.toBeNull();
    });

    it('refuses a double check-out rather than closing twice', async () => {
      const memberId = await createMember('+96171111111');
      const opened = await checkIn({ memberId });

      const [first, second] = await Promise.all([
        checkOut(opened.body.id),
        checkOut(opened.body.id),
      ]);

      expect([first.status, second.status].sort()).toEqual([200, 409]);
      const row = mustExist(
        await ctx.prisma.orm.public.Attendance.where((visit) => visit.id.eq(opened.body.id)).first(),
        'visit',
      );
      expect(row.checkedOutAt).not.toBeNull();
    });

    it('records a forced check-out as a column, not a label', async () => {
      const memberId = await createMember('+96171111111');
      const opened = await checkIn({ memberId });

      const closed = await checkOut(opened.body.id, { force: true });
      expect(closed.body.forcedCheckout).toBe(true);

      const row = mustExist(
        await ctx.prisma.orm.public.Attendance.where((visit) => visit.id.eq(opened.body.id)).first(),
        'visit',
      );
      expect(row.forcedCheckout).toBe(true);
    });
  });

  /* ================================================================== */
  /* The board                                                           */
  /* ================================================================== */

  describe('the locker board', () => {
    it('derives IN_USE from the open assignment, and refuses to withdraw it', async () => {
      const memberId = await createMember('+96171111111');
      const key = await createKey('5');
      await checkIn({ memberId, lockerKeyId: key.id });

      const board = await admin('get', '/admin/lockers');
      expect(board.body[0].status).toBe('IN_USE');
      expect(board.body[0].holder.id).toBe(memberId);
      // There is no IN_USE to store: the row still says AVAILABLE, and the state
      // is what the open assignment means.
      expect(
        mustExist(
          await ctx.prisma.orm.public.LockerKeys.where((row) => row.id.eq(key.id)).first(),
          'key',
        ).state,
      ).toBe('AVAILABLE');

      const withdrawn = await admin('patch', `/admin/lockers/${key.id}/state`).send({
        state: 'OUT_OF_SERVICE',
      });
      expect(withdrawn.status).toBe(409);
      expect(withdrawn.body.error.code).toBe('INVALID_STATE');
    });

    it('refuses a second key on one visit', async () => {
      const memberId = await createMember('+96171111111');
      const first = await createKey('5');
      const second = await createKey('6');

      const opened = await checkIn({ memberId, lockerKeyId: first.id });
      expect(opened.status).toBe(201);

      // The frontend overwrote the visit's key here and orphaned the first one,
      // still marked in use with nothing pointing at it.
      const response = await admin('post', `/admin/lockers/${second.id}/assign`).send({
        attendanceId: opened.body.id,
      });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('INVALID_STATE');
      const openAssignments = await ctx.prisma.orm.public.LockerAssignments
        .where((assignment) => assignment.releasedAt.isNull())
        .aggregate((a) => ({ n: a.count() }));
      expect(openAssignments.n).toBe(1);
    });
  });

  /* ================================================================== */
  /* History — the thing the frontend destroyed                          */
  /* ================================================================== */

  it('keeps every holder of a key, in order, across a release', async () => {
    const rita = await createMember('+96171111111');
    const nadia = await createMember('+96172222222');
    const key = await createKey('14');

    const ritaVisit = await checkIn({ memberId: rita, lockerKeyId: key.id });
    expect(ritaVisit.status).toBe(201);
    await checkOut(ritaVisit.body.id);

    const nadiaVisit = await checkIn({ memberId: nadia, lockerKeyId: key.id });
    expect(nadiaVisit.status).toBe(201);

    const history = await admin('get', `/admin/lockers/${key.id}/assignments`);
    expect(history.status).toBe(200);
    expect(history.body.total).toBe(2);
    expect(history.body.items.map((row: { member: { id: string } }) => row.member.id)).toEqual([
      nadia,
      rita,
    ]);
    // The released row survives with its release stamped — the record the
    // frontend's `releaseLockerRow` erased by nulling the holder and the time.
    expect(history.body.items[0].releasedAt).toBeNull();
    expect(history.body.items[1].releasedAt).not.toBeNull();
  });

  /* ================================================================== */
  /* Class attendance, written by completion                             */
  /* ================================================================== */

  describe('class attendance at the door (§7)', () => {
    it('records attendance when reception admits her, and nothing before that', async () => {
      const { memberId, session, place } = await finishedClassWithPlace();

      // Nobody has been to the door yet.
      expect(
        mustExist(
          await ctx.prisma.orm.public.ClassEnrollments.where((row) => row.id.eq(place.id)).first(),
          'enrollment',
        ),
      ).toMatchObject({ status: 'ACCEPTED' });

      const admitted = await checkIn({ memberId, classSessionId: session.id });
      expect(admitted.status).toBe(201);

      expect(
        mustExist(
          await ctx.prisma.orm.public.ClassEnrollments.where((row) => row.id.eq(place.id)).first(),
          'enrollment',
        ),
      ).toMatchObject({ status: 'ATTENDED' });

      const visits = await ctx.prisma.orm.public.Attendance
        .where((visit) => visit.memberId.eq(memberId))
        .all();
      expect(visits).toHaveLength(1);
      expect(visits[0]!.classSessionId).toBe(session.id);
      // Server-generated, and the receptionist who made the call.
      expect(visits[0]!.recordedById).not.toBeNull();
    });

    it('never fabricates attendance for a member who did not come', async () => {
      const { memberId, session, place } = await finishedClassWithPlace();

      // The class runs its course without her.
      await complete(session.id);

      expect(
        mustExist(
          await ctx.prisma.orm.public.ClassEnrollments.where((row) => row.id.eq(place.id)).first(),
          'enrollment',
        ),
      ).toMatchObject({ status: 'ACCEPTED' });
      expect(place.status).not.toBe('ATTENDED');
      const visits = await ctx.prisma.orm.public.Attendance
        .where((visit) => visit.memberId.eq(memberId))
        .aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(0);
    });

    it('cannot record the same place twice', async () => {
      const { memberId, session } = await finishedClassWithPlace();

      const [first, second] = await Promise.all([
        checkIn({ memberId, classSessionId: session.id }),
        checkIn({ memberId, classSessionId: session.id }),
      ]);

      // One admission. The guard is on the status transition, so the loser
      // changes zero rows rather than writing a second record of her.
      expect([first.status, second.status].sort()).toEqual([201, 409]);
      const visits = await ctx.prisma.orm.public.Attendance
        .where((visit) => visit.memberId.eq(memberId))
        .aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(1);
    });

    it('refuses to admit her to a class that has not been confirmed', async () => {
      const { memberId, session } = await finishedClassWithPlace();
      await ctx.prisma.orm.public.ClassSessions.where((row) => row.id.eq(session.id)).update({
        status: 'OPEN',
      });

      const response = await checkIn({ memberId, classSessionId: session.id });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('INVALID_STATE');
      const visits = await ctx.prisma.orm.public.Attendance.aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(0);
    });

    it('lets a covered member in without a class-level payment row', async () => {
      const { memberId, session, place } = await finishedClassWithPlace();

      /**
       * The case the brief calls out: her membership paid for the class, so no
       * payment row was ever created. Looking for settlement evidence would lock
       * her out of a class she has already paid for.
       */
      const payments = await ctx.prisma.orm.public.Payments
        .where((payment) => payment.enrollmentId.eq(place.id))
        .aggregate((a) => ({ n: a.count() }));
      expect(payments.n).toBe(0);

      expect((await checkIn({ memberId, classSessionId: session.id })).status).toBe(201);
    });

    it('refuses an uncovered place that has not been paid for', async () => {
      const { memberId, session, place } = await finishedClassWithPlace();
      await ctx.prisma.orm.public.ClassEnrollments.where((row) => row.id.eq(place.id)).update({
        coveredByPlan: false,
      });
      await ctx.prisma.orm.public.Payments.create({
        memberId,
        purpose: 'CLASS',
        enrollmentId: place.id,
        amountMinor: 400_000n,
        currencyCode: asVarchar<3>('LBP'),
        status: 'PENDING_CASH',
        updatedAt: asTimestamp(new Date()),
      });

      // Choosing cash is not paying. The desk has not been handed the money.
      const response = await checkIn({ memberId, classSessionId: session.id });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('PAYMENT_NOT_PAYABLE');
      const visits = await ctx.prisma.orm.public.Attendance.aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(0);
    });

    it('admits her once the cash has actually been taken', async () => {
      const { memberId, session, place } = await finishedClassWithPlace();
      await ctx.prisma.orm.public.ClassEnrollments.where((row) => row.id.eq(place.id)).update({
        coveredByPlan: false,
      });
      await ctx.prisma.orm.public.Payments.create({
        memberId,
        purpose: 'CLASS',
        enrollmentId: place.id,
        amountMinor: 400_000n,
        currencyCode: asVarchar<3>('LBP'),
        status: 'PAID',
        paidAt: asTimestamp<NonNullable<Payment['paidAt']>>(new Date()),
        updatedAt: asTimestamp(new Date()),
      });

      expect((await checkIn({ memberId, classSessionId: session.id })).status).toBe(201);
    });

    it('keeps one physical visit across two classes on the same day', async () => {
      const { memberId, session } = await finishedClassWithPlace();
      const second = await ctx.prisma.orm.public.ClassSessions.create({
        title: { en: 'Yoga', ar: 'يوغا' },
        description: { en: 'Calm', ar: 'هادئ' },
        coachLabel: { en: 'Coach', ar: 'مدربة' },
        startsAt: asTimestamp<ClassSession['startsAt']>(new Date(Date.now() + 2 * 60 * 60 * 1000)),
        durationMinutes: 55,
        enrollmentDeadline: asTimestamp<ClassSession['enrollmentDeadline']>(
          new Date(Date.now() + 60 * 60 * 1000),
        ),
        minParticipants: 1,
        maxParticipants: 12,
        status: 'CONFIRMED',
        priceMinor: 400_000n,
        currencyCode: asVarchar<3>('LBP'),
        updatedAt: asTimestamp(new Date()),
      });
      await ctx.prisma.orm.public.ClassEnrollments.create({
        sessionId: second.id,
        memberId,
        status: 'ACCEPTED',
        coveredByPlan: true,
        source: 'ADMIN',
        confirmedAt: asTimestamp<NonNullable<ClassEnrollment['confirmedAt']>>(new Date()),
      });

      const first = await checkIn({ memberId, classSessionId: session.id });
      expect(first.status).toBe(201);
      const secondVisit = await checkIn({ memberId, classSessionId: second.id });
      expect(secondVisit.status).toBe(201);

      // She is one woman in one building: two classes, one visit (§7).
      const visits = await ctx.prisma.orm.public.Attendance
        .where((visit) => visit.memberId.eq(memberId))
        .aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(1);
      expect(secondVisit.body.id).toBe(first.body.id);
      // Both places were recorded as attended.
      const attended = await ctx.prisma.orm.public.ClassEnrollments
        .where((place) => place.memberId.eq(memberId))
        .where((place) => place.status.eq('ATTENDED'))
        .aggregate((a) => ({ n: a.count() }));
      expect(attended.n).toBe(2);
    });

    it('refuses to admit her to a class she has no place on', async () => {
      // A member with no reservation at all — finishedClassWithPlace already
      // used the usual number for the member who does hold one.
      const memberId = await createMember('+96173333333');
      const { session } = await finishedClassWithPlace();

      const response = await checkIn({ memberId, classSessionId: session.id });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('INVALID_STATE');
      const visits = await ctx.prisma.orm.public.Attendance.aggregate((a) => ({ n: a.count() }));
      expect(visits.n).toBe(0);
    });
  });

  /* ================================================================== */
  /* The desk's list                                                     */
  /* ================================================================== */

  it('filters the desk list to who is inside, and carries the member', async () => {
    const rita = await createMember('+96171111111');
    const nadia = await createMember('+96172222222');
    const opened = await checkIn({ memberId: rita });
    await checkIn({ memberId: nadia });
    await checkOut(opened.body.id);

    const inside = await admin('get', '/admin/attendance?currentlyInside=true');
    expect(inside.body.total).toBe(1);
    expect(inside.body.items[0].member).toEqual({
      id: nadia,
      displayName: 'Rita Khoury',
      phone: '+96172222222',
    });

    const all = await admin('get', '/admin/attendance');
    expect(all.body.total).toBe(2);
  });
});
