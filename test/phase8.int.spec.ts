import request from 'supertest';
import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { hashPassword } from '../src/core/auth/password';
import { asTimestamp, asVarchar, type InputJsonValue } from '../src/core/prisma/types';
import { CSRF_HEADERS, createTestApp, resetDatabase, type TestContext } from './helpers/test-app';

const API = '/api/v1';

/** A `Date` as the branded timestamptz text the contract's write payload takes. */
const ts = (value: Date | string): TimestamptzString<6> =>
  asTimestamp<TimestamptzString<6>>(value);

/**
 * Phase 8 — programmes, progress, notifications.
 *
 * The screens are ordinary CRUD, and what is worth proving is not that a day can
 * be created but the rules around it: that every write is scoped to the caller,
 * that a foreign id is indistinguishable from a missing one, and that the two
 * places where the database — not the service — decides (one plan per member,
 * one weigh-in per day) behave the way the services assume.
 */
describe('programmes, progress and notifications (integration)', () => {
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
      updatedAt: ts(new Date()),
    });
    await ctx.prisma.orm.public.Credentials.create({
      userId: admin.id,
      passwordHash: asVarchar<255>(hash),
      params: params as unknown as InputJsonValue,
      updatedAt: ts(new Date()),
    });

    const login = await request(ctx.app.getHttpServer())
      .post(`${API}/admin/auth/login`)
      .set(CSRF_HEADERS)
      .send({ email: 'admin@test.example', password: 'AdminPass!2345678' });
    expect(login.status).toBe(200);
    adminCookies = login.headers['set-cookie'] as unknown as string[];
  });

  async function signUpMember(phone: string, firstName = 'Rita') {
    const response = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/signup`)
      .set(CSRF_HEADERS)
      .send({
        firstName,
        fatherName: 'Elias',
        familyName: 'Khoury',
        phone,
        password: 'Str0ngPass!23',
        confirmPassword: 'Str0ngPass!23',
      });
    expect(response.status).toBe(201);

    const user = await ctx.prisma.orm.public.Users
      .where((row) => row.phoneNormalized.eq(asVarchar<20>(phone)))
      .include('members')
      .first();
    if (!user) throw new Error('member not found');
    return {
      memberId: user.members!.id,
      userId: user.id,
      cookies: response.headers['set-cookie'] as unknown as string[],
    };
  }

  /* ================================================================== */
  /* Programme                                                           */
  /* ================================================================== */

  describe('programme', () => {
    it('starts empty, and is built a day and an exercise at a time', async () => {
      const member = await signUpMember('+96171111111');

      const empty = await request(ctx.app.getHttpServer())
        .get(`${API}/me/program`)
        .set('Cookie', member.cookies);
      expect(empty.status).toBe(200);
      expect(empty.body).toEqual({ plan: null, days: [] });

      const named = await request(ctx.app.getHttpServer())
        .post(`${API}/me/program`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ name: '  Summer split  ' });
      expect(named.status).toBe(200);
      expect(named.body.plan.name).toBe('Summer split');

      const withDay = await request(ctx.app.getHttpServer())
        .post(`${API}/me/program/days`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ weekday: 'MON', title: 'Lower body' });
      expect(withDay.status).toBe(201);
      expect(withDay.body.days).toHaveLength(1);
      expect(withDay.body.days[0].position).toBe(0);

      const dayId = withDay.body.days[0].id as string;

      const withExercise = await request(ctx.app.getHttpServer())
        .post(`${API}/me/program/days/${dayId}/exercises`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ name: 'Back squat', sets: 4, reps: 8, weightKg: 42.5, notes: 'Slow down' });

      expect(withExercise.status).toBe(201);
      const exercise = withExercise.body.days[0].exercises[0];
      expect(exercise).toMatchObject({ name: 'Back squat', sets: 4, reps: 8, position: 0 });
      // A decimal, not a float: 42.5 must not come back as 42.499999999999996.
      expect(exercise.weightKg).toBe('42.50');
    });

    it('renames the existing programme rather than orphaning its days', async () => {
      const member = await signUpMember('+96171111111');

      await request(ctx.app.getHttpServer())
        .post(`${API}/me/program`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ name: 'First' })
        .expect(200);
      await request(ctx.app.getHttpServer())
        .post(`${API}/me/program/days`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ weekday: 'TUE', title: 'Push' })
        .expect(201);

      const renamed = await request(ctx.app.getHttpServer())
        .post(`${API}/me/program`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ name: 'Second' })
        .expect(200);

      // The frontend replaced the whole plan object, which left every day
      // pointing at an id that no longer existed and emptied the screen.
      expect(renamed.body.plan.name).toBe('Second');
      expect(renamed.body.days).toHaveLength(1);
      const { n: planCount } = await ctx.prisma.orm.public.WorkoutPlans
        .where({ memberId: member.memberId })
        .aggregate((aggregate) => ({ n: aggregate.count() }));
      expect(planCount).toBe(1);
    });

    it('refuses a day or exercise belonging to another member', async () => {
      const rita = await signUpMember('+96171111111', 'Rita');
      const nadia = await signUpMember('+96172222222', 'Nadia');

      await request(ctx.app.getHttpServer())
        .post(`${API}/me/program`)
        .set(CSRF_HEADERS)
        .set('Cookie', rita.cookies)
        .send({ name: 'Rita plan' })
        .expect(200);
      const created = await request(ctx.app.getHttpServer())
        .post(`${API}/me/program/days`)
        .set(CSRF_HEADERS)
        .set('Cookie', rita.cookies)
        .send({ weekday: 'MON', title: 'Legs' })
        .expect(201);

      const ritaDayId = created.body.days[0].id as string;

      // Nadia naming Rita's day is a 404, not an edit — the id in the path is
      // resolved through Nadia's own plan, and she has none.
      const asNadia = () =>
        request(ctx.app.getHttpServer());
      const rename = await asNadia()
        .patch(`${API}/me/program/days/${ritaDayId}`)
        .set(CSRF_HEADERS)
        .set('Cookie', nadia.cookies)
        .send({ weekday: 'FRI', title: 'Taken over' });
      expect(rename.status).toBe(404);

      const remove = await asNadia()
        .delete(`${API}/me/program/days/${ritaDayId}`)
        .set(CSRF_HEADERS)
        .set('Cookie', nadia.cookies);
      expect(remove.status).toBe(404);

      const addExercise = await asNadia()
        .post(`${API}/me/program/days/${ritaDayId}/exercises`)
        .set(CSRF_HEADERS)
        .set('Cookie', nadia.cookies)
        .send({ name: 'Plank', sets: 3, reps: 30 });
      expect(addExercise.status).toBe(404);

      const untouched = await ctx.prisma.orm.public.WorkoutDays.first({ id: ritaDayId });
      expect(untouched).not.toBeNull();
      expect(untouched!.title).toBe('Legs');
      expect(untouched!.weekday).toBe('MON');
    });

    it('removes a day and everything on it, in one step', async () => {
      const member = await signUpMember('+96171111111');

      await request(ctx.app.getHttpServer())
        .post(`${API}/me/program`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ name: 'Plan' })
        .expect(200);
      const created = await request(ctx.app.getHttpServer())
        .post(`${API}/me/program/days`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ weekday: 'WED', title: 'Pull' })
        .expect(201);

      const dayId = created.body.days[0].id as string;
      await request(ctx.app.getHttpServer())
        .post(`${API}/me/program/days/${dayId}/exercises`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ name: 'Row', sets: 3, reps: 12 })
        .expect(201);

      const after = await request(ctx.app.getHttpServer())
        .delete(`${API}/me/program/days/${dayId}`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .expect(200);

      expect(after.body.days).toHaveLength(0);
      const { n: exerciseCount } = await ctx.prisma.orm.public.Exercises.aggregate(
        (aggregate) => ({ n: aggregate.count() }),
      );
      expect(exerciseCount).toBe(0);
    });

    it('is not reachable without a member session', async () => {
      expect((await request(ctx.app.getHttpServer()).get(`${API}/me/program`)).status).toBe(401);

      const admin = await request(ctx.app.getHttpServer())
        .get(`${API}/me/program`)
        .set('Cookie', adminCookies);
      // An admin cookie is a different audience; it does not open a member route.
      expect(admin.status).toBe(401);
    });

    it('refuses a mutating call with no CSRF header', async () => {
      const member = await signUpMember('+96171111111');
      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/me/program`)
        .set('Cookie', member.cookies)
        .send({ name: 'Plan' });
      expect(response.status).toBe(403);
    });
  });

  /* ================================================================== */
  /* Progress                                                            */
  /* ================================================================== */

  describe('progress', () => {
    it('logs one reading per day, and corrects it on a second call', async () => {
      const member = await signUpMember('+96171111111');

      const first = await request(ctx.app.getHttpServer())
        .put(`${API}/me/weight-entries`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ date: '2026-01-05', weightKg: 62.4, note: 'Morning' });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ date: '2026-01-05', weightKg: '62.40' });

      const corrected = await request(ctx.app.getHttpServer())
        .put(`${API}/me/weight-entries`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .send({ date: '2026-01-05', weightKg: 61.9 });
      expect(corrected.status).toBe(200);
      expect(corrected.body.id).toBe(first.body.id);
      expect(corrected.body.weightKg).toBe('61.90');

      // One row, not two: the unique index decided it, not the request.
      const { n: weightCount } = await ctx.prisma.orm.public.WeightEntries
        .where({ memberId: member.memberId })
        .aggregate((aggregate) => ({ n: aggregate.count() }));
      expect(weightCount).toBe(1);
    });

    it('returns the member own readings, newest first', async () => {
      const member = await signUpMember('+96171111111');

      for (const [date, weightKg] of [
        ['2026-01-01', 64],
        ['2026-02-01', 63],
        ['2026-03-01', 62],
      ] as const) {
        await request(ctx.app.getHttpServer())
          .put(`${API}/me/weight-entries`)
          .set(CSRF_HEADERS)
          .set('Cookie', member.cookies)
          .send({ date, weightKg })
          .expect(200);
      }

      const listed = await request(ctx.app.getHttpServer())
        .get(`${API}/me/weight-entries`)
        .set('Cookie', member.cookies)
        .expect(200);

      expect(listed.body.total).toBe(3);
      expect(listed.body.items.map((item: { date: string }) => item.date)).toEqual([
        '2026-03-01',
        '2026-02-01',
        '2026-01-01',
      ]);
    });

    it('cannot read or delete another member reading', async () => {
      const rita = await signUpMember('+96171111111', 'Rita');
      const nadia = await signUpMember('+96172222222', 'Nadia');

      const created = await request(ctx.app.getHttpServer())
        .put(`${API}/me/weight-entries`)
        .set(CSRF_HEADERS)
        .set('Cookie', rita.cookies)
        .send({ date: '2026-01-05', weightKg: 62 })
        .expect(200);

      const listed = await request(ctx.app.getHttpServer())
        .get(`${API}/me/weight-entries`)
        .set('Cookie', nadia.cookies)
        .expect(200);
      expect(listed.body.total).toBe(0);

      expect(
        (
          await request(ctx.app.getHttpServer())
            .delete(`${API}/me/weight-entries/${created.body.id}`)
            .set(CSRF_HEADERS)
            .set('Cookie', nadia.cookies)
        ).status,
      ).toBe(404);
      const { n: remainingWeights } = await ctx.prisma.orm.public.WeightEntries.aggregate(
        (aggregate) => ({ n: aggregate.count() }),
      );
      expect(remainingWeights).toBe(1);
    });

    it('rejects a weight that is not a real figure, and a date that is not a day', async () => {
      const member = await signUpMember('+96171111111');

      for (const body of [
        { date: '2026-01-05', weightKg: 0 },
        { date: '2026-01-05', weightKg: -3 },
        { date: '05/01/2026', weightKg: 62 },
        { date: '2026-01-05T09:30:00Z', weightKg: 62 },
      ]) {
        const response = await request(ctx.app.getHttpServer())
          .put(`${API}/me/weight-entries`)
          .set(CSRF_HEADERS)
          .set('Cookie', member.cookies)
          .send(body);
        expect(response.status).toBe(422);
      }
    });
  });

  /* ================================================================== */
  /* Notifications                                                       */
  /* ================================================================== */

  describe('notifications', () => {
    /** Written directly: nothing in the API creates a notice, by design. */
    async function pushNotice(memberId: string, dedupeKey: string) {
      return ctx.prisma.orm.public.Notifications.create({
        memberId,
        _type: 'MEMBERSHIP_EXPIRING',
        dedupeKey: asVarchar<128>(dedupeKey),
        data: { subscriptionId: dedupeKey },
      });
    }

    it('lists newest first and reports a total that spans every page', async () => {
      const member = await signUpMember('+96171111111');
      for (const key of ['a', 'b', 'c']) await pushNotice(member.memberId, key);

      const page = await request(ctx.app.getHttpServer())
        .get(`${API}/me/notifications?pageSize=2`)
        .set('Cookie', member.cookies)
        .expect(200);

      expect(page.body.page.total).toBe(3);
      expect(page.body.page.items).toHaveLength(2);
      expect(page.body.page.hasMore).toBe(true);
      // The badge counts every unread notice, not the two on this page.
      expect(page.body.unreadCount).toBe(3);
    });

    it('marks one read, then all, and never moves a timestamp it already set', async () => {
      const member = await signUpMember('+96171111111');
      const first = await pushNotice(member.memberId, 'a');
      await pushNotice(member.memberId, 'b');

      await request(ctx.app.getHttpServer())
        .post(`${API}/me/notifications/${first.id}/read`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .expect(204);

      const readAt = (await ctx.prisma.orm.public.Notifications.first({ id: first.id }))!.readAt;
      expect(readAt).not.toBeNull();

      // Idempotent: the second press is a success and changes nothing.
      await request(ctx.app.getHttpServer())
        .post(`${API}/me/notifications/${first.id}/read`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .expect(204);
      expect(
        (await ctx.prisma.orm.public.Notifications.first({ id: first.id }))!.readAt,
      ).toEqual(readAt);

      const all = await request(ctx.app.getHttpServer())
        .post(`${API}/me/notifications/read-all`)
        .set(CSRF_HEADERS)
        .set('Cookie', member.cookies)
        .expect(200);
      expect(all.body.markedRead).toBe(1);

      const feed = await request(ctx.app.getHttpServer())
        .get(`${API}/me/notifications`)
        .set('Cookie', member.cookies)
        .expect(200);
      expect(feed.body.unreadCount).toBe(0);
      // The filter narrows the list, not the count.
      const unreadOnly = await request(ctx.app.getHttpServer())
        .get(`${API}/me/notifications?unreadOnly=true`)
        .set('Cookie', member.cookies)
        .expect(200);
      expect(unreadOnly.body.page.total).toBe(0);
    });

    it('cannot mark another member notice read', async () => {
      const rita = await signUpMember('+96171111111', 'Rita');
      const nadia = await signUpMember('+96172222222', 'Nadia');
      const notice = await pushNotice(rita.memberId, 'a');

      expect(
        (
          await request(ctx.app.getHttpServer())
            .post(`${API}/me/notifications/${notice.id}/read`)
            .set(CSRF_HEADERS)
            .set('Cookie', nadia.cookies)
        ).status,
      ).toBe(404);

      expect(
        (await ctx.prisma.orm.public.Notifications.first({ id: notice.id }))!.readAt,
      ).toBeNull();

      const cleared = await request(ctx.app.getHttpServer())
        .post(`${API}/me/notifications/read-all`)
        .set(CSRF_HEADERS)
        .set('Cookie', nadia.cookies)
        .expect(200);
      expect(cleared.body.markedRead).toBe(0);
    });
  });
});
