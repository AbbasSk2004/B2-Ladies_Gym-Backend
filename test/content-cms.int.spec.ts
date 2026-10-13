import request from 'supertest';
import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { hashPassword } from '../src/core/auth/password';
import { db } from '../src/core/prisma/db';
import { asTimestamp, asVarchar, type InputJsonValue } from '../src/core/prisma/types';
import { importCanonicalContent } from '../prisma/content/import-content';
import {
  CANONICAL_PLANS,
  CANONICAL_TESTIMONIALS,
} from '../prisma/content/public-content';
import { CSRF_HEADERS, createTestApp, resetDatabase, type TestContext } from './helpers/test-app';

const API = '/api/v1';

/** A `Date` as the branded timestamptz text the contract's write payload takes. */
const ts = (value: Date | string): TimestamptzString<6> =>
  asTimestamp<TimestamptzString<6>>(value);

/**
 * Phase 9 — the website CMS and the content import.
 *
 * The screens are ordinary CRUD. What is worth proving is the four things that
 * can go wrong quietly:
 *
 *   1. A draft reaching the public site. A CMS writes drafts constantly, and the
 *      leak is invisible in every screenshot because the page still renders.
 *   2. The advertised price and the charged price drifting apart. One row serves
 *      both, and this is the test that keeps it that way.
 *   3. The import overwriting an administrator's edit on a second run.
 *   4. Money crossing the API boundary as a float, or in the wrong exponent.
 */
