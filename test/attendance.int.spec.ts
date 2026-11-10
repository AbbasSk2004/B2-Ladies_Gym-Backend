import request from 'supertest';
import { hashPassword } from '../src/core/auth/password';
import {
  asTimestamp,
  asVarchar,
  type ClassEnrollment,
  type Attendance,
  type ClassSession,
  type InputJsonValue,
  type Payment,
  type Subscription,
} from '../src/core/prisma/types';
import { visitDateRange } from '../src/domain/attendance/attendance-time';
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
  let planId: string;
  const subscriptionFor = new Map<string, string>();

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    subscriptionFor.clear();
    const plan = await createPlan('Gym');
    planId = plan.id;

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
      fatherName: asVarchar<80>(`Elias ${phone.replace(/\D/g, '').replace(/\d/g, digit => String.fromCharCode(65 + Number(digit)))}`),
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
    const subscription = await createSubscription(member.id, planId);
    subscriptionFor.set(member.id, subscription.id);
    return member.id;
  }

  function createPlan(name: string) {
    return ctx.prisma.orm.public.MembershipPlans.create({
      name: { en: name, ar: name }, description: { en: '', ar: '' }, period: 'MONTHLY',
      durationDays: 30, priceMinor: 5500n, currencyCode: asVarchar<3>('USD'),
      entitlementMode: 'NONE', benefits: [], limitations: [], status: 'PUBLISHED', updatedAt: asTimestamp(new Date()),
    });
  }

  function createSubscription(memberId: string, selectedPlanId: string, status: Subscription['status'] = 'ACTIVE', name = 'Gym') {
    return ctx.prisma.orm.public.Subscriptions.create({
      memberId, planId: selectedPlanId, planNameSnapshot: { en: name, ar: name },
      priceAtPurchaseMinor: 5500n, currencyAtPurchaseCode: asVarchar<3>('USD'), durationDaysAtPurchase: 30,
      entitlementSnapshot: { mode: 'NONE' }, status,
      startsAt: asTimestamp<NonNullable<Subscription['startsAt']>>(new Date(Date.now() - DAY)), endsAt: asTimestamp<NonNullable<Subscription['endsAt']>>(new Date(Date.now() + 30 * DAY)),
      updatedAt: asTimestamp(new Date()),
    });
  }

  function createKey(label: string, state: 'AVAILABLE' | 'OUT_OF_SERVICE' = 'AVAILABLE') {
    return ctx.prisma.orm.public.LockerKeys.create({
      label: asVarchar<32>(label),
      state,
      updatedAt: asTimestamp(new Date()),
    });
  }

  const admin = (method: 'get' | 'post' | 'patch' | 'delete', url: string) =>
    request(ctx.app.getHttpServer())[method](`${API}${url}`)
      .set(CSRF_HEADERS)
      .set('Cookie', adminCookies);

  const checkIn = (body: Record<string, unknown>) => admin('post', '/admin/attendance/check-in').send({
    subscriptionId: subscriptionFor.get(String(body.memberId)), ...body,
  });
  const checkOut = (id: string, body: Record<string, unknown> = {}) =>
    admin('post', `/admin/attendance/${id}/check-out`).send(body);

  /** One class currently running with one confirmed place on it. */
  async function classWithPlace() {
    const memberId = await createMember('+96171111111');
    const session = await ctx.prisma.orm.public.ClassSessions.create({
      title: { en: 'Pilates', ar: 'بيلاتس' },
      description: { en: 'Low impact', ar: 'هادئ' },
      coachLabel: { en: 'Coach', ar: 'مدربة' },
      startsAt: asTimestamp<ClassSession['startsAt']>(new Date(Date.now() - 15 * 60 * 1000)),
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
    it('opens a visit against the selected active subscription and snapshots its plan', async () => {
      const memberId = await createMember('+96171111111');

      const response = await checkIn({ memberId });
      expect(response.status).toBe(201);
      expect(response.body.isInside).toBe(true);
      expect(response.body.member.displayName).toBe('Rita Khoury');
      expect(response.body.membership.status).toBe('ACTIVE');
      expect(response.body.subscriptionId).toBe(subscriptionFor.get(memberId));
      expect(response.body.planId).toBe(planId);
      expect(response.body.planNameSnapshot).toEqual({ en: 'Gym', ar: 'Gym' });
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
      expect(board.body.items).toHaveLength(1);
      expect(board.body.items[0]).toMatchObject({ status: 'AVAILABLE', holder: null });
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

    it('rejects the removed force check-out field', async () => {
      const memberId = await createMember('+96171111111');
      const opened = await checkIn({ memberId });

      const closed = await checkOut(opened.body.id, { force: true });
      expect(closed.status).toBe(422);

      const row = mustExist(
        await ctx.prisma.orm.public.Attendance.where((visit) => visit.id.eq(opened.body.id)).first(),
        'visit',
      );
      expect(row.forcedCheckout).toBe(false);
      expect(row.checkedOutAt).toBeNull();
    });
  });

  /* ================================================================== */
  /* The board                                                           */
  /* ================================================================== */

  describe('the locker board', () => {
    it('defaults to ten rows and sorts numeric keys naturally before paging', async () => {
      for (let label = 20; label >= 1; label--) await createKey(String(label));
      const first = await admin('get', '/admin/lockers');
      const second = await admin('get', '/admin/lockers').query({ page: 2 });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ total: 20, page: 1, pageSize: 10, hasMore: true });
      expect(first.body.items.map((key: { label: string }) => key.label))
        .toEqual(Array.from({ length: 10 }, (_, i) => String(i + 1)));
      expect(second.body).toMatchObject({ total: 20, page: 2, pageSize: 10, hasMore: false });
      expect(second.body.items.map((key: { label: string }) => key.label))
        .toEqual(Array.from({ length: 10 }, (_, i) => String(i + 11)));
      const all = await admin('get', '/admin/lockers').query({ pageSize: 100 });
      expect(all.body.items).toHaveLength(20);
      expect(all.body.hasMore).toBe(false);
      const pastEnd = await admin('get', '/admin/lockers').query({ page: 3 });
      expect(pastEnd.body).toMatchObject({ items: [], total: 20, page: 3, pageSize: 10, hasMore: false });
    });

    it('searches key numbers and labels with normalized q/search and literal LIKE characters', async () => {
      for (const label of ['2', '12', '20', 'Locker 2', 'Locker 10', 'Locker 50%_\\', 'Locker 500X', 'خزانة ٢']) {
        await createKey(label);
      }
      const numbered = await admin('get', '/admin/lockers').query({ q: '  2  ' });
      expect(numbered.status).toBe(200);
      expect(numbered.body.total).toBe(4);
      expect(numbered.body.items.map((key: { label: string }) => key.label)).toEqual(['2', '12', '20', 'Locker 2']);
      const labels = await admin('get', '/admin/lockers').query({ search: '  lOcKeR\t  ' });
      expect(labels.body.items.map((key: { label: string }) => key.label)).toEqual(['Locker 2', 'Locker 10', 'Locker 50%_\\', 'Locker 500X']);
      const literal = await admin('get', '/admin/lockers').query({ q: '50%_\\' });
      expect(literal.body.items.map((key: { label: string }) => key.label)).toEqual(['Locker 50%_\\']);
      const arabic = await admin('get', '/admin/lockers').query({ q: '  خزانة\t ٢  ' });
      expect(arabic.body.items.map((key: { label: string }) => key.label)).toEqual(['خزانة ٢']);
      const cleared = await admin('get', '/admin/lockers').query({ q: ' \t ' });
      expect(cleared.body.total).toBe(8);
      const none = await admin('get', '/admin/lockers').query({ q: 'missing' });
      expect(none.body).toMatchObject({ items: [], total: 0, page: 1, pageSize: 10, hasMore: false });
    });

    it('combines search and derived status before paging and refreshes after key mutations', async () => {
      for (let label = 20; label >= 1; label--) await createKey(String(label));
      const keys = (await admin('get', '/admin/lockers').query({ pageSize: 100 })).body.items;
      const memberId = await createMember('+96171111111');
      const visit = await checkIn({ memberId });
      const held = keys.find((key: { label: string }) => key.label === '12');
      const withdrawn = keys.find((key: { label: string }) => key.label === '20');
      expect((await admin('post', `/admin/lockers/${held.id}/assign`).send({ attendanceId: visit.body.id })).status).toBe(200);
      expect((await admin('patch', `/admin/lockers/${withdrawn.id}/state`).send({ state: 'OUT_OF_SERVICE' })).status).toBe(200);
      const available = await admin('get', '/admin/lockers').query({ status: 'AVAILABLE', page: 2 });
      expect(available.body).toMatchObject({ total: 18, page: 2, pageSize: 10, hasMore: false });
      expect(available.body.items.map((key: { label: string }) => key.label)).toEqual(['11', '13', '14', '15', '16', '17', '18', '19']);
      for (const status of ['IN_USE', 'OCCUPIED']) {
        const occupied = await admin('get', '/admin/lockers').query({ status, q: '  2  ' });
        expect(occupied.status).toBe(200);
        expect(occupied.body.total).toBe(1);
        expect(occupied.body.items[0]).toMatchObject({ id: held.id, status: 'IN_USE', holder: { id: memberId } });
      }
      const out = await admin('get', '/admin/lockers').query({ status: 'OUT_OF_SERVICE' });
      expect(out.body.total).toBe(1);
      expect(out.body.items[0].id).toBe(withdrawn.id);
      expect((await admin('post', `/admin/lockers/${held.id}/release`)).status).toBe(200);
      expect((await admin('get', '/admin/lockers').query({ status: 'IN_USE' })).body.total).toBe(0);
      expect((await admin('patch', `/admin/lockers/${withdrawn.id}/state`).send({ state: 'AVAILABLE' })).status).toBe(200);
      expect((await admin('get', '/admin/lockers').query({ status: 'AVAILABLE' })).body.total).toBe(20);
      expect((await admin('patch', `/admin/lockers/${held.id}`).send({ label: 'Key 12' })).status).toBe(200);
      expect((await admin('get', '/admin/lockers').query({ q: 'key 12' })).body.total).toBe(1);
      expect((await admin('post', '/admin/lockers').send({ label: '21' })).status).toBe(201);
      expect((await admin('get', '/admin/lockers')).body.total).toBe(21);
    });

    it('rejects invalid locker filters and pagination at the HTTP boundary', async () => {
      for (const query of [{ status: 'UNKNOWN' }, { page: 0 }, { pageSize: 101 }, { q: 'x'.repeat(121) }, { search: 'x'.repeat(121) }]) {
        expect((await admin('get', '/admin/lockers').query(query)).status).toBe(422);
      }
    });

    it('derives IN_USE from the open assignment, and refuses to withdraw it', async () => {
      const memberId = await createMember('+96171111111');
      const key = await createKey('5');
      await checkIn({ memberId, lockerKeyId: key.id });

      const board = await admin('get', '/admin/lockers');
      expect(board.body.items[0].status).toBe('IN_USE');
      expect(board.body.items[0].holder.id).toBe(memberId);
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
  /* Class attendance, recorded at the door                              */
  /* ================================================================== */

  describe('class attendance at the door (§7)', () => {
    it('rejects an ended class still stored as CONFIRMED without recording attendance or taking a key', async () => {
      const { memberId, session, place } = await classWithPlace();
      const key = await createKey('14');
      await ctx.prisma.orm.public.ClassSessions.where({ id: session.id }).update({
        startsAt: asTimestamp<ClassSession['startsAt']>(new Date(Date.now() - session.durationMinutes * 60_000)),
      });

      const response = await checkIn({ memberId, classSessionId: session.id, lockerKeyId: key.id });
      expect(response.status).toBe(409);
      expect(response.body.error).toMatchObject({ code: 'INVALID_STATE', message: 'That class has already ended' });
      expect(mustExist(await ctx.prisma.orm.public.ClassEnrollments.first({ id: place.id }), 'enrollment').status).toBe('ACCEPTED');
      expect((await ctx.prisma.orm.public.Attendance.aggregate((a) => ({ n: a.count() }))).n).toBe(0);
      expect((await ctx.prisma.orm.public.LockerAssignments.aggregate((a) => ({ n: a.count() }))).n).toBe(0);
      expect(mustExist(await ctx.prisma.orm.public.ClassSessions.first({ id: session.id }), 'session').status).toBe('CONFIRMED');
    });

    it('records attendance when reception admits her, and nothing before that', async () => {
      const { memberId, session, place } = await classWithPlace();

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
      const { memberId, session, place } = await classWithPlace();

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
      const { memberId, session } = await classWithPlace();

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
      const { memberId, session } = await classWithPlace();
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
      const { memberId, session, place } = await classWithPlace();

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
      const { memberId, session, place } = await classWithPlace();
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
      const { memberId, session, place } = await classWithPlace();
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
      const { memberId, session } = await classWithPlace();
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
      // A member with no reservation at all — classWithPlace already
      // used the usual number for the member who does hold one.
      const memberId = await createMember('+96173333333');
      const { session } = await classWithPlace();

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

  describe('attendance corrections and history', () => {
    it('requires the member’s active subscription and rejects future check-ins', async () => {
      const memberId = await createMember('+96171111111');
      const otherMember = await createMember('+96172222222');
      expect((await checkIn({ memberId, subscriptionId: subscriptionFor.get(otherMember) })).status).toBe(409);
      expect((await checkIn({ memberId, subscriptionId: null })).status).toBe(422);
      expect((await checkIn({ memberId, checkedInAt: new Date(Date.now() + 120_000).toISOString() })).status).toBe(422);
      await ctx.prisma.orm.public.Subscriptions.where({ id: subscriptionFor.get(memberId)! }).update({ status: 'EXPIRED' });
      expect((await checkIn({ memberId })).body.error.code).toBe('MEMBERSHIP_NOT_ACTIVE');
      expect((await ctx.prisma.orm.public.Attendance.aggregate((a) => ({ n: a.count() }))).n).toBe(0);
    });

    it('allows a backdated visit and check-out, rejecting future or reversed check-outs', async () => {
      const memberId = await createMember('+96171111111');
      const key = await createKey('21');
      const checkedInAt = new Date(Date.now() - 3_600_000).toISOString();
      const opened = await checkIn({ memberId, lockerKeyId: key.id, checkedInAt });
      expect(opened.status).toBe(201);
      expect(opened.body.checkedInAt).toBe(checkedInAt);
      expect((await checkOut(opened.body.id, { checkedOutAt: new Date(Date.now() + 120_000).toISOString() })).status).toBe(422);
      expect((await checkOut(opened.body.id, { checkedOutAt: new Date(Date.parse(checkedInAt) - 1).toISOString() })).status).toBe(422);
      const checkedOutAt = new Date(Date.now() - 1_800_000).toISOString();
      const closed = await checkOut(opened.body.id, { checkedOutAt });
      expect(closed.status).toBe(200);
      expect(closed.body.checkedOutAt).toBe(checkedOutAt);
      expect((await admin('get', '/admin/lockers')).body.items[0].status).toBe('AVAILABLE');
    });

    it('swaps keys and changes plans atomically, rolling back when the new key is occupied', async () => {
      const memberId = await createMember('+96171111111');
      const secondMember = await createMember('+96172222222');
      const secondPlan = await createPlan('Pilates');
      const subscription = await createSubscription(memberId, secondPlan.id, 'ACTIVE', 'Pilates');
      const first = await createKey('1');
      const second = await createKey('2');
      const occupied = await createKey('3');
      const opened = await checkIn({ memberId, lockerKeyId: first.id });
      await checkIn({ memberId: secondMember, lockerKeyId: occupied.id });
      const earlier = new Date(Date.now() - 3_600_000).toISOString();
      const failed = await admin('patch', `/admin/attendance/${opened.body.id}`).send({ lockerKeyId: occupied.id, checkedInAt: earlier, subscriptionId: subscription.id });
      expect(failed.status).toBe(409);
      const unchanged = await ctx.prisma.orm.public.Attendance.first({ id: opened.body.id });
      expect(unchanged!.planId).toBe(planId);
      expect((await admin('get', '/admin/lockers')).body.items.find((key: { id: string }) => key.id === first.id).status).toBe('IN_USE');

      const edited = await admin('patch', `/admin/attendance/${opened.body.id}`).send({ lockerKeyId: second.id, checkedInAt: earlier, subscriptionId: subscription.id });
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({ checkedInAt: earlier, planId: secondPlan.id, planNameSnapshot: { en: 'Pilates', ar: 'Pilates' }, locker: { id: second.id } });
      const board = (await admin('get', '/admin/lockers')).body.items;
      expect(board.find((key: { id: string }) => key.id === first.id).status).toBe('AVAILABLE');
      expect(board.find((key: { id: string }) => key.id === second.id).status).toBe('IN_USE');
      expect((await admin('patch', `/admin/attendance/${opened.body.id}`).send({ checkedInAt: new Date(Date.now() + 120_000).toISOString() })).status).toBe(422);
      expect((await admin('patch', `/admin/attendance/${opened.body.id}`).send({ lockerKeyId: second.id })).status).toBe(200);
      expect((await admin('patch', `/admin/attendance/${opened.body.id}`).send({ lockerKeyId: null })).body.locker).toBeNull();
      expect((await ctx.prisma.orm.public.LockerAssignments.where({ attendanceId: opened.body.id }).where((row) => row.releasedAt.isNull()).aggregate((a) => ({ n: a.count() }))).n).toBe(0);
    });

    it('permanently deletes a mistaken active visit and releases its key', async () => {
      const memberId = await createMember('+96171111111');
      const key = await createKey('9');
      const opened = await checkIn({ memberId, lockerKeyId: key.id });
      expect((await admin('delete', `/admin/attendance/${opened.body.id}`)).status).toBe(204);
      expect(await ctx.prisma.orm.public.Attendance.first({ id: opened.body.id })).toBeNull();
      expect((await ctx.prisma.orm.public.LockerAssignments.where({ attendanceId: opened.body.id }).aggregate((a) => ({ n: a.count() }))).n).toBe(0);
      expect((await admin('get', '/admin/lockers')).body.items[0].status).toBe('AVAILABLE');
      expect((await checkIn({ memberId, lockerKeyId: key.id })).status).toBe(201);
    });

    it('edits historical times, an expired plan and a key label without changing the locker board', async () => {
      const memberId = await createMember('+96171111111');
      const key = await createKey('8');
      const originalIn = new Date(Date.now() - 3_600_000).toISOString();
      const opened = await checkIn({ memberId, lockerKeyId: key.id, checkedInAt: originalIn });
      await checkOut(opened.body.id);
      await ctx.prisma.orm.public.Subscriptions.where({ id: subscriptionFor.get(memberId)! }).update({ status: 'EXPIRED' });
      const plan = await createPlan('Historical');
      const subscription = await createSubscription(memberId, plan.id, 'EXPIRED', 'Historical');
      await checkIn({ memberId, subscriptionId: (await createSubscription(memberId, planId)).id, lockerKeyId: key.id });
      const checkedInAt = new Date(Date.now() - 7_200_000).toISOString();
      const checkedOutAt = new Date(Date.now() - 1_800_000).toISOString();
      const edited = await admin('patch', `/admin/attendance/${opened.body.id}`).send({ checkedInAt, checkedOutAt, subscriptionId: subscription.id, lockerKeyLabel: 'Old key' });
      expect(edited.status).toBe(200);
      expect(edited.body).toMatchObject({ checkedInAt, checkedOutAt, planId: plan.id, locker: { label: 'Old key' } });
      expect((await admin('get', '/admin/lockers')).body.items[0].status).toBe('IN_USE');
      expect((await admin('patch', `/admin/attendance/${opened.body.id}`).send({ checkedOutAt: new Date(Date.parse(checkedInAt) - 1).toISOString() })).status).toBe(422);
      expect((await admin('patch', `/admin/attendance/${opened.body.id}`).send({ checkedOutAt: new Date(Date.now() + 120_000).toISOString() })).status).toBe(422);
      expect((await admin('delete', `/admin/attendance/${opened.body.id}`)).status).toBe(204);
      expect((await admin('get', '/admin/lockers')).body.items[0].status).toBe('IN_USE');
    });

    it('filters completed history in PostgreSQL by Beirut day, dates, literal member search and plan with ten rows per page', async () => {
      const memberId = await createMember('+96171111111');
      const otherMember = await createMember('+96172222222');
      const member = await ctx.prisma.orm.public.Members.select('userId').first({ id: memberId });
      const other = await ctx.prisma.orm.public.Members.select('userId').first({ id: otherMember });
      await ctx.prisma.orm.public.Users.where({ id: member!.userId }).update({ displayName: asVarchar<160>('Rita 100%') });
      await ctx.prisma.orm.public.Users.where({ id: other!.userId }).update({ displayName: asVarchar<160>('Nadia') });
      const range = visitDateRange({ history: 'recent' })!;
      const timestamp = asTimestamp<Attendance['checkedInAt']>(range.from.toISOString());
      for (let index = 0; index < 12; index++) {
        await ctx.prisma.orm.public.Attendance.create({ memberId, planId, subscriptionId: subscriptionFor.get(memberId)!,
          planNameSnapshot: { en: 'Gym', ar: 'Gym' }, checkedInAt: timestamp, checkedOutAt: timestamp });
      }
      await ctx.prisma.orm.public.Attendance.create({ memberId, planId,
        checkedInAt: asTimestamp<Attendance['checkedInAt']>(new Date(range.from.getTime() - DAY)), checkedOutAt: asTimestamp<NonNullable<Attendance['checkedOutAt']>>(new Date(range.from.getTime() - DAY)) });
      await ctx.prisma.orm.public.Attendance.create({ memberId: otherMember, checkedInAt: timestamp, checkedOutAt: timestamp });
      await ctx.prisma.orm.public.Attendance.create({ memberId: otherMember, checkedInAt: timestamp });
      const recent = await admin('get', `/admin/attendance?history=recent&q=Rita&planId=${planId}&pageSize=100`);
      expect(recent.status).toBe(200);
      expect(recent.body).toMatchObject({ total: 12, page: 1, pageSize: 10, hasMore: true });
      expect(recent.body.items).toHaveLength(10);
      const second = await admin('get', `/admin/attendance?history=recent&q=Rita&planId=${planId}&page=2`);
      expect(second.body.items).toHaveLength(2);
      expect(new Set([...recent.body.items, ...second.body.items].map((row: { id: string }) => row.id)).size).toBe(12);
      expect((await admin('get', '/admin/attendance?history=recent&q=%25')).body.total).toBe(12);
      expect((await admin('get', '/admin/attendance?history=recent&q=Unknown')).body.total).toBe(0);
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Beirut', year: 'numeric', month: '2-digit', day: '2-digit' }).format(range.from);
      const record = await admin('get', `/admin/attendance?history=record&from=${day}&to=${day}&q=Rita&planId=${planId}`);
      expect(record.status).toBe(200);
      expect(record.body.total).toBe(12);
      expect((await admin('get', '/admin/attendance?history=record&from=2026-10-24&to=2026-10-23')).status).toBe(422);
      expect((await admin('get', '/admin/attendance?history=record&from=2026-02-30')).status).toBe(422);
    });
  });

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
