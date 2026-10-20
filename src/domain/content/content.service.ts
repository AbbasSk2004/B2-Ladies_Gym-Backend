import { Injectable, Logger } from '@nestjs/common';
import { and, not } from '@prisma/orm-postgres/orm-client';
import type { TimeString, TimestamptzString, Varchar } from '@prisma/orm-postgres/target/codec-types';
import { instanceToPlain } from 'class-transformer';
import { AuditService } from '../../core/audit/audit.service';
import { errors } from '../../core/errors/app-error';
import { CloudinaryService, stringsIn } from '../../core/media/cloudinary.service';
import type { TxContext } from '../../core/prisma/db';
import type { ContentSectionKey, InputJsonValue, MembershipPeriod, Weekday } from '../../core/prisma/types';
import { asTimestamp, asVarchar } from '../../core/prisma/types';
import { PrismaService } from '../../core/prisma/prisma.service';
import { toIso } from '../../core/util/dates';
import type {
  AboutContentDto,
  CreateFaqDto,
  CreatePackageDto,
  CreatePlanDto,
  CreateScheduleDto,
  CreateServiceDto,
  CreateTestimonialDto,
  CtaContentDto,
  FooterContentDto,
  HeadingKey,
  HeroContentDto,
  LocationContentDto,
  SectionHeadingDto,
  SingletonSection,
  SiteMetaDto,
  SubmitTestimonialDto,
  UpdateFaqDto,
  UpdatePackageDto,
  UpdatePlanDto,
  UpdateScheduleDto,
  UpdateServiceDto,
  UpdateTestimonialDto,
} from './dto/content.dto';
import { RevalidationService, type RevalidationTag } from './revalidation.service';
import { toWhatsAppUrl } from './social';
import { normalizeReviewName, normalizeReviewPhone } from './review-normalization';
import type {
  AdminContentView,
  FaqItemView,
  MembershipPlanItemView,
  OpeningScheduleView,
  PublicFaqView,
  PublicHomeContentView,
  PublicMembershipPlanView,
  PublicOpeningDayView,
  PublicServiceView,
  PublicTestimonialView,
  PublicTrainingPackageView,
  SectionBlockView,
  ServiceItemView,
  TestimonialItemView,
  TrainingPackageItemView,
} from './views';

/** Who is making the change. Recorded in the audit log, never trusted for permissions. */
export interface ContentActor {
  userId: string;
  role: 'ADMIN';
  ip?: string;
  userAgent?: string;
}

/** Maps the admin's section name onto the row that stores it. */
const SINGLETON_KEY: Record<SingletonSection, ContentSectionKey> = {
  hero: 'HERO',
  about: 'ABOUT',
  location: 'LOCATION',
  footer: 'FOOTER',
  settings: 'SETTINGS',
  cta: 'CTA',
};

/** Maps a heading's name onto the row that stores it. */
const HEADING_KEY: Record<HeadingKey, ContentSectionKey> = {
  services: 'SERVICES_HEADING',
  plans: 'PLANS_HEADING',
  testimonials: 'TESTIMONIALS_HEADING',
  faq: 'FAQ_HEADING',
};

/**
 * Which cached pages a change invalidates.
 *
 * `home-page` accompanies everything, because the home page renders every
 * section — changing the FAQ changes the page the visitor is looking at.
 */
const REVALIDATE: Record<ContentSectionKey, RevalidationTag[]> = {
  HERO: ['home-page'],
  ABOUT: ['about', 'home-page'],
  LOCATION: ['location', 'home-page'],
  FOOTER: ['footer', 'home-page'],
  SETTINGS: ['home-page'],
  SERVICES_HEADING: ['services', 'home-page'],
  PLANS_HEADING: ['membership-plans', 'home-page'],
  TESTIMONIALS_HEADING: ['testimonials', 'home-page'],
  FAQ_HEADING: ['faq', 'home-page'],
  VISIT_HEADING: ['location', 'home-page'],
  CTA: ['home-page'],
};

const WEEKDAY_ORDER: Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

/**
 * The website's content: what the public site reads, and what the CMS writes.
 *
 * ─── ONE CATALOGUE, NOT TWO ──────────────────────────────────────────────────
 *
 * `membership_plans` is both the public price card and the sellable plan. There
 * is deliberately no separate marketing table: the failure mode of two is a card
 * advertising one amount and a checkout charging another, and no test can catch
 * it because both sides are "correct" on their own. The CMS edits the row the
 * website renders and the row a purchase snapshots.
 *
 * Editing a price here does not touch a membership that has already been sold.
 * `subscriptions` carries its own snapshot precisely so that this screen is safe
 * to use.
 *
 * ─── PUBLIC READS ────────────────────────────────────────────────────────────
 *
 * Only `published` is ever served. A draft is not filtered out of the response,
 * it is never read: the query selects `published`, so a section an administrator
 * is still writing cannot leak by being briefly PUBLISHED-adjacent. A section
 * that is not currently published is omitted from the payload entirely, which is
 * what "hidden from the site" means.
 */
@Injectable()
export class ContentService {
  private readonly logger = new Logger(ContentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
    private readonly cloudinary: CloudinaryService,
  ) {}

  /* ======================================================================== */
  /* Public read                                                              */
  /* ======================================================================== */

