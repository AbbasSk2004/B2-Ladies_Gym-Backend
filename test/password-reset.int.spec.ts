import request from 'supertest';
import { asVarchar } from '../src/core/prisma/types';
import { createTestApp, resetDatabase, CSRF_HEADERS, type TestContext } from './helpers/test-app';

/**
 * The password-reset business rule, proved rather than asserted in prose.
 *
 * The rule has two halves that look identical from outside — which is the
 * point, because the HTTP response must not reveal which branch ran:
 *
 *   member has an email   → a reset code IS sent
 *   member has no email   → NO code is sent, and the response is the same
 *
 * Email is optional by design, so the second case is a real, expected member
 * state rather than an edge case.
 */
describe('password reset (integration)', () => {
  let ctx: TestContext;
  const API = '/api/v1';

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    ctx.sentMail.length = 0;
  });

  async function makeMember(phone: string, withEmail: boolean): Promise<void> {
    const signup = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/signup`)
      .set(CSRF_HEADERS)
      .send({
        firstName: 'Rita',
        fatherName: 'Elias',
        familyName: 'Khoury',
        phone,
        password: 'Str0ngPass!23',
        confirmPassword: 'Str0ngPass!23',
      });
    expect(signup.status).toBe(201);

    if (withEmail) {
      await ctx.prisma.orm.public.Users
        .where((row) => row.phoneNormalized.eq(asVarchar<20>(phone)))
        .updateAll({
          email: asVarchar<254>(`member${phone.slice(-3)}@example.com`),
          emailNormalized: asVarchar<254>(`member${phone.slice(-3)}@example.com`),
        });
    }
  }

  function requestReset(identifier: string) {
    return request(ctx.app.getHttpServer())
      .post(`${API}/auth/password/reset-request`)
      .set(CSRF_HEADERS)
      .send({ identifier });
  }

  it('sends a 6-digit code when the member has an email', async () => {
    await makeMember('+96171000001', true);

    const response = await requestReset('+96171000001');

    expect(response.status).toBe(202);
    expect(ctx.sentMail).toHaveLength(1);
    expect(ctx.sentMail[0]?.to).toBe('member001@example.com');
    expect(ctx.sentMail[0]?.code).toMatch(/^\d{6}$/);
  });

  it('sends nothing when the member has no email, and answers identically', async () => {
    await makeMember('+96171000002', false);

    const response = await requestReset('+96171000002');

    expect(response.status).toBe(202);
    expect(ctx.sentMail).toHaveLength(0);
  });

  it('answers identically for an account that does not exist', async () => {
    await makeMember('+96171000003', true);
    ctx.sentMail.length = 0;

    const unknown = await requestReset('+96179999999');

    expect(unknown.status).toBe(202);
    expect(ctx.sentMail).toHaveLength(0);
    // The body carries no signal about which branch ran.
    expect(unknown.body).toEqual({ ok: true });
  });

  it('resets the password with a valid code', async () => {
    await makeMember('+96171000004', true);
    await requestReset('+96171000004');
    const code = ctx.sentMail[0]?.code as string;

    const confirm = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/password/reset-confirm`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000004', code, newPassword: 'BrandNewPass!99' });

    expect(confirm.status).toBe(204);

    // The new password works.
    const login = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/login`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000004', password: 'BrandNewPass!99' });
    expect(login.status).toBe(200);

    // The old one does not.
    const old = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/login`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000004', password: 'Str0ngPass!23' });
    expect(old.status).toBe(401);
  });

  it('refuses a code twice (single use)', async () => {
    await makeMember('+96171000005', true);
    await requestReset('+96171000005');
    const code = ctx.sentMail[0]?.code as string;

    const first = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/password/reset-confirm`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000005', code, newPassword: 'BrandNewPass!99' });
    expect(first.status).toBe(204);

    const second = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/password/reset-confirm`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000005', code, newPassword: 'AnotherPass!77' });
    expect(second.status).toBe(400);
    expect(second.body.error.code).toBe('RESET_CODE_INVALID');
  });

  it('invalidates every existing session once the password is reset', async () => {
    await makeMember('+96171000006', true);

    // Sign in, so there is a live session to invalidate.
    const login = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/login`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000006', password: 'Str0ngPass!23' });
    const cookies = login.headers['set-cookie'] as unknown as string[];
    expect(cookies?.length).toBeGreaterThan(0);

    const before = await request(ctx.app.getHttpServer()).get(`${API}/me`).set('Cookie', cookies);
    expect(before.status).toBe(200);

    await requestReset('+96171000006');
    const code = ctx.sentMail[0]?.code as string;
    await request(ctx.app.getHttpServer())
      .post(`${API}/auth/password/reset-confirm`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000006', code, newPassword: 'BrandNewPass!99' });

    const after = await request(ctx.app.getHttpServer()).get(`${API}/me`).set('Cookie', cookies);
    expect(after.status).toBe(401);
  });

  it('rejects a wrong code without consuming the valid one', async () => {
    await makeMember('+96171000007', true);
    await requestReset('+96171000007');
    const code = ctx.sentMail[0]?.code as string;
    const wrong = code === '000000' ? '111111' : '000000';

    const bad = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/password/reset-confirm`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000007', code: wrong, newPassword: 'BrandNewPass!99' });
    expect(bad.status).toBe(400);

    const good = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/password/reset-confirm`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000007', code, newPassword: 'BrandNewPass!99' });
    expect(good.status).toBe(204);
  });

  it('supersedes an earlier code when a new one is requested', async () => {
    await makeMember('+96171000008', true);
    await requestReset('+96171000008');
    const firstCode = ctx.sentMail[0]?.code as string;

    await requestReset('+96171000008');
    const secondCode = ctx.sentMail[1]?.code as string;
    expect(ctx.sentMail).toHaveLength(2);

    const withOld = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/password/reset-confirm`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000008', code: firstCode, newPassword: 'BrandNewPass!99' });
    expect(withOld.status).toBe(400);

    const withNew = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/password/reset-confirm`)
      .set(CSRF_HEADERS)
      .send({ identifier: '+96171000008', code: secondCode, newPassword: 'BrandNewPass!99' });
    expect(withNew.status).toBe(204);
  });

  it('never stores the reset code in plaintext', async () => {
    await makeMember('+96171000009', true);
    await requestReset('+96171000009');
    const code = ctx.sentMail[0]?.code as string;

    const stored = await ctx.prisma.orm.public.PasswordResetCodes
      .where((row) => row.consumedAt.isNull())
      .select('codeHash')
      .first();

    expect(stored?.codeHash).toBeDefined();
    expect(stored?.codeHash).not.toBe(code);
    expect(stored?.codeHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