describe('website CMS and content import (integration)', () => {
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

    // The content a deployment would have imported before the site was switched
    // over. Every test starts from it.
    await importCanonicalContent(db, { overwrite: true });
  });

  const asAdmin = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string) =>
    request(ctx.app.getHttpServer())
      [method](`${API}${path}`)
      .set('Cookie', adminCookies)
      // Every mutating browser request carries it. The guard rejects the rest,
      // which is a defence this suite also asserts below.
      .set(CSRF_HEADERS);

  const publicHome = async () => {
    const response = await request(ctx.app.getHttpServer()).get(`${API}/content/home`);
    return response;
  };

  /* ====================================================================== */
  /* 1. Drafts never reach the public site                                   */
  /* ====================================================================== */

  describe('the public read', () => {
    it('serves what was published, and nothing that is still a draft', async () => {
      const before = await publicHome();
      expect(before.status).toBe(200);
      const originalFootnote = before.body.hero.footnote.en;

      // Edit the draft only. The public page must not move.
      const save = await asAdmin('put', '/admin/content/hero')
        .send({
          eyebrow: { en: 'DRAFT EYEBROW', ar: 'مسودة' },
          title: { en: 'Draft title', ar: 'عنوان' },
          titleAccent: { en: 'draft', ar: 'مسودة' },
          description: { en: 'Draft description', ar: 'وصف' },
          action: { label: { en: 'Go', ar: 'اذهب' }, href: '#x' },
          footnote: { en: 'DRAFT FOOTNOTE', ar: 'مسودة' },
          imageCaption: { en: 'Draft caption', ar: 'تعليق' },
        });
      expect(save.status).toBe(200);
      expect(save.body.hero.draft.footnote.en).toBe('DRAFT FOOTNOTE');
      // The admin view distinguishes the two, so the editor can say so.
      expect(save.body.hero.published.footnote.en).toBe(originalFootnote);

      const duringDraft = await publicHome();
      expect(JSON.stringify(duringDraft.body)).not.toContain('DRAFT FOOTNOTE');
      expect(duringDraft.body.hero.footnote.en).toBe(originalFootnote);

      // Publishing is what makes it visible.
      const publish = await asAdmin('post', '/admin/content/sections/hero/publish');
      expect(publish.status).toBe(200);

      const afterPublish = await publicHome();
      expect(afterPublish.body.hero.footnote.en).toBe('DRAFT FOOTNOTE');
    });

    it('does the same for the call to action, line breaks and all', async () => {
      // The CTA is the one section whose headline is deliberately multi-line:
      // the site renders it with `whitespace-pre-line`, so a line the
      // administrator breaks is a line the visitor sees. Publishing has to carry
      // those breaks through JSON, PostgreSQL and the API without flattening
      // them, which is why this asserts the quote and not only the eyebrow.
      const view = await asAdmin('get', '/admin/content');
      expect(view.status).toBe(200);
      expect(view.body.cta.draft.eyebrow.en).toBe('THIS IS YOUR MOMENT');
      expect(view.body.cta.published.eyebrow.en).toBe('THIS IS YOUR MOMENT');

      // Edit the draft only. The public page must not move.
      const save = await asAdmin('put', '/admin/content/cta').send({
        eyebrow: { en: 'DRAFT EYEBROW', ar: 'مسودة' },
        quote: { en: 'Line one.\nLine two.', ar: 'سطر أول.\nسطر ثانٍ.' },
        description: { en: 'Draft description.', ar: 'وصف المسودة.' },
        action: { label: { en: 'Go', ar: 'اذهب' }, href: '#memberships' },
      });
      expect(save.status).toBe(200);
      expect(save.body.cta.draft.eyebrow.en).toBe('DRAFT EYEBROW');
      expect(save.body.cta.published.eyebrow.en).toBe('THIS IS YOUR MOMENT');

      const duringDraft = await publicHome();
      expect(JSON.stringify(duringDraft.body)).not.toContain('DRAFT EYEBROW');
      expect(duringDraft.body.cta.eyebrow.en).toBe('THIS IS YOUR MOMENT');

      // Publishing is what makes it visible.
      const publish = await asAdmin('post', '/admin/content/sections/cta/publish');
      expect(publish.status).toBe(200);
      expect(publish.body.cta.status).toBe('PUBLISHED');

      const afterPublish = await publicHome();
      expect(afterPublish.body.cta.eyebrow.en).toBe('DRAFT EYEBROW');
      expect(afterPublish.body.cta.quote.en).toBe('Line one.\nLine two.');
      expect(afterPublish.body.cta.action.href).toBe('#memberships');

      // Taking it down hides the band and keeps both copies.
      const unpublish = await asAdmin('post', '/admin/content/sections/cta/unpublish');
      expect(unpublish.status).toBe(200);
      const afterUnpublish = await publicHome();
      expect(afterUnpublish.body.cta).toBeNull();
    });

    it('refuses a call to action that is only half translated', async () => {
      const save = await asAdmin('put', '/admin/content/cta').send({
        eyebrow: { en: 'Only English', ar: '' },
        quote: { en: 'Line one.', ar: 'سطر.' },
        description: { en: 'Text.', ar: 'نص.' },
        action: { label: { en: 'Go', ar: 'اذهب' }, href: '#memberships' },
      });
      expect(save.status).toBe(422);
    });

    it('omits a section that has been taken off the site', async () => {
      const unpublish = await asAdmin('post', '/admin/content/sections/about/unpublish');
      expect(unpublish.status).toBe(200);
      expect(unpublish.body.about.status).toBe('HIDDEN');
      // Hiding is reversible: the snapshot is kept, not discarded.
      expect(unpublish.body.about.published).not.toBeNull();

      const view = await publicHome();
      expect(view.status).toBe(200);
      expect(view.body.about).toBeNull();

      await asAdmin('post', '/admin/content/sections/about/publish');
      const restored = await publicHome();
      expect(restored.body.about).not.toBeNull();
    });

    it('never exposes moderation data on a review', async () => {
      await ctx.prisma.orm.public.Testimonials
        .where({ id: CANONICAL_TESTIMONIALS[0]!.id })
        .updateAll({
          reviewerPhone: asVarchar<32>('+96171123456'),
          reviewerName: asVarchar<120>('Private Name'),
        });

      const view = await publicHome();
      const serialised = JSON.stringify(view.body);
      expect(serialised).not.toContain('+96171123456');
      expect(serialised).not.toContain('Private Name');

      // The admin view is where it belongs, and it is admin-only.
      const adminView = await asAdmin('get', '/admin/content');
      const review = (adminView.body.testimonials as { id: string; reviewerPhone: string | null }[])
        .find((item) => item.id === CANONICAL_TESTIMONIALS[0]!.id);
      expect(review?.reviewerPhone).toBe('+96171123456');

      const anonymous = await request(ctx.app.getHttpServer()).get(`${API}/admin/content`);
      expect(anonymous.status).toBe(401);
    });

    it('serves a review that is pending nowhere', async () => {
      await ctx.prisma.orm.public.Testimonials
        .where({ id: CANONICAL_TESTIMONIALS[1]!.id })
        .update({ status: 'PENDING' });
      const view = await publicHome();
      const ids = (view.body.reviewItems as { id: string }[]).map((item) => item.id);
      expect(ids).not.toContain(CANONICAL_TESTIMONIALS[1]!.id);
      expect(ids).toContain(CANONICAL_TESTIMONIALS[0]!.id);
    });
  });

  /* ====================================================================== */
  /* 2. The advertised price is the charged price                            */
  /* ====================================================================== */

  describe('one catalogue, not two', () => {
    it('advertises and charges the same amount for every plan', async () => {
      const home = await publicHome();
      const advertised = [
        ...(home.body.plans.daily as { id: string; priceMinor: string; currencyCode: string }[]),
        ...(home.body.plans.monthly as { id: string; priceMinor: string; currencyCode: string }[]),
      ];

      const storefront = await request(ctx.app.getHttpServer()).get(`${API}/plans`);
      expect(storefront.status).toBe(200);

      // The storefront's own view spells the currency `currency`; the content
      // view spells it `currencyCode`. Two shapes over one row is fine — two
      // prices over one row is not, and that is what this asserts.
      const byId = new Map(
        (storefront.body as { id: string; priceMinor: string; currency: string }[]).map(
          (plan) => [plan.id, plan],
        ),
      );

      const stored = await ctx.prisma.orm.public.MembershipPlans.all();

      expect(advertised.length).toBe(CANONICAL_PLANS.length);
      for (const card of advertised) {
        const sellable = byId.get(card.id);
        expect(sellable).toBeDefined();
        expect(sellable!.priceMinor).toBe(card.priceMinor);
        expect(sellable!.currency).toBe(card.currencyCode);

        const row = stored.find((plan) => plan.id === card.id);
        expect(row).toBeDefined();
        expect(row!.priceMinor.toString()).toBe(card.priceMinor);
      }
    });

    it('keeps the pound price in pounds and converts nothing', async () => {
      const home = await publicHome();
      const perVisit = (home.body.plans.daily as {
        name: { en: string };
        priceMinor: string;
        currencyCode: string;
        currencyExponent: number;
        usdEquivalentDisplay: string | null;
      }[])[0]!;

      expect(perVisit.currencyCode).toBe('LBP');
      expect(perVisit.currencyExponent).toBe(0);
      // 400,000 LBP, not 4.44 of anything. The dollar figure is a label.
      expect(perVisit.priceMinor).toBe('400000');
      expect(perVisit.usdEquivalentDisplay).toBe('4.44');
    });

    it('stores a CMS-created plan in minor units at the currency exponent', async () => {
      const created = await asAdmin('post', '/admin/content/plans').send({
        type: 'monthly',
        name: { en: 'Evening Only', ar: 'مسائي فقط' },
        description: { en: 'Evenings only.', ar: 'مساءً فقط.' },
        price: 10.67,
        currency: 'USD',
        durationDays: 30,
        billingPeriod: { en: 'per month', ar: 'شهريًا' },
        features: [{ en: 'Evenings', ar: 'مساءً' }],
        featured: false,
      });
      expect(created.status).toBe(201);

      // The ORM lane has no JSON-path filter, so the English name is matched in
      // memory over the small catalogue rather than through `name->>'en'`.
      const plans = await ctx.prisma.orm.public.MembershipPlans.all();
      const plan = plans.find((candidate) => (candidate.name as { en?: string }).en === 'Evening Only');
      if (!plan) throw new Error('plan not found: Evening Only');
      // 10.67 × 100 is 1067.0000000000002 in binary floating point.
      expect(plan.priceMinor).toBe(1067n);
      // New content is a draft: nobody sees it until it is published.
      expect(plan.status).toBe('DRAFT');

      const adminView = await asAdmin('get', '/admin/content');
      const item = (adminView.body.plans as { name: { en: string }; price: number | null }[]).find(
        (candidate) => candidate.name.en === 'Evening Only',
      );
      expect(item?.price).toBe(10.67);
    });

    it('refuses to publish a plan with no billing period label', async () => {
      const plan = (await ctx.prisma.orm.public.MembershipPlans.first({
        id: CANONICAL_PLANS[0]!.id,
      }))!;
      await ctx.prisma.orm.public.MembershipPlans.where({ id: plan.id }).update({
        billingPeriod: {},
        status: 'DRAFT',
      });

      const response = await asAdmin('post', `/admin/content/plans/${plan.id}/status`).send({
        status: 'PUBLISHED',
      });
      expect(response.status).toBe(422);
      expect(response.body.error.details).toHaveProperty('billingPeriod');
    });

    it('never lets a sold membership be repriced by a plan edit', async () => {
      // A member buys the plan at the advertised price.
      const signup = await request(ctx.app.getHttpServer())
        .post(`${API}/auth/signup`)
        .set(CSRF_HEADERS)
        .send({
          firstName: 'Rita',
          fatherName: 'Elias',
          familyName: 'Khoury',
          phone: '+96170111222',
          password: 'Str0ngPass!23',
          confirmPassword: 'Str0ngPass!23',
        });
      expect(signup.status).toBe(201);
      const memberCookies = signup.headers['set-cookie'] as unknown as string[];

      const planId = CANONICAL_PLANS[5]!.id; // the $55 featured plan
      const purchase = await request(ctx.app.getHttpServer())
        .post(`${API}/me/subscriptions`)
        .set('Cookie', memberCookies)
        .set(CSRF_HEADERS)
        .send({ planId, method: 'CASH' });
      expect(purchase.status).toBe(201);

      const sold = (await ctx.prisma.orm.public.Subscriptions
        .where({ planId })
        .first())!;
      expect(sold.priceAtPurchaseMinor).toBe(5500n);
      expect(sold.durationDaysAtPurchase).toBe(30);

      // The CMS raises the price to $60 and shortens the plan.
      const edited = await asAdmin('patch', `/admin/content/plans/${planId}`).send({
        price: 60,
        durationDays: 21,
      });
      expect(edited.status).toBe(200);

      const afterEdit = (await ctx.prisma.orm.public.Subscriptions.first({
        id: sold.id,
      }))!;
      expect(afterEdit.priceAtPurchaseMinor).toBe(5500n);
      expect(afterEdit.durationDaysAtPurchase).toBe(30);

      // And the website now advertises the new price, from the same row.
      const home = await publicHome();
      const card = (home.body.plans.monthly as { id: string; priceMinor: string }[]).find(
        (candidate) => candidate.id === planId,
      );
      expect(card?.priceMinor).toBe('6000');
    });
  });

  /* ====================================================================== */
  /* 3. Ordering is whole or it is refused                                   */
  /* ====================================================================== */

  describe('reordering', () => {
    it('refuses a list that is not the whole collection', async () => {
      const adminView = await asAdmin('get', '/admin/content');
      const ids = (adminView.body.plans as { id: string }[]).map((plan) => plan.id);

      const partial = await asAdmin('post', '/admin/content/plans/reorder').send({
        orderedIds: ids.slice(0, 2),
      });
      expect(partial.status).toBe(422);
      expect(partial.body.error.details).toHaveProperty('orderedIds');

      const stranger = await asAdmin('post', '/admin/content/plans/reorder').send({
        orderedIds: [...ids.slice(1), '00000000-0000-4000-8000-0000000009ff'],
      });
      expect(stranger.status).toBe(422);
    });

    it('applies a complete list, and the public page follows it', async () => {
      const adminView = await asAdmin('get', '/admin/content');
      const ids = (adminView.body.plans as { id: string }[]).map((plan) => plan.id);

      const reversed = [...ids].reverse();
      const response = await asAdmin('post', '/admin/content/plans/reorder').send({
        orderedIds: reversed,
      });
      expect(response.status).toBe(200);

      const before = new Map(
        (adminView.body.plans as { id: string; status: string; type: string }[]).map((plan) => [
          plan.id,
          plan,
        ]),
      );

      const home = await publicHome();
      const published = (home.body.plans.monthly as { id: string }[]).map((plan) => plan.id);
      const expected = reversed.filter((id) => {
        const plan = before.get(id);
        return plan?.status === 'PUBLISHED' && plan.type === 'monthly';
      });

      expect(published).toEqual(expected);
      // And it is a real change, not a coincidence of the original order.
      expect(published).not.toEqual([...published].sort());
    });
  });

  /* ====================================================================== */
  /* 4. The import is additive                                               */
  /* ====================================================================== */

  describe('the content import', () => {
    it('does nothing on a second run', async () => {
      const report = await importCanonicalContent(db);
      expect(report.created).toEqual([]);
      expect(report.filled).toEqual([]);
      expect(report.diverged).toEqual([]);
      expect(report.incomplete).toEqual([]);
      expect(report.unchanged.length).toBeGreaterThan(0);
    });

    it('leaves an administrator edit exactly as it is', async () => {
      const planId = CANONICAL_PLANS[5]!.id;
      await ctx.prisma.orm.public.MembershipPlans.where({ id: planId }).update({
        name: { en: 'Renamed By The Owner', ar: 'اسم جديد' },
      });

      const report = await importCanonicalContent(db);

      const plan = (await ctx.prisma.orm.public.MembershipPlans.first({ id: planId }))!;
      expect((plan.name as { en: string }).en).toBe('Renamed By The Owner');
      // Reported, not corrected: the import does not decide which side is right.
      const divergence = report.diverged.find((entry) => entry.label.includes('Special Offer'));
      expect(divergence?.fields).toContain('name');
      expect(report.created).toEqual([]);
    });

    it('fills a gap the schema left, and only the gap', async () => {
      const planId = CANONICAL_PLANS[1]!.id;
      // The state the migration left an existing row in.
      await ctx.prisma.orm.public.MembershipPlans.where({ id: planId }).update({
        billingPeriod: {},
        priceMinor: 9999n,
      });

      await importCanonicalContent(db);

      const plan = (await ctx.prisma.orm.public.MembershipPlans.first({ id: planId }))!;
      expect(plan.billingPeriod).toEqual(CANONICAL_PLANS[1]!.billingPeriod);
      // The price was already set, so it is the owner's, not the import's.
      expect(plan.priceMinor).toBe(9999n);
    });

    it('still refuses to publish a site whose settings were never imported', async () => {
      await ctx.prisma.orm.public.ContentSections.where({ key: 'SETTINGS' }).delete();
      const response = await publicHome();
      expect(response.status).toBe(404);
    });
  });

  /* ====================================================================== */
  /* 5. Authorization                                                        */
  /* ====================================================================== */

  describe('authorization', () => {
    it('refuses every CMS mutation without an admin session', async () => {
      const attempts = [
        () =>
          request(ctx.app.getHttpServer())
            .put(`${API}/admin/content/hero`)
            .set(CSRF_HEADERS)
            .send({}),
        () =>
          request(ctx.app.getHttpServer())
            .put(`${API}/admin/content/cta`)
            .set(CSRF_HEADERS)
            .send({}),
        () =>
          request(ctx.app.getHttpServer())
            .post(`${API}/admin/content/sections/hero/publish`)
            .set(CSRF_HEADERS),
        () =>
          request(ctx.app.getHttpServer())
            .post(`${API}/admin/content/plans/reorder`)
            .set(CSRF_HEADERS)
            .send({ orderedIds: [] }),
        () =>
          request(ctx.app.getHttpServer())
            .post(`${API}/admin/content/testimonials/${CANONICAL_TESTIMONIALS[0]!.id}/approve`)
            .set(CSRF_HEADERS),
      ];
      for (const attempt of attempts) {
        expect((await attempt()).status).toBe(401);
      }
    });

    it('refuses an admin mutation without the CSRF header', async () => {
      const response = await request(ctx.app.getHttpServer())
        .post(`${API}/admin/content/sections/hero/publish`)
        .set('Cookie', adminCookies);
      expect(response.status).toBe(403);
    });
  });
});