  async getPublicHome(): Promise<PublicHomeContentView> {
    const [
      sections,
      services,
      plans,
      packages,
      reviews,
      faqs,
      schedule,
    ] = await Promise.all([
      this.prisma.orm.public.ContentSections.all(),
      this.prisma.orm.public.Services
        .where((service) => service.status.eq('PUBLISHED'))
        .orderBy([(service) => service.position.asc(), (service) => service.createdAt.asc()])
        .all(),
      this.prisma.orm.public.MembershipPlans
        .where((plan) => plan.status.eq('PUBLISHED'))
        .orderBy([(plan) => plan.position.asc(), (plan) => plan.createdAt.asc()])
        .include('currencies')
        .all(),
      this.prisma.orm.public.TrainingPackages
        .where((bundle) => bundle.status.eq('PUBLISHED'))
        .orderBy([(bundle) => bundle.position.asc(), (bundle) => bundle.createdAt.asc()])
        .include('currencies')
        .all(),
      this.prisma.orm.public.Testimonials
        .where((review) => review.status.eq('PUBLISHED'))
        .orderBy([(review) => review.position.asc(), (review) => review.submittedAt.asc()])
        .all(),
      this.prisma.orm.public.Faqs
        .where((faq) => faq.status.eq('PUBLISHED'))
        .orderBy([(faq) => faq.position.asc(), (faq) => faq.createdAt.asc()])
        .all(),
      this.prisma.orm.public.OpeningSchedules
        .where((schedule) => and(schedule.isActive.eq(true), schedule.status.eq('PUBLISHED')))
        .include('openingDays', (day) =>
          day.include('openingPeriods', (period) => period.orderBy((p) => p.position.asc())),
        )
        .first(),
    ]);

    const byKey = new Map(sections.map((section) => [section.key, section]));
    const published = (key: ContentSectionKey): unknown | undefined => {
      const section = byKey.get(key);
      if (!section || section.status !== 'PUBLISHED' || section.published === null) {
        return undefined;
      }
      return section.published;
    };

    const settings = published('SETTINGS');
    if (settings === undefined) {
      // Without the site's identity there is no page to build. Said plainly,
      // because the cause is almost always a database that has not had the
      // content imported into it.
      throw errors.notFound(
        'published site settings (run `npm run content:bootstrap`)',
      );
    }

    const planViews: PublicMembershipPlanView[] = plans.map((plan) => ({
      id: plan.id,
      period: toPlanPeriod(plan.period),
      name: plan.name,
      description: plan.description,
      priceMinor: plan.priceMinor.toString(),
      currencyCode: plan.currencyCode,
      currencyExponent: plan.currencies.exponent,
      // The column is numeric(12,2); PostgreSQL already renders it with two
      // decimals, which is what the old Decimal.toFixed(2) produced.
      usdEquivalentDisplay:
        plan.usdEquivalentDisplay === null ? null : String(plan.usdEquivalentDisplay),
      billingPeriod: plan.billingPeriod,
      benefits: plan.benefits,
      limitations: plan.limitations,
      featured: plan.featured,
      entitlementMode: plan.entitlementMode,
      includedPerCycle: plan.includedPerCycle,
      durationDays: plan.durationDays,
      position: plan.position,
    }));

    const packageViews: PublicTrainingPackageView[] = packages.map((bundle) => ({
      id: bundle.id,
      name: bundle.name,
      description: bundle.description,
      sessions: bundle.sessions,
      sessionMinutes: bundle.sessionMinutes,
      priceMinor: bundle.priceMinor.toString(),
      currencyCode: bundle.currencyCode,
      currencyExponent: bundle.currencies.exponent,
      billingPeriod: bundle.billingPeriod,
      benefits: bundle.benefits,
      position: bundle.position,
    }));

    const serviceViews: PublicServiceView[] = services.map((service) => ({
      id: service.id,
      title: service.title,
      description: service.description,
      icon: service.icon,
      image: service.image,
      position: service.position,
    }));

    const reviewViews: PublicTestimonialView[] = reviews.map((review) => ({
      id: review.id,
      // `reviewerPhone` and `reviewerName` are moderation data and are not part
      // of this view at all — there is no field here to leak through.
      name: review.name,
      quote: review.quote,
      role: review.role,
      rating: review.rating,
      position: review.position,
    }));

    const faqViews: PublicFaqView[] = faqs.map((faq) => ({
      id: faq.id,
      question: faq.question,
      answer: faq.answer,
      position: faq.position,
    }));

    const openingHours: PublicOpeningDayView[] = (schedule?.openingDays ?? [])
      .slice()
      .sort((a, b) => WEEKDAY_ORDER.indexOf(a.weekday) - WEEKDAY_ORDER.indexOf(b.weekday))
      .map((day) => ({
        weekday: day.weekday,
        closed: day.closed,
        periods: day.openingPeriods.map((period) => ({
          // "HH:MM". A wall-clock time with no date — the column is a Postgres
          // TIME, so serialising it with a fabricated date would invent one.
          opensAt: toClockTime(period.opensAt),
          closesAt: toClockTime(period.closesAt),
        })),
      }));

    const plansByPeriod: Record<'daily' | 'monthly', PublicMembershipPlanView[]> = {
      daily: planViews.filter((plan) => plan.period === 'daily'),
      monthly: planViews.filter((plan) => plan.period === 'monthly'),
    };

    const heading = (key: ContentSectionKey): Record<string, unknown> =>
      (published(key) as Record<string, unknown> | undefined) ?? {};

    return {
      site: toSiteView(settings),
      hero: published('HERO') ?? null,
      about: published('ABOUT') ?? null,
      services: { ...heading('SERVICES_HEADING'), items: serviceViews },
      serviceItems: serviceViews,
      memberships: {
        ...heading('PLANS_HEADING'),
        plans: plansByPeriod,
        packages: {
          title: (heading('PLANS_HEADING') as { packagesTitle?: unknown }).packagesTitle ?? null,
          description:
            (heading('PLANS_HEADING') as { packagesDescription?: unknown })
              .packagesDescription ?? null,
          items: packageViews,
        },
      },
      plans: plansByPeriod,
      packages: packageViews,
      visit: {
        ...heading('VISIT_HEADING'),
        openingHours,
        location: published('LOCATION') ?? {},
      },
      openingHours,
      location: published('LOCATION') ?? {},
      testimonials: { ...heading('TESTIMONIALS_HEADING'), items: reviewViews },
      reviewItems: reviewViews,
      cta: published('CTA') ?? null,
      faq: { ...heading('FAQ_HEADING'), items: faqViews },
      faqItems: faqViews,
      footer: published('FOOTER') ?? null,
    };
  }

  /* ======================================================================== */
  /* Admin read                                                               */
  /* ======================================================================== */

  async getAdminContent(): Promise<AdminContentView> {
    const [sections, services, plans, packages, reviews, faqs, schedules] = await Promise.all([
      this.prisma.orm.public.ContentSections.all(),
      this.prisma.orm.public.Services
        .orderBy([(service) => service.position.asc(), (service) => service.createdAt.asc()])
        .all(),
      this.prisma.orm.public.MembershipPlans
        .orderBy([(plan) => plan.position.asc(), (plan) => plan.createdAt.asc()])
        .include('currencies')
        .all(),
      this.prisma.orm.public.TrainingPackages
        .orderBy([(bundle) => bundle.position.asc(), (bundle) => bundle.createdAt.asc()])
        .include('currencies')
        .all(),
      this.prisma.orm.public.Testimonials
        .orderBy([(review) => review.position.asc(), (review) => review.submittedAt.asc()])
        .all(),
      this.prisma.orm.public.Faqs
        .orderBy([(faq) => faq.position.asc(), (faq) => faq.createdAt.asc()])
        .all(),
      this.prisma.orm.public.OpeningSchedules
        .orderBy((schedule) => schedule.createdAt.asc())
        .include('openingDays', (day) =>
          day.include('openingPeriods', (period) => period.orderBy((p) => p.position.asc())),
        )
        .all(),
    ]);

    const byKey = new Map(sections.map((section) => [section.key, section]));

    const block = (key: ContentSectionKey): SectionBlockView => {
      const section = byKey.get(key);
      if (!section) {
        // Every section is created by the content bootstrap. A missing one means
        // the database has not been imported into, and saying so is more useful
        // than rendering an editor that would write to nowhere.
        throw errors.notFound(`content section ${key} (run \`npm run content:bootstrap\`)`);
      }
      return {
        draft: section.draft,
        published: section.published,
        status: section.status,
        updatedAt: toIso(section.updatedAt),
        publishedAt: toIso(section.publishedAt),
      };
    };

    const headingOf = (key: ContentSectionKey): unknown => {
      const section = byKey.get(key);
      if (!section) {
        throw errors.notFound(`content section ${key} (run \`npm run content:bootstrap\`)`);
      }
      return section.draft;
    };

    const serviceViews: ServiceItemView[] = services.map((service) => ({
      id: service.id,
      title: service.title,
      description: service.description,
      icon: service.icon,
      image: service.image,
      status: service.status,
      position: service.position,
      updatedAt: toIso(service.updatedAt),
    }));

    const planViews: MembershipPlanItemView[] = plans.map((plan) => ({
      id: plan.id,
      type: toPlanPeriod(plan.period),
      name: plan.name,
      description: plan.description,
      price: toMajorUnits(plan.priceMinor, plan.currencies.exponent),
      currency: plan.currencyCode,
      durationDays: plan.durationDays,
      billingPeriod: plan.billingPeriod,
      features: plan.benefits,
      featured: plan.featured,
      status: plan.status,
      position: plan.position,
      updatedAt: toIso(plan.updatedAt),
    }));

    const packageViews: TrainingPackageItemView[] = packages.map((bundle) => ({
      id: bundle.id,
      name: bundle.name,
      description: bundle.description,
      sessions: bundle.sessions,
      sessionMinutes: bundle.sessionMinutes,
      price: toMajorUnits(bundle.priceMinor, bundle.currencies.exponent),
      currency: bundle.currencyCode,
      billingPeriod: bundle.billingPeriod,
      benefits: bundle.benefits,
      status: bundle.status,
      position: bundle.position,
      updatedAt: toIso(bundle.updatedAt),
    }));

    const reviewViews: TestimonialItemView[] = reviews.map((review) => ({
      id: review.id,
      name: review.name,
      quote: review.quote,
      role: review.role,
      rating: review.rating,
      status: review.status,
      source: review.source,
      reviewerPhone: review.reviewerPhone,
      submittedAt: toIso(review.submittedAt),
      reviewedAt: toIso(review.reviewedAt),
      position: review.position,
    }));

    const faqViews: FaqItemView[] = faqs.map((faq) => ({
      id: faq.id,
      question: faq.question,
      answer: faq.answer,
      status: faq.status,
      position: faq.position,
      updatedAt: toIso(faq.updatedAt),
    }));

    const scheduleViews: OpeningScheduleView[] = schedules.map((schedule) => ({
      id: schedule.id,
      name: schedule.name,
      days: schedule.openingDays
        .slice()
        .sort((a, b) => WEEKDAY_ORDER.indexOf(a.weekday) - WEEKDAY_ORDER.indexOf(b.weekday))
        .map((day) => ({
          weekday: day.weekday,
          closed: day.closed,
          periods: day.openingPeriods.map((period) => ({
            id: period.id,
            opensAt: toClockTime(period.opensAt),
            closesAt: toClockTime(period.closesAt),
          })),
        })),
      active: schedule.isActive,
      status: schedule.status,
      updatedAt: toIso(schedule.updatedAt),
    }));

    return {
      hero: block('HERO'),
      about: block('ABOUT'),
      cta: block('CTA'),
      location: block('LOCATION'),
      footer: block('FOOTER'),
      settings: block('SETTINGS'),
      services: serviceViews,
      plans: planViews,
      packages: packageViews,
      testimonials: reviewViews,
      faqs: faqViews,
      schedules: scheduleViews,
      servicesHeading: headingOf('SERVICES_HEADING'),
      plansHeading: headingOf('PLANS_HEADING'),
      testimonialsHeading: headingOf('TESTIMONIALS_HEADING'),
      faqHeading: headingOf('FAQ_HEADING'),
    };
  }

