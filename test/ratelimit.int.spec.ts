import request from 'supertest';
import { CSRF_HEADERS, createTestApp, resetDatabase, type TestContext } from './helpers/test-app';

/**
 * Proves the rate limiter is actually wired up.
 *
 * This matters because a @Throttle decorator on a route does nothing unless
 * ThrottlerGuard is registered as a global guard — a mistake that is completely
 * silent, produces no error, and leaves the login endpoint open to credential
 * stuffing. This spec is the only thing that would catch that regression.
 *
 * Throttling is off for every other suite (see test/setup.ts), so it is turned
 * back on here before the application boots.
 *
 * ORDER MATTERS: ThrottlerGuard runs before the auth and CSRF guards, so once
 * the login bucket is exhausted every later login request returns 429 regardless
 * of what it is testing. The test that deliberately exhausts it therefore runs
 * last.
 */
describe('rate limiting and request guards (integration)', () => {
  let ctx: TestContext;
  const API = '/api/v1';

  beforeAll(async () => {
    process.env['THROTTLE_ENABLED'] = 'true';
    ctx = await createTestApp();
  });

  afterAll(async () => {
    process.env['THROTTLE_ENABLED'] = 'false';
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });

  it('refuses a mutating request with no CSRF header', async () => {
    const response = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/signup`)
      .send({
        firstName: 'Rita',
        fatherName: 'Elias',
        familyName: 'Khoury',
        phone: '+96171000097',
        password: 'Str0ngPass!23',
        confirmPassword: 'Str0ngPass!23',
      });

    expect(response.status).toBe(403);
  });

  it('rejects unknown fields on a whitelisted DTO (mass assignment)', async () => {
    const response = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/signup`)
      .set(CSRF_HEADERS)
      .send({
        firstName: 'Rita',
        fatherName: 'Elias',
        familyName: 'Khoury',
        phone: '+96171000098',
        password: 'Str0ngPass!23',
        confirmPassword: 'Str0ngPass!23',
        role: 'ADMIN',
        status: 'ACTIVE',
      });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION');
  });

  it('answers 429 with a RATE_LIMITED code once login attempts exceed the limit', async () => {
    const statuses: number[] = [];

    for (let attempt = 0; attempt < 12; attempt += 1) {
      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/auth/login`)
        .set(CSRF_HEADERS)
        .send({ identifier: '+96171000099', password: 'wrong-password' });

      statuses.push(response.status);
      if (response.status === 429) {
        expect(response.body.error.code).toBe('RATE_LIMITED');
        expect(response.headers['retry-after']).toBeDefined();
        break;
      }
    }

    expect(statuses).toContain(429);
    // A small burst is allowed before the limiter trips, so the first attempt
    // must fail on credentials, not on rate.
    expect(statuses[0]).toBe(401);
  });
});