  /* ======================================================================== */
  /* Singleton sections                                                       */
  /* ======================================================================== */

  async saveSection(
    section: SingletonSection,
    payload:
      | HeroContentDto
      | AboutContentDto
      | LocationContentDto
      | FooterContentDto
      | SiteMetaDto
      | CtaContentDto,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    const key = SINGLETON_KEY[section];
    const stored = this.storedSectionPayload(section, payload);

    // The images this save may have displaced: everything the row pointed at
    // before the write. Captured inside the transaction so it is the state the
    // write actually replaced, not a read that raced with somebody else's save.
    let displaced: unknown[] = [];

    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.ContentSections.first({ key });
      if (!existing) throw errors.notFound(`content section ${key}`);

      displaced = [existing.draft, existing.published];

      await tx.orm.public.ContentSections.where({ key }).update({
        // The draft is replaced whole: this is the section's payload, and a
        // merge would leave a field the editor removed still published.
        draft: stored,
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
        updatedById: actor.userId,
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        // The section's identity IS its enum key; there is no uuid to record.
        entityId: null,
        subject: key,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    // After the commit, never inside it: an image that outlives its row is
    // harmless, and a Cloudinary that is slow or down must not roll back work
    // the administrator has already been told was saved.
    await this.pruneOrphanedImages(displaced);

    // Deliberately NOT revalidated: saving a draft does not change what the
    // public site serves, and invalidating on every keystroke-save would throw
    // away a warm cache for nothing.
    return this.getAdminContent();
  }

  async publishSection(
    section: SingletonSection,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    const key = SINGLETON_KEY[section];
    const now = new Date();
    let displaced: unknown[] = [];

    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.ContentSections.first({ key });
      if (!existing) throw errors.notFound(`content section ${key}`);

      // Publishing replaces the snapshot the site was serving. An image only the
      // PREVIOUS snapshot held is orphaned by this write and by nothing else —
      // which is exactly the case the cleanup must catch, and the case it must
      // not get wrong: the replacement is already live by the time it runs.
      displaced = [existing.published];

      await tx.orm.public.ContentSections.where({ key }).update({
        published: json(existing.draft),
        status: 'PUBLISHED',
        publishedAt: asTimestamp<TimestamptzString<6>>(now),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
        updatedById: actor.userId,
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_PUBLISHED',
        entity: 'CONTENT',
        // The section's identity IS its enum key; there is no uuid to record.
        entityId: null,
        subject: key,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.pruneOrphanedImages(displaced);

    // After the commit, never inside it.
    await this.revalidation.request(REVALIDATE[key]);
    return this.getAdminContent();
  }

  async unpublishSection(
    section: SingletonSection,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    const key = SINGLETON_KEY[section];

    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.ContentSections.first({ key });
      if (!existing) throw errors.notFound(`content section ${key}`);

      // HIDDEN, not DRAFT. The published snapshot is kept so republishing does
      // not require the draft to have survived, and so the editor's "unpublished
      // changes" comparison still means something.
      await tx.orm.public.ContentSections.where({ key }).update({
        status: 'HIDDEN',
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
        updatedById: actor.userId,
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_UNPUBLISHED',
        entity: 'CONTENT',
        // The section's identity IS its enum key; there is no uuid to record.
        entityId: null,
        subject: key,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.revalidation.request(REVALIDATE[key]);
    return this.getAdminContent();
  }

  /**
   * Saves a section heading.
   *
   * MERGES rather than replaces, unlike the singleton sections above. Two
   * headings carry a field the heading editor has no control for — the services
   * section's standfirst note, and the personal-training group's own title and
   * description — and the public page renders both. Replacing the payload would
   * silently delete them the first time an administrator edited the eyebrow.
   */
  async saveHeading(
    key: HeadingKey,
    heading: SectionHeadingDto,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    const sectionKey = HEADING_KEY[key];

    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.ContentSections.first({ key: sectionKey });
      if (!existing) throw errors.notFound(`content section ${sectionKey}`);

      const current = (existing.draft ?? {}) as Record<string, unknown>;
      const merged: Record<string, unknown> = { ...current };
      for (const [field, value] of Object.entries(heading)) {
        if (value !== undefined) merged[field] = value;
      }

      await tx.orm.public.ContentSections.where({ key: sectionKey }).update({
        draft: json(merged),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
        updatedById: actor.userId,
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: null,
        subject: sectionKey,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    return this.getAdminContent();
  }

  /* ======================================================================== */
  /* Services                                                                 */
  /* ======================================================================== */

  async createService(input: CreateServiceDto, actor: ContentActor): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const last = await tx.orm.public.Services
        .orderBy((service) => service.position.desc())
        .first();
      const created = await tx.orm.public.Services.create({
        title: json(input.title),
        description: json(input.description),
        icon: input.icon,
        ...(input.image === undefined ? {} : { image: json(input.image) }),
        // DRAFT: a new card is not on the site until someone publishes it.
        status: 'DRAFT',
        position: (last?.position ?? -1) + 1,
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: created.id,
        subject: input.title.en,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    return this.getAdminContent();
  }

  async updateService(
    id: string,
    patch: UpdateServiceDto,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    let displaced: unknown[] = [];

    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Services.first({ id });
      if (!existing) throw errors.notFound('service');

      // Only a write that actually names a new picture can orphan the old one.
      if (patch.image !== undefined) displaced = [existing.image];

      await tx.orm.public.Services.where({ id }).update({
        ...(patch.title ? { title: json(patch.title) } : {}),
        ...(patch.description ? { description: json(patch.description) } : {}),
        ...(patch.icon ? { icon: patch.icon } : {}),
        ...(patch.image ? { image: json(patch.image) } : {}),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: id,
        subject: patch.title?.en ?? null,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.pruneOrphanedImages(displaced);
    await this.revalidation.request(REVALIDATE.SERVICES_HEADING);

    return this.getAdminContent();
  }

  async setServiceStatus(
    id: string,
    status: 'DRAFT' | 'PUBLISHED' | 'HIDDEN' | 'ARCHIVED',
    actor: ContentActor,
  ): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Services.first({ id });
      if (!existing) throw errors.notFound('service');
      await tx.orm.public.Services.where({ id }).update({
        status,
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });
      await this.audit.recordByUser(actor, this.statusAudit(status, 'CONTENT', id), tx);
    });

    // Also covers PUBLISHED -> DRAFT: the row leaves the public query, so the
    // cached page is stale even though the new status is not itself public.
    await this.revalidation.request(REVALIDATE.SERVICES_HEADING);
    return this.getAdminContent();
  }

  /**
   * Removes a service card for good.
   *
   * Services are not archived: a card that is no longer offered is deleted, not
   * retired into a state nobody looks at. The delete is what "off the website
   * for good" means here, so there is no ARCHIVED path for a service in the
   * console — and the row still stuck in that state from before is deletable by
   * exactly this route.
   *
   * The remaining positions are closed up in the same transaction, so the gap
   * the delete leaves is never visible to the next reorder.
   */
  async deleteService(id: string, actor: ContentActor): Promise<AdminContentView> {
    let displaced: unknown[] = [];

    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Services.first({ id });
      if (!existing) throw errors.notFound('service');

      // Deleting the card removes the only reference to its picture.
      displaced = [existing.image];

      await tx.orm.public.Services.where({ id }).delete();
      await this.compactPositions('service', tx);

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_ARCHIVED',
        entity: 'CONTENT',
        entityId: id,
        subject: textOf(existing.title),
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.pruneOrphanedImages(displaced);
    await this.revalidation.request(REVALIDATE.SERVICES_HEADING);
    return this.getAdminContent();
  }

  async reorderServices(orderedIds: string[], actor: ContentActor): Promise<AdminContentView> {
    await this.reorder('service', orderedIds, actor);
    await this.revalidation.request(REVALIDATE.SERVICES_HEADING);
    return this.getAdminContent();
  }

  /* ======================================================================== */
  /* Membership plans                                                         */
  /* ======================================================================== */

  async createPlan(input: CreatePlanDto, actor: ContentActor): Promise<AdminContentView> {
    const currency = await this.prisma.orm.public.Currencies.first({
      code: asVarchar<3>(input.currency),
    });
    if (!currency) {
      // The amount has no meaning without a currency this system knows the
      // exponent of, so the plan cannot be priced at all.
      throw errors.validation({ currency: ['unknownCurrency'] });
    }

    if (input.entitlementMode === 'INCLUDED' && input.includedPerCycle === 0) {
      throw errors.validation({ includedPerCycle: ['mustBePositive'] });
    }

    await this.prisma.runInTransaction(async (tx) => {
      const last = await tx.orm.public.MembershipPlans
        .orderBy((plan) => plan.position.desc())
        .first();
      const created = await tx.orm.public.MembershipPlans.create({
        name: json(input.name),
        description: json(input.description),
        period: toPlanEnum(input.type),
        durationDays: input.durationDays,
        priceMinor: toMinorUnits(input.price, currency.exponent),
        currencyCode: currency.code,
        usdEquivalentDisplay: null,
        entitlementMode: input.entitlementMode ?? 'PAY_PER_CLASS',
        includedPerCycle:
          (input.entitlementMode ?? 'PAY_PER_CLASS') === 'INCLUDED'
            ? (input.includedPerCycle ?? null)
            : null,
        perClassPriceMinor: null,
        benefits: json(input.features),
        limitations: json(input.limitations ?? []),
        billingPeriod: json(input.billingPeriod),
        featured: input.featured,
        status: 'DRAFT',
        position: (last?.position ?? -1) + 1,
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: created.id,
        subject: input.name.en,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    return this.getAdminContent();
  }

  async updatePlan(
    id: string,
    patch: UpdatePlanDto,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.MembershipPlans
        .where({ id })
        .include('currencies')
        .first();
      if (!existing) throw errors.notFound('plan');

      // Re-pricing in a different currency means the stored minor amount must be
      // recomputed against the NEW exponent, or 55 would become 55 cents.
      let priceMinor: bigint | undefined;
      let currencyCode: Varchar<3> | undefined;
      if (patch.currency !== undefined && patch.currency !== existing.currencyCode) {
        const currency = await tx.orm.public.Currencies.first({
          code: asVarchar<3>(patch.currency),
        });
        if (!currency) throw errors.validation({ currency: ['unknownCurrency'] });
        currencyCode = currency.code;
        priceMinor = toMinorUnits(
          patch.price ?? toMajorUnits(existing.priceMinor, existing.currencies.exponent),
          currency.exponent,
        );
      } else if (patch.price !== undefined) {
        priceMinor = toMinorUnits(patch.price, existing.currencies.exponent);
      }

      const nextMode = patch.entitlementMode ?? existing.entitlementMode;

      await tx.orm.public.MembershipPlans.where({ id }).update({
        ...(patch.name ? { name: json(patch.name) } : {}),
        ...(patch.description ? { description: json(patch.description) } : {}),
        ...(patch.type ? { period: toPlanEnum(patch.type) } : {}),
        ...(patch.durationDays !== undefined ? { durationDays: patch.durationDays } : {}),
        ...(priceMinor !== undefined ? { priceMinor } : {}),
        ...(currencyCode !== undefined ? { currencyCode } : {}),
        ...(patch.features ? { benefits: json(patch.features) } : {}),
        ...(patch.limitations ? { limitations: json(patch.limitations) } : {}),
        ...(patch.billingPeriod ? { billingPeriod: json(patch.billingPeriod) } : {}),
        ...(patch.featured !== undefined ? { featured: patch.featured } : {}),
        ...(patch.entitlementMode ? { entitlementMode: patch.entitlementMode } : {}),
        // An allowance without the mode that gives it meaning is dropped
        // rather than stored as a number nothing reads.
        ...(patch.includedPerCycle !== undefined || patch.entitlementMode
          ? {
              includedPerCycle:
                nextMode === 'INCLUDED'
                  ? (patch.includedPerCycle ?? existing.includedPerCycle)
                  : null,
            }
          : {}),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: id,
        subject: patch.name?.en ?? null,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    // A sold membership is untouched by this: it holds its own price, duration
    // and entitlement snapshot from the moment it was bought.
    await this.revalidation.request(REVALIDATE.PLANS_HEADING);
    return this.getAdminContent();
  }

  async setPlanStatus(
    id: string,
    status: 'DRAFT' | 'PUBLISHED' | 'HIDDEN' | 'ARCHIVED',
    actor: ContentActor,
  ): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.MembershipPlans.first({ id });
      if (!existing) throw errors.notFound('plan');

      if (status === 'PUBLISHED' && isEmptyJson(existing.billingPeriod)) {
        // The plan card prints this label under the price. Publishing without it
        // would put a blank line where "per month" belongs.
        throw errors.validation({ billingPeriod: ['isNotEmpty'] });
      }

      await tx.orm.public.MembershipPlans.where({ id }).update({
        status,
        ...(status === 'PUBLISHED' && existing.publishedAt === null
          ? { publishedAt: asTimestamp<TimestamptzString<6>>(new Date()) }
          : {}),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, this.statusAudit(status, 'CONTENT', id), tx);
    });

    // Also covers PUBLISHED -> DRAFT: the row leaves the public query.
    await this.revalidation.request(REVALIDATE.PLANS_HEADING);
    return this.getAdminContent();
  }

  async reorderPlans(orderedIds: string[], actor: ContentActor): Promise<AdminContentView> {
    await this.reorder('membershipPlan', orderedIds, actor);
    await this.revalidation.request(REVALIDATE.PLANS_HEADING);
    return this.getAdminContent();
  }

  /* ======================================================================== */
  /* Personal-training packages                                               */
  /* ======================================================================== */

  /**
   * The session bundles the website advertises beside the plans.
   *
   * Same lifecycle and the same revalidation as a plan — publishing one has to
   * reach the site the same way — but deliberately NOT the same table: there is
   * no checkout for these, so they must not become purchasable by being made
   * editable. See the model docstring in the contract.
   */
  async createPackage(
    input: CreatePackageDto,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    const currency = await this.prisma.orm.public.Currencies.first({
      code: asVarchar<3>(input.currency),
    });
    if (!currency) {
      throw errors.validation({ currency: ['unknownCurrency'] });
    }

    await this.prisma.runInTransaction(async (tx) => {
      const last = await tx.orm.public.TrainingPackages
        .orderBy((bundle) => bundle.position.desc())
        .first();
      const created = await tx.orm.public.TrainingPackages.create({
        name: json(input.name),
        description: json(input.description),
        sessions: input.sessions,
        sessionMinutes: input.sessionMinutes ?? null,
        priceMinor: toMinorUnits(input.price, currency.exponent),
        currencyCode: currency.code,
        billingPeriod: json(input.billingPeriod),
        benefits: json(input.benefits),
        status: 'DRAFT',
        position: (last?.position ?? -1) + 1,
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: created.id,
        subject: input.name.en,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    return this.getAdminContent();
  }

  async updatePackage(
    id: string,
    patch: UpdatePackageDto,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.TrainingPackages
        .where({ id })
        .include('currencies')
        .first();
      if (!existing) throw errors.notFound('package');

      // Same currency trap as a plan: re-pricing in another currency has to be
      // recomputed against the new exponent, or 130 would become 130 cents.
      let priceMinor: bigint | undefined;
      let currencyCode: Varchar<3> | undefined;
      if (patch.currency !== undefined && patch.currency !== existing.currencyCode) {
        const currency = await tx.orm.public.Currencies.first({
          code: asVarchar<3>(patch.currency),
        });
        if (!currency) throw errors.validation({ currency: ['unknownCurrency'] });
        currencyCode = currency.code;
        priceMinor = toMinorUnits(
          patch.price ?? toMajorUnits(existing.priceMinor, existing.currencies.exponent),
          currency.exponent,
        );
      } else if (patch.price !== undefined) {
        priceMinor = toMinorUnits(patch.price, existing.currencies.exponent);
      }

      await tx.orm.public.TrainingPackages.where({ id }).update({
        ...(patch.name ? { name: json(patch.name) } : {}),
        ...(patch.description ? { description: json(patch.description) } : {}),
        ...(patch.sessions !== undefined ? { sessions: patch.sessions } : {}),
        ...(patch.sessionMinutes !== undefined
          ? { sessionMinutes: patch.sessionMinutes }
          : {}),
        ...(priceMinor !== undefined ? { priceMinor } : {}),
        ...(currencyCode !== undefined ? { currencyCode } : {}),
        ...(patch.benefits ? { benefits: json(patch.benefits) } : {}),
        ...(patch.billingPeriod ? { billingPeriod: json(patch.billingPeriod) } : {}),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: id,
        subject: patch.name?.en ?? null,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.revalidation.request(REVALIDATE.PLANS_HEADING);
    return this.getAdminContent();
  }

  async setPackageStatus(
    id: string,
    status: 'DRAFT' | 'PUBLISHED' | 'HIDDEN' | 'ARCHIVED',
    actor: ContentActor,
  ): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.TrainingPackages.first({ id });
      if (!existing) throw errors.notFound('package');

      if (status === 'PUBLISHED' && isEmptyJson(existing.billingPeriod)) {
        // The card prints this label where a plan prints "per month".
        throw errors.validation({ billingPeriod: ['isNotEmpty'] });
      }

      await tx.orm.public.TrainingPackages.where({ id }).update({
        status,
        ...(status === 'PUBLISHED' && existing.publishedAt === null
          ? { publishedAt: asTimestamp<TimestamptzString<6>>(new Date()) }
          : {}),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, this.statusAudit(status, 'CONTENT', id), tx);
    });

    // Also covers PUBLISHED -> DRAFT: the row leaves the public query.
    await this.revalidation.request(REVALIDATE.PLANS_HEADING);
    return this.getAdminContent();
  }

  async reorderPackages(orderedIds: string[], actor: ContentActor): Promise<AdminContentView> {
    await this.reorder('trainingPackage', orderedIds, actor);
    await this.revalidation.request(REVALIDATE.PLANS_HEADING);
    return this.getAdminContent();
  }

  /* ======================================================================== */
  /* FAQs                                                                     */
  /* ======================================================================== */

  async createFaq(input: CreateFaqDto, actor: ContentActor): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const last = await tx.orm.public.Faqs.orderBy((faq) => faq.position.desc()).first();
      const created = await tx.orm.public.Faqs.create({
        question: json(input.question),
        answer: json(input.answer),
        status: 'DRAFT',
        position: (last?.position ?? -1) + 1,
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: created.id,
        subject: input.question.en,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    return this.getAdminContent();
  }

  async updateFaq(id: string, patch: UpdateFaqDto, actor: ContentActor): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Faqs.first({ id });
      if (!existing) throw errors.notFound('faq');

      await tx.orm.public.Faqs.where({ id }).update({
        ...(patch.question ? { question: json(patch.question) } : {}),
        ...(patch.answer ? { answer: json(patch.answer) } : {}),
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: id,
        subject: patch.question?.en ?? null,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.revalidation.request(REVALIDATE.FAQ_HEADING);
    return this.getAdminContent();
  }

  async setFaqStatus(
    id: string,
    status: 'DRAFT' | 'PUBLISHED' | 'HIDDEN' | 'ARCHIVED',
    actor: ContentActor,
  ): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Faqs.first({ id });
      if (!existing) throw errors.notFound('faq');
      await tx.orm.public.Faqs.where({ id }).update({
        status,
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });
      await this.audit.recordByUser(actor, this.statusAudit(status, 'CONTENT', id), tx);
    });

    // Also covers PUBLISHED -> DRAFT: the row leaves the public query.
    await this.revalidation.request(REVALIDATE.FAQ_HEADING);
    return this.getAdminContent();
  }

  /**
   * Removes a question for good.
   *
   * Like a service, a question is deleted rather than archived — there is no
   * retired state for one, and the positions are closed up in the same
   * transaction so the list stays a dense run.
   */
  async deleteFaq(id: string, actor: ContentActor): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Faqs.first({ id });
      if (!existing) throw errors.notFound('faq');

      await tx.orm.public.Faqs.where({ id }).delete();
      await this.compactPositions('faq', tx);

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_ARCHIVED',
        entity: 'CONTENT',
        entityId: id,
        subject: textOf(existing.question),
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.revalidation.request(REVALIDATE.FAQ_HEADING);
    return this.getAdminContent();
  }

  async reorderFaqs(orderedIds: string[], actor: ContentActor): Promise<AdminContentView> {
    await this.reorder('faq', orderedIds, actor);
    await this.revalidation.request(REVALIDATE.FAQ_HEADING);
    return this.getAdminContent();
  }

  /* ======================================================================== */
  /* Reviews                                                                  */
  /* ======================================================================== */

  async submitTestimonial(input: SubmitTestimonialDto): Promise<{ status: 'PENDING' }> {
    const name = normalizeReviewName(input.name);
    const phone = normalizeReviewPhone(input.reviewerPhone);
    if (!phone) throw errors.validation({ reviewerPhone: ['invalidPhone'] });

    await this.prisma.runInTransaction(async (tx) => {
      // Reviews are a small collection. This short table lock also covers admin
      // writes, so check-and-insert cannot race without adding legacy constraints.
      await tx.execute(this.prisma.raw.sql`LOCK TABLE testimonials IN SHARE ROW EXCLUSIVE MODE`.affectedCount().build());
      const existing = await tx.orm.public.Testimonials.select('name', 'reviewerPhone', 'position').all();
      const nameKey = name.toLowerCase();
      if (existing.some((review) => [...stringsIn(review.name)].some(
        (value) => normalizeReviewName(value).toLowerCase() === nameKey,
      ))) {
        throw errors.validation({ name: ['reviewAlreadySubmitted'] });
      }
      if (existing.some((review) => review.reviewerPhone && normalizeReviewPhone(review.reviewerPhone) === phone)) {
        throw errors.validation({ reviewerPhone: ['reviewAlreadySubmitted'] });
      }
      await tx.orm.public.Testimonials.create({
        name: json({ en: name, ar: name }),
        // Keep the original words in both locales until the gym edits a translation.
        quote: json({ en: input.quote.trim(), ar: input.quote.trim() }),
        reviewerPhone: asVarchar<32>(phone),
        rating: input.rating,
        status: 'PENDING',
        source: 'PUBLIC',
        position: existing.reduce((last, review) => Math.max(last, review.position), -1) + 1,
      });
    });
    // Pending reviews never invalidate or enter the public published snapshot.
    return { status: 'PENDING' };
  }

  async createTestimonial(
    input: CreateTestimonialDto,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const last = await tx.orm.public.Testimonials
        .orderBy((review) => review.position.desc())
        .first();
      const created = await tx.orm.public.Testimonials.create({
        name: json(input.name),
        quote: json(input.quote),
        ...(input.role === undefined ? {} : { role: json(input.role) }),
        rating: input.rating ?? null,
        // A review written by the desk is published on the desk's authority;
        // a review arriving from a public form is a different path and still
        // lands PENDING.
        status: 'PUBLISHED',
        source: 'ADMIN',
        reviewerPhone:
          input.reviewerPhone === undefined ? null : asVarchar<32>(input.reviewerPhone),
        reviewedAt: asTimestamp<TimestamptzString<6>>(new Date()),
        position: (last?.position ?? -1) + 1,
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'TESTIMONIAL',
        entityId: created.id,
        subject: input.name.en,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.revalidation.request(REVALIDATE.TESTIMONIALS_HEADING);
    return this.getAdminContent();
  }

  /**
   * Approves a review that arrived from a public submission.
   *
   * Its own endpoint rather than a status write, because approval is the moment
   * a member's words become public and it deserves its own line in the log.
   */
  async approveTestimonial(id: string, actor: ContentActor): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Testimonials.first({ id });
      if (!existing) throw errors.notFound('review');

      await tx.orm.public.Testimonials.where({ id }).update({
        status: 'PUBLISHED',
        reviewedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'TESTIMONIAL_APPROVED',
        entity: 'TESTIMONIAL',
        entityId: id,
        subject: null,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.revalidation.request(REVALIDATE.TESTIMONIALS_HEADING);
    return this.getAdminContent();
  }

  async setTestimonialStatus(
    id: string,
    status: 'PENDING' | 'PUBLISHED' | 'HIDDEN' | 'ARCHIVED',
    actor: ContentActor,
  ): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Testimonials.first({ id });
      if (!existing) throw errors.notFound('review');

      await tx.orm.public.Testimonials.where({ id }).update({
        status,
        reviewedAt: status === 'PENDING' ? existing.reviewedAt : asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: status === 'HIDDEN' ? 'TESTIMONIAL_HIDDEN' : 'CONTENT_SAVED',
        entity: 'TESTIMONIAL',
        entityId: id,
        subject: null,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.revalidation.request(REVALIDATE.TESTIMONIALS_HEADING);
    return this.getAdminContent();
  }

  /**
   * Corrects a stored review's own fields, whatever state it is in.
   *
   * A review is edited in place rather than retyped: a misspelt name or a wrong
   * star rating is a correction, not a second review, and the moderation state
   * it already carries survives the edit. `status` is deliberately not editable
   * here — approving and hiding have their own routes and their own log lines.
   *
   * `role`, `rating` and `reviewerPhone` may be sent as null to CLEAR them, so
   * "absent" and "cleared" stay distinguishable: an omitted key leaves the
   * column alone.
   */
  async updateTestimonial(
    id: string,
    patch: UpdateTestimonialDto,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Testimonials.first({ id });
      if (!existing) throw errors.notFound('review');

      const data = {
        ...(patch.name === undefined ? {} : { name: json(patch.name) }),
        ...(patch.quote === undefined ? {} : { quote: json(patch.quote) }),
        ...(patch.role === undefined
          ? {}
          : { role: patch.role === null ? null : json(patch.role) }),
        ...(patch.rating === undefined ? {} : { rating: patch.rating }),
        ...(patch.reviewerPhone === undefined
          ? {}
          : {
              reviewerPhone: patch.reviewerPhone
                ? asVarchar<32>(patch.reviewerPhone)
                : null,
            }),
      };

      // An empty write is not issued at all: a PATCH that carries nothing would
      // otherwise be a no-op statement, and it has no `updatedAt` column to
      // make the payload non-empty for it.
      if (Object.keys(data).length > 0) {
        await tx.orm.public.Testimonials.where({ id }).update(data);

        await this.audit.recordByUser(actor, {
          action: 'CONTENT_SAVED',
          entity: 'TESTIMONIAL',
          entityId: id,
          subject: textOf(patch.name ?? existing.name),
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
        }, tx);
      }
    });

    await this.revalidation.request(REVALIDATE.TESTIMONIALS_HEADING);
    return this.getAdminContent();
  }

  /**
   * Removes a review for good.
   *
   * Reviews are deleted rather than archived, so a review nobody wants is gone
   * from the database and not parked in a state the console would have to
   * explain. Positions are closed up in the same transaction.
   */
  async deleteTestimonial(id: string, actor: ContentActor): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.Testimonials.first({ id });
      if (!existing) throw errors.notFound('review');

      await tx.orm.public.Testimonials.where({ id }).delete();
      await this.compactPositions('testimonial', tx);

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_ARCHIVED',
        entity: 'TESTIMONIAL',
        entityId: id,
        subject: textOf(existing.name),
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.revalidation.request(REVALIDATE.TESTIMONIALS_HEADING);
    return this.getAdminContent();
  }

  /* ======================================================================== */
  /* Opening hours                                                            */
  /* ======================================================================== */

  async createSchedule(input: CreateScheduleDto, actor: ContentActor): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const created = await tx.orm.public.OpeningSchedules.create({
        name: json(input.name),
        // Never active on creation. The database allows exactly one active
        // schedule, and a second one arriving active would collide with the
        // first rather than error usefully.
        isActive: false,
        status: 'DRAFT',
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      // The week is its own rows, written in the same transaction, so a schedule
      // never exists without its seven days.
      for (const weekday of WEEKDAY_ORDER) {
        await tx.orm.public.OpeningDays.create({
          scheduleId: created.id,
          weekday,
          closed: false,
        });
      }

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: created.id,
        subject: input.name.en,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    return this.getAdminContent();
  }

  async updateSchedule(
    id: string,
    patch: UpdateScheduleDto,
    actor: ContentActor,
  ): Promise<AdminContentView> {
    let wasActive = false;

    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.OpeningSchedules
        .where({ id })
        .include('openingDays')
        .first();
      if (!existing) throw errors.notFound('opening schedule');
      wasActive = existing.isActive;

      if (patch.name) {
        await tx.orm.public.OpeningSchedules.where({ id }).update({
          name: json(patch.name),
          updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
        });
      }

      if (patch.days) {
        for (const day of patch.days) {
          const stored = existing.openingDays.find(
            (candidate) => candidate.weekday === day.weekday,
          );
          if (!stored) continue;

          // Periods are replaced whole. A time block the editor removed must
          // actually go, and a diff would leave it behind.
          await tx.orm.public.OpeningPeriods.where({ dayId: stored.id }).deleteAll();
          await tx.orm.public.OpeningDays.where({ id: stored.id }).update({
            closed: day.closed,
          });

          if (!day.closed) {
            for (const [index, period] of day.periods.entries()) {
              await tx.orm.public.OpeningPeriods.create({
                dayId: stored.id,
                opensAt: toTimeOfDay(period.opensAt),
                closesAt: toTimeOfDay(period.closesAt),
                position: index,
              });
            }
          }
        }
      }

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: id,
        subject: patch.name?.en ?? null,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    // Editing the active schedule changes the hours the site serves. An
    // inactive one changes nothing public until it is activated, and activation
    // invalidates on its own.
    if (wasActive) {
      await this.revalidation.request(REVALIDATE.LOCATION);
    }
    return this.getAdminContent();
  }

  /**
   * Makes one schedule the active one.
   *
   * Deactivation and activation are a single transaction because the database
   * holds a partial unique index that allows only one active row — doing it in
   * two steps would fail on the index rather than on the rule.
   */
  async activateSchedule(id: string, actor: ContentActor): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.OpeningSchedules.first({ id });
      if (!existing) throw errors.notFound('opening schedule');

      await tx.orm.public.OpeningSchedules
        .where((schedule) => and(schedule.isActive.eq(true), not(schedule.id.eq(id))))
        .updateAll({ isActive: false, updatedAt: asTimestamp<TimestamptzString<6>>(new Date()) });
      await tx.orm.public.OpeningSchedules.where({ id }).update({
        isActive: true,
        status: 'PUBLISHED',
        updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
      });

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_PUBLISHED',
        entity: 'CONTENT',
        entityId: id,
        subject: 'opening schedule',
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    await this.revalidation.request(REVALIDATE.LOCATION);
    return this.getAdminContent();
  }

  async deleteSchedule(id: string, actor: ContentActor): Promise<AdminContentView> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.orm.public.OpeningSchedules.first({ id });
      if (!existing) throw errors.notFound('opening schedule');

      if (existing.isActive) {
        // Deleting the live schedule would leave the public page with no hours
        // at all. Activate another first.
        throw errors.invalidState({ reason: 'scheduleIsActive' });
      }

      await tx.orm.public.OpeningSchedules.where({ id }).delete();

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_ARCHIVED',
        entity: 'CONTENT',
        entityId: id,
        subject: 'opening schedule',
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });

    return this.getAdminContent();
  }

  /* ======================================================================== */
  /* Shared helpers                                                           */
  /* ======================================================================== */

  /**
   * A section payload as it will be stored, with the fields the server owns.
   *
   * Only LOCATION has one today: its WhatsApp link is DERIVED from the phone
   * number rather than typed. Letting the client supply both would allow a site
   * that prints one number and opens a chat with another, and no screen would
   * ever show the discrepancy — so whatever arrives is discarded and the link is
   * recomputed here, which is the single place the two can be kept in step.
   *
   * A cleared phone removes the key rather than storing an empty string: every
   * reader (the footer, the metadata builder) treats a missing link as no link,
   * and a blank string would be a second spelling of the same fact.
   */
  private storedSectionPayload(
    section: SingletonSection,
    payload: unknown,
  ): InputJsonValue {
    const plain = instanceToPlain(payload) as Record<string, unknown>;

    // The retired `preview` / `previewLabel` ribbon keys still sit in older
    // settings drafts. The DTO accepts them so a round-trip validates, but
    // nothing reads them any more, so they are not written back.
    if (section === 'settings') {
      delete plain['preview'];
      delete plain['previewLabel'];
      return plain as InputJsonValue;
    }

    if (section !== 'location') return plain as InputJsonValue;

    const phone = typeof plain['phone'] === 'string' ? plain['phone'] : '';
    const whatsappUrl = toWhatsAppUrl(phone);

    if (whatsappUrl === null) {
      delete plain['whatsappUrl'];
      return plain as InputJsonValue;
    }
    return { ...plain, whatsappUrl } as InputJsonValue;
  }

  /**
   * Deletes the Cloudinary images a write has just orphaned.
   *
   * ─── WHY A WRITE ORPHANS ANYTHING ────────────────────────────────────────────
   *
   * An upload always creates a NEW asset, never overwrites one, because the
   * previous picture is still live on the public site until the replacement is
   * published. That leaves the replaced picture stored under `b2-gym/` with
   * nothing pointing at it — and a media library that only ever grows is how a
   * plan's quota is reached by photographs nobody can see.
   *
   * ─── WHAT IT WILL NOT DELETE ─────────────────────────────────────────────────
   *
   * Only ids that appear in `displaced` AND nowhere in the current draft or
   * published payload are removed. A picture the draft replaced but the live
   * site is still serving is referenced by `published`, so it survives until the
   * draft is published over it — which is the ordering the whole two-copy design
   * exists to guarantee.
   *
   * The check is made against the database AFTER the write, so it is the state
   * that would be served, not an assumption about it. Two saves racing each
   * other therefore cannot delete an image the loser just referenced.
   *
   * ─── WHEN IT FAILS ───────────────────────────────────────────────────────────
   *
   * It does not throw. `destroy` reports its own failures, and every one of them
   * leaves an unused image in the cloud — which is the harmless direction.
   */
  private async pruneOrphanedImages(displaced: readonly unknown[]): Promise<void> {
    if (!this.cloudinary.configured || displaced.length === 0) return;

    const referenced = await this.referencedImageIds();
    const orphans = this.cloudinary.orphansIn(displaced, referenced);

    for (const publicId of orphans) {
      this.logger.log(`Removing the unreferenced image ${publicId} from Cloudinary.`);
      await this.cloudinary.destroy(publicId);
    }
  }

  /**
   * Every Cloudinary image the content currently points at.
   *
   * Read across the WHOLE content set, not just the section being written. A
   * picture may legitimately be referenced from somewhere other than the row
   * that was edited — the same URL pasted into two sections — and a delete that
   * only looked at one row would take it away from the other.
   */
  private async referencedImageIds(): Promise<Set<string>> {
    const [sections, services] = await Promise.all([
      this.prisma.orm.public.ContentSections.select('draft', 'published').all(),
      this.prisma.orm.public.Services.select('image').all(),
    ]);

    const referenced = new Set<string>();
    const collect = (value: unknown): void => {
      for (const url of stringsIn(value)) {
        const publicId = this.cloudinary.publicIdOf(url);
        if (publicId !== null) referenced.add(publicId);
      }
    };

    for (const section of sections) {
      collect(section.draft);
      collect(section.published);
    }
    for (const service of services) collect(service.image);

    return referenced;
  }

  /**
   * Closes the gap that removing a row leaves in a collection's positions.
   *
   * A delete takes a row out of the middle of the order, so everything after it
   * keeps a position that no longer continues the run. The list would still
   * sort correctly, which is exactly why this is worth doing: the damage would
   * stay invisible until the next whole-list reorder — which demands every id
   * exactly once and renumbers from zero — quietly disagreed with the order the
   * person had been looking at. Compacting keeps "ordered by position" a dense
   * run at all times, so a delete and a reorder cannot mean different things.
   *
   * Runs inside the caller's transaction: a delete that failed after this would
   * otherwise leave the collection renumbered for a row that is still there.
   */
  private async compactPositions(
    collection: 'service' | 'faq' | 'testimonial',
    tx: TxContext,
  ): Promise<void> {
    const now = asTimestamp<TimestamptzString<6>>(new Date());

    if (collection === 'service') {
      const rows = await tx.orm.public.Services
        .orderBy((row) => row.position.asc())
        .select('id', 'position')
        .all();
      for (const [position, row] of rows.entries()) {
        if (row.position !== position) {
          await tx.orm.public.Services.where({ id: row.id }).update({
            position,
            updatedAt: now,
          });
        }
      }
      return;
    }

    if (collection === 'faq') {
      const rows = await tx.orm.public.Faqs
        .orderBy((row) => row.position.asc())
        .select('id', 'position')
        .all();
      for (const [position, row] of rows.entries()) {
        if (row.position !== position) {
          await tx.orm.public.Faqs.where({ id: row.id }).update({
            position,
            updatedAt: now,
          });
        }
      }
      return;
    }

    // A review has no `updatedAt` column, so only the position moves.
    const rows = await tx.orm.public.Testimonials
      .orderBy((row) => row.position.asc())
      .select('id', 'position')
      .all();
    for (const [position, row] of rows.entries()) {
      if (row.position !== position) {
        await tx.orm.public.Testimonials.where({ id: row.id }).update({ position });
      }
    }
  }

  /**
   * Rewrites a collection's positions from a complete, ordered id list.
   *
   * The list must be exactly the collection — no missing ids, no strangers —
   * because a partial reorder would leave the untouched rows sharing a position
   * with the moved ones, and "ordered by position" would then be decided by the
   * database rather than by the person dragging the card.
   */
  private async reorder(
    collection: 'service' | 'membershipPlan' | 'trainingPackage' | 'faq',
    orderedIds: string[],
    actor: ContentActor,
  ): Promise<void> {
    await this.prisma.runInTransaction(async (tx) => {
      const existing =
        collection === 'service'
          ? await tx.orm.public.Services.select('id').all()
          : collection === 'membershipPlan'
            ? await tx.orm.public.MembershipPlans.select('id').all()
            : collection === 'trainingPackage'
              ? await tx.orm.public.TrainingPackages.select('id').all()
              : await tx.orm.public.Faqs.select('id').all();

      const known = new Set(existing.map((row) => row.id));
      const unique = new Set(orderedIds);

      if (unique.size !== orderedIds.length) {
        throw errors.validation({ orderedIds: ['duplicateIds'] });
      }
      if (orderedIds.length !== known.size || orderedIds.some((id) => !known.has(id))) {
        throw errors.validation({ orderedIds: ['mustListEveryItemExactlyOnce'] });
      }

      for (const [position, id] of orderedIds.entries()) {
        if (collection === 'service') {
          await tx.orm.public.Services.where({ id }).update({
            position,
            updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
          });
        } else if (collection === 'membershipPlan') {
          await tx.orm.public.MembershipPlans.where({ id }).update({
            position,
            updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
          });
        } else if (collection === 'trainingPackage') {
          await tx.orm.public.TrainingPackages.where({ id }).update({
            position,
            updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
          });
        } else {
          await tx.orm.public.Faqs.where({ id }).update({
            position,
            updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
          });
        }
      }

      await this.audit.recordByUser(actor, {
        action: 'CONTENT_SAVED',
        entity: 'CONTENT',
        entityId: null,
        subject: `reorder ${collection}`,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      }, tx);
    });
  }

  private statusAudit(
    status: 'DRAFT' | 'PUBLISHED' | 'HIDDEN' | 'ARCHIVED',
    entity: 'CONTENT' | 'TESTIMONIAL',
    entityId: string,
  ): {
    action: 'CONTENT_PUBLISHED' | 'CONTENT_UNPUBLISHED' | 'CONTENT_ARCHIVED' | 'CONTENT_SAVED';
    entity: 'CONTENT' | 'TESTIMONIAL';
    entityId: string;
  } {
    const action =
      status === 'PUBLISHED'
        ? 'CONTENT_PUBLISHED'
        : status === 'HIDDEN'
          ? 'CONTENT_UNPUBLISHED'
          : status === 'ARCHIVED'
            ? 'CONTENT_ARCHIVED'
            : 'CONTENT_SAVED';
    return { action, entity, entityId };
  }
}

/* -------------------------------------------------------------------------- */
/* Money and time                                                             */
/* -------------------------------------------------------------------------- */

/**
 * A validated DTO, as the plain object a JSON column stores.
 *
 * The global ValidationPipe hands the handler an INSTANCE of the DTO class, and
 * a class instance is not what a `Json` column takes — nor what should be
 * stored, since a class carries a prototype that survives neither a round trip
 * nor a schema change. `instanceToPlain` drops it and keeps only the validated
 * fields, including recursively for nested lists like a plan's features.
 */
function json(value: unknown): InputJsonValue {
  return instanceToPlain(value) as InputJsonValue;
}

/**
 * The column's enum, from the site's vocabulary.
 *
 * `membership_plans.period` is DAILY/MONTHLY; every screen and every public type
 * says "daily"/"monthly". The translation lives here and in `toPlanPeriod`
 * below, and nowhere else — a DTO that accepted the enum spelling would push
 * the database's vocabulary out to the browser.
 */
function toPlanEnum(type: 'daily' | 'monthly'): MembershipPeriod {
  return type === 'daily' ? 'DAILY' : 'MONTHLY';
}

function toPlanPeriod(period: MembershipPeriod): 'daily' | 'monthly' {
  return period === 'DAILY' ? 'daily' : 'monthly';
}

/**
 * Major units to minor, using the currency's exponent.
 *
 * `Math.round` is not cosmetic: 10.67 × 100 is 1067.0000000000002 in binary
 * floating point, and truncating it would charge a cent less than the card
 * showed. The exponent comes from the currency table, so the same function
 * prices LBP (exponent 0) and USD (exponent 2) correctly without a special case.
 */
function toMinorUnits(major: number, exponent: number): bigint {
  return BigInt(Math.round(major * 10 ** exponent));
}

/** Minor units back to the number the form shows. Exact for these magnitudes. */
function toMajorUnits(minor: bigint, exponent: number): number {
  return Number(minor) / 10 ** exponent;
}

/**
 * True for the JSON object with no keys.
 *
 * `billing_period` is NOT NULL with an empty-object default, because the
 * migration that added it could not know the existing rows' labels. This is how
 * a row still holding that sentinel is recognised — a null check would never
 * fire.
 */
function isEmptyJson(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  );
}

/**
 * A Postgres TIME, as "HH:MM".
 *
 * The contract reads a TIME as its own text ("09:00:00"), so this trims the
 * seconds the column carries rather than formatting an epoch-dated Date — the
 * site wants a wall-clock time to the minute, which is all the old client ever
 * produced from that fabricated date.
 */
function toClockTime(value: string): string {
  const [hours = '', minutes = ''] = value.split(':');
  return `${hours}:${minutes}`;
}

/**
 * "HH:MM" as the value a TIME column takes.
 *
 * The old client materialised a TIME on the epoch date, so this rebuilt that
 * Date from the wall-clock string. Under contract-driven reads the column is
 * plain time text, so the "HH:MM" the form already holds is exactly what the
 * column stores — nothing to convert.
 */
function toTimeOfDay(value: string): TimeString<0> {
  return value as TimeString<0>;
}

/**
 * The English half of a stored bilingual text, for an audit entry's subject.
 *
 * The subject is a written label beside the action, and a row's uuid means
 * nothing to the person reading the log — the title is what makes the entry
 * answer "what was it?". Only used where the row is about to be or has just
 * been removed, so a missing or malformed value is simply no subject.
 */
function textOf(value: unknown): string | null {
  const en = (value as { en?: unknown } | null)?.en;
  return typeof en === 'string' ? en : null;
}

/**
 * The SETTINGS payload, reshaped into the site's `SiteContent`.
 *
 * The row stores `seoTitle` / `seoDescription` / `seoImage` because that is what
 * the settings screen edits; the page reads a nested `seo` object. The rename
 * happens here, once.
 *
 * `logoUrl` is additionally given to `seo.image` as its fallback: a sharing card
 * with no picture of its own shows the gym's mark, which is what the site's own
 * metadata builder would otherwise have to reach for a second field to find.
 */
function toSiteView(settings: unknown): Record<string, unknown> {
  const source = (settings ?? {}) as Record<string, unknown>;
  const logoUrl = nonEmpty(source['logoUrl']);
  return {
    name: source['name'] ?? null,
    descriptor: source['descriptor'] ?? null,
    navigation: source['navigation'] ?? [],
    navigationAction: source['navigationAction'] ?? null,
    logoUrl,
    seo: {
      title: source['seoTitle'] ?? '',
      description: source['seoDescription'] ?? '',
      image: nonEmpty(source['seoImage']) ?? logoUrl,
    },
  };
}

/**
 * A stored string, or undefined when it holds nothing.
 *
 * An empty string and an absent key mean the same thing to every reader — "the
 * gym has not set this" — and collapsing them here means the site's fallbacks
 * are written once rather than at each use.
 */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}
