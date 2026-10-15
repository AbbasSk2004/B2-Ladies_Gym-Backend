/**
 * The content import itself: one implementation, two callers.
 *
 *   prisma/content-bootstrap.ts   production. Conservative: fills gaps, reports
 *                                 everything it found, overwrites nothing.
 *   prisma/seed.ts                development. Same canonical values, allowed to
 *                                 replace, because a development database is a
 *                                 database the seed owns.
 *
 * ─── THE RULE ────────────────────────────────────────────────────────────────
 *
 * A field is written only when it is UNSET in the database. "Unset" means null,
 * an empty string, an empty array or an empty object — the shapes a column has
 * before anything filled it. A field that already holds a value is never
 * touched, whether that value came from this import or from an administrator
 * editing the plan this morning.
 *
 * Two consequences, both intended:
 *
 *   • Re-running the import is a no-op. Every row it wrote on the first run now
 *     holds a value, so the second run finds nothing to fill.
 *   • An administrator's edit survives. If the price is $60 rather than the
 *     imported $55, the import leaves the $60 alone and reports the difference
 *     so a human can decide which is right. It never silently reverts her.
 *
 * The report is the point. A normal run prints what it created, what it filled
 * and — importantly — what it found already set to something other than the
 * canonical value. That last list is the one a deployment reads: it says "this
 * database disagrees with the website you think you imported".
 *
 * Nothing here deletes. A plan or a review that is absent from the canonical
 * set is left exactly where it is.
 */

import type { Models } from '../contract';
import {
  asNumeric,
  asTimestamp,
  asVarchar,
  type InputJsonValue,
  type User,
} from '../../src/core/prisma/types';
import {
  CANONICAL_CURRENCIES,
  CANONICAL_FAQS,
  CANONICAL_PACKAGES,
  CANONICAL_PLANS,
  CANONICAL_SCHEDULE_NAME,
  CANONICAL_SECTIONS,
  CANONICAL_SERVICES,
  CANONICAL_TESTIMONIALS,
  CANONICAL_WEEK,
} from './public-content';

/**
 * The client the import writes through.
 *
 * Only the ORM surface is needed, and typing it that way keeps the import a
 * plain function of its data layer: the two entry points pass the process-wide
 * `db` singleton, and the integration suite passes the injectable
 * `PrismaService` — both expose the same `orm` facet.
 */
type ImportClient = Pick<typeof import('../../src/core/prisma/db').db, 'orm'>;

/** A `timestamptz` write value; every timestamp column shares this shape. */
type Timestamp = User['updatedAt'];

const now = (): Timestamp => asTimestamp<Timestamp>(new Date());

/* -------------------------------------------------------------------------- */
/* Comparison                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Reduces any stored or canonical value to a comparable primitive shape.
 *
 * Necessary because the two sides are typed differently for the same fact:
 * `price_minor` arrives from Prisma as a `bigint` and is written as one,
 * `usd_equivalent_display` as PostgreSQL `numeric` text against a canonical
 * string, and every JSON column comes back with its keys in Postgres's own
 * order rather than the order they were written in. Comparing the raw values
 * would report a change on every run for rows nobody touched.
 */
function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return Object.fromEntries(entries.map(([key, entry]) => [key, normalize(entry)]));
  }
  return value;
}

function sameValue(stored: unknown, canonical: unknown): boolean {
  return JSON.stringify(normalize(stored)) === JSON.stringify(normalize(canonical));
}

/**
 * True when a stored value carries no information: the state a column is in
 * before anything has filled it. This is what makes the import additive.
 */
function isUnset(value: unknown): boolean {
  const normalized = normalize(value);
  if (normalized === null) return true;
  if (typeof normalized === 'string') return normalized.trim() === '';
  if (Array.isArray(normalized)) return normalized.length === 0;
  if (typeof normalized === 'object') return Object.keys(normalized).length === 0;
  return false;
}

/* -------------------------------------------------------------------------- */
/* Field reconciliation                                                        */
/* -------------------------------------------------------------------------- */

interface Reconciliation<T> {
  /** Fields to write, because the database holds nothing there yet. */
  fill: Partial<T>;
  /** Fields already holding a different value. Reported, never overwritten. */
  diverged: string[];
  /** Every canonical field already matches. */
  identical: boolean;
}

/**
 * Generic over the canonical record so the caller can hand `fill` straight to
 * the update: `Partial<typeof canonical>` is exactly the shape it accepts, with
 * no cast at the call site.
 */
function reconcile<T extends Record<string, unknown>>(
  existing: Record<string, unknown>,
  canonical: T,
): Reconciliation<T> {
  const fill: Record<string, unknown> = {};
  const diverged: string[] = [];

  for (const [field, wanted] of Object.entries(canonical)) {
    const stored = existing[field];
    if (isUnset(stored)) {
      // An unset field is only worth writing if the canonical value says
      // something. `limitations: []` on the special-offer plan is a real,
      // deliberate "none", and writing an empty array over an empty array is
      // noise in the report.
      if (!isUnset(wanted)) fill[field] = wanted;
      continue;
    }
    if (!sameValue(stored, wanted)) diverged.push(field);
  }

  return {
    fill: fill as Partial<T>,
    diverged,
    identical: Object.keys(fill).length === 0 && diverged.length === 0,
  };
}

/* -------------------------------------------------------------------------- */
/* Report                                                                      */
/* -------------------------------------------------------------------------- */

export interface ImportReport {
  created: string[];
  filled: { label: string; fields: string[] }[];
  unchanged: string[];
  /** Rows whose stored values disagree with the canonical set. */
  diverged: { label: string; fields: string[] }[];
  /** Rows the import deliberately left alone (overwrite disabled, or hidden). */
  skipped: { label: string; why: string }[];
  /** Rows still holding a placeholder after the run — the import could not complete them. */
  incomplete: string[];
}

function emptyReport(): ImportReport {
  return { created: [], filled: [], unchanged: [], diverged: [], skipped: [], incomplete: [] };
}

/* -------------------------------------------------------------------------- */
/* Import                                                                      */
/* -------------------------------------------------------------------------- */

export interface ImportOptions {
  /**
   * Replace values that are already set. The development seed turns this on
   * because it owns its database; a deployment leaves it off and passes
   * `--overwrite` only when it means to discard local edits.
   */
  overwrite?: boolean;
}

/** The columns a section reconciliation may write. */
type SectionUpdate = Partial<
  Pick<
    Models.public_ContentSections,
    'draft' | 'published' | 'status' | 'publishedAt' | 'updatedAt'
  >
>;

export async function importCanonicalContent(
  client: ImportClient,
  options: ImportOptions = {},
): Promise<ImportReport> {
  const overwrite = options.overwrite === true;
  const report = emptyReport();

  /* ---- Currencies ------------------------------------------------------- */
  // Reference data, not content. The import needs them present before a plan
  // can reference a currency code, and their values are facts about money
  // rather than anything the gym edits.
  for (const currency of CANONICAL_CURRENCIES) {
    const code = asVarchar<3>(currency.code);
    const updatedAt = now();
    await client.orm.public.Currencies.upsert({
      create: {
        code,
        exponent: currency.exponent,
        unitsPerUsd:
          currency.unitsPerUsd === null ? null : asNumeric<18, 6>(currency.unitsPerUsd),
        updatedAt,
      },
      update: { updatedAt },
      conflictOn: { code },
    });
  }

  /* ---- Singleton sections ----------------------------------------------- */
  for (const section of CANONICAL_SECTIONS) {
    const existing = await client.orm.public.ContentSections.first({ key: section.key });
    const updatedAt = now();

    if (!existing) {
      await client.orm.public.ContentSections.create({
        key: section.key,
        draft: section.payload,
        published: section.payload,
        status: 'PUBLISHED',
        publishedAt: updatedAt,
        updatedAt,
      });
      report.created.push(`section ${section.key}`);
      continue;
    }

    const reconciliation = reconcile(
      existing.draft as Record<string, unknown>,
      section.payload,
    );

    if (overwrite) {
      await client.orm.public.ContentSections.where({ key: section.key }).update({
        draft: section.payload,
        published: section.payload,
        status: 'PUBLISHED',
        publishedAt: existing.publishedAt ?? updatedAt,
        updatedAt,
      });
      report.filled.push({
        label: `section ${section.key}`,
        fields: reconciliation.diverged.length > 0 ? reconciliation.diverged : ['(replaced)'],
      });
      continue;
    }

    if (reconciliation.identical) {
      report.unchanged.push(`section ${section.key}`);
      continue;
    }

    if (reconciliation.diverged.length > 0) {
      report.diverged.push({
        label: `section ${section.key}`,
        fields: reconciliation.diverged,
      });
    }

    const storedDraft = existing.draft as Record<string, InputJsonValue>;
    const storedPublished = existing.published as Record<string, InputJsonValue> | null;
    const data: SectionUpdate = {};

    // The reconciled keys are payload keys (eyebrow, navigation, …), so they
    // are merged INTO the payload rather than assigned beside it.
    if (Object.keys(reconciliation.fill).length > 0) {
      data.draft = { ...storedDraft, ...reconciliation.fill } as InputJsonValue;
    }

    // A section is read from `published`, so a payload filled only into `draft`
    // would never reach the website. Only the keys the draft was missing are
    // added, so a published snapshot an administrator deliberately holds back
    // is not replaced wholesale.
    //
    // [INVARIANT] status = PUBLISHED implies published IS NOT NULL, so a section
    // that has never been published cannot simply be given a draft — there is
    // no published snapshot to merge into, and inventing one would publish a
    // draft nobody approved.
    if (storedPublished !== null) {
      const missingFromPublished = Object.fromEntries(
        Object.entries(reconciliation.fill).filter(([field]) => isUnset(storedPublished[field])),
      );
      if (Object.keys(missingFromPublished).length > 0) {
        data.published = {
          ...storedPublished,
          ...missingFromPublished,
        } as InputJsonValue;
      }
    }

    const filledFields = Object.keys(reconciliation.fill);
    if (Object.keys(data).length > 0) {
      // A write through Prisma 6 refreshed `updatedAt` for us; Prisma 8 dropped
      // the directive, so the import stamps it explicitly.
      data.updatedAt = updatedAt;
      await client.orm.public.ContentSections.where({ key: section.key }).update(data);
      report.filled.push({ label: `section ${section.key}`, fields: filledFields });
    } else {
      report.unchanged.push(`section ${section.key}`);
    }
  }

  /* ---- Membership plans -------------------------------------------------- */
  for (const plan of CANONICAL_PLANS) {
    const canonical = {
      name: plan.name,
      description: plan.description,
      period: plan.period,
      durationDays: plan.durationDays,
      priceMinor: plan.priceMinor,
      currencyCode: asVarchar<3>(plan.currencyCode),
      usdEquivalentDisplay:
        plan.usdEquivalentDisplay === null ? null : asNumeric<12, 2>(plan.usdEquivalentDisplay),
      entitlementMode: plan.entitlementMode,
      includedPerCycle: plan.includedPerCycle,
      perClassPriceMinor: plan.perClassPriceMinor,
      benefits: plan.benefits,
      limitations: plan.limitations,
      billingPeriod: plan.billingPeriod,
      featured: plan.featured,
      position: plan.position,
    };

    const existing = await client.orm.public.MembershipPlans.first({ id: plan.id });
    const label = `plan ${plan.name.en}`;
    const updatedAt = now();

    if (!existing) {
      await client.orm.public.MembershipPlans.create({
        id: plan.id,
        ...canonical,
        // Published, because this content is on the live public site today.
        status: 'PUBLISHED',
        publishedAt: updatedAt,
        updatedAt,
      });
      report.created.push(label);
      continue;
    }

    const reconciliation = reconcile(existing as unknown as Record<string, unknown>, canonical);
    if (reconciliation.diverged.length > 0) {
      report.diverged.push({ label, fields: reconciliation.diverged });
    }

    const fill = overwrite ? canonical : reconciliation.fill;

    if (Object.keys(fill).length === 0) {
      report.unchanged.push(label);
      continue;
    }

    await client.orm.public.MembershipPlans.where({ id: plan.id }).update({
      ...fill,
      updatedAt,
      // A plan that has never been published is completed by publishing it:
      // it is content the website is already showing. A plan an administrator
      // deliberately hid stays hidden — `status` is never in the fill set.
      ...(existing.status === 'DRAFT' && existing.publishedAt === null
        ? { status: 'PUBLISHED' as const, publishedAt: updatedAt }
        : {}),
    });
    report.filled.push({ label, fields: Object.keys(fill) });
  }

  /* ---- Personal-training bundles ---------------------------------------- */
  for (const bundle of CANONICAL_PACKAGES) {
    const canonical = {
      name: bundle.name,
      description: bundle.description,
      sessions: bundle.sessions,
      sessionMinutes: bundle.sessionMinutes,
      priceMinor: bundle.priceMinor,
      currencyCode: asVarchar<3>(bundle.currencyCode),
      billingPeriod: bundle.billingPeriod,
      benefits: bundle.benefits,
      position: bundle.position,
    };
    const existing = await client.orm.public.TrainingPackages.first({ id: bundle.id });
    const label = `package ${bundle.name.en}`;
    const updatedAt = now();

    if (!existing) {
      await client.orm.public.TrainingPackages.create({
        id: bundle.id,
        ...canonical,
        status: 'PUBLISHED',
        publishedAt: updatedAt,
        updatedAt,
      });
      report.created.push(label);
      continue;
    }

    const reconciliation = reconcile(existing as unknown as Record<string, unknown>, canonical);
    if (reconciliation.diverged.length > 0) {
      report.diverged.push({ label, fields: reconciliation.diverged });
    }

    const fill = overwrite ? canonical : reconciliation.fill;
    if (Object.keys(fill).length === 0) {
      report.unchanged.push(label);
      continue;
    }

    await client.orm.public.TrainingPackages.where({ id: bundle.id }).update({
      ...fill,
      updatedAt,
      ...(existing.status === 'DRAFT' && existing.publishedAt === null
        ? { status: 'PUBLISHED' as const, publishedAt: updatedAt }
        : {}),
    });
    report.filled.push({ label, fields: Object.keys(fill) });
  }

  /* ---- Services ---------------------------------------------------------- */
  for (const service of CANONICAL_SERVICES) {
    const canonical = {
      title: service.title,
      description: service.description,
      icon: service.icon,
      image: service.image ?? undefined,
      position: service.position,
    };
    const existing = await client.orm.public.Services.first({ id: service.id });
    const label = `service ${service.title.en}`;
    const updatedAt = now();

    if (!existing) {
      await client.orm.public.Services.create({
        id: service.id,
        ...canonical,
        status: 'PUBLISHED',
        updatedAt,
      });
      report.created.push(label);
      continue;
    }

    const reconciliation = reconcile(existing as unknown as Record<string, unknown>, canonical);
    if (reconciliation.diverged.length > 0) {
      report.diverged.push({ label, fields: reconciliation.diverged });
    }

    const fill = overwrite ? canonical : reconciliation.fill;
    if (Object.keys(fill).length === 0) {
      report.unchanged.push(label);
      continue;
    }

    await client.orm.public.Services.where({ id: service.id }).update({
      ...fill,
      updatedAt,
      ...(existing.status === 'DRAFT' ? { status: 'PUBLISHED' as const } : {}),
    });
    report.filled.push({ label, fields: Object.keys(fill) });
  }

  /* ---- FAQs -------------------------------------------------------------- */
  for (const faq of CANONICAL_FAQS) {
    const canonical = {
      question: faq.question,
      answer: faq.answer,
      position: faq.position,
    };
    const existing = await client.orm.public.Faqs.first({ id: faq.id });
    const label = `faq ${faq.id.slice(-4)}`;
    const updatedAt = now();

    if (!existing) {
      await client.orm.public.Faqs.create({
        id: faq.id,
        ...canonical,
        status: 'PUBLISHED',
        updatedAt,
      });
      report.created.push(label);
      continue;
    }

    const reconciliation = reconcile(existing as unknown as Record<string, unknown>, canonical);
    if (reconciliation.diverged.length > 0) {
      report.diverged.push({ label, fields: reconciliation.diverged });
    }

    const fill = overwrite ? canonical : reconciliation.fill;
    if (Object.keys(fill).length === 0) {
      report.unchanged.push(label);
      continue;
    }

    await client.orm.public.Faqs.where({ id: faq.id }).update({
      ...fill,
      updatedAt,
      ...(existing.status === 'DRAFT' ? { status: 'PUBLISHED' as const } : {}),
    });
    report.filled.push({ label, fields: Object.keys(fill) });
  }

  /* ---- Reviews ----------------------------------------------------------- */
  for (const testimonial of CANONICAL_TESTIMONIALS) {
    const canonical = {
      name: testimonial.name,
      quote: testimonial.quote,
      rating: testimonial.rating,
      position: testimonial.position,
    };
    const existing = await client.orm.public.Testimonials.first({ id: testimonial.id });
    const label = `review ${testimonial.name.en}`;

    if (!existing) {
      await client.orm.public.Testimonials.create({
        id: testimonial.id,
        ...canonical,
        // Published, because these are the reviews the live site renders and
        // the content owner supplied them. A review arriving from a public
        // form is a different path and still lands PENDING.
        status: 'PUBLISHED',
        source: 'ADMIN',
        reviewedAt: now(),
      });
      report.created.push(label);
      continue;
    }

    const reconciliation = reconcile(existing as unknown as Record<string, unknown>, canonical);
    if (reconciliation.diverged.length > 0) {
      report.diverged.push({ label, fields: reconciliation.diverged });
    }

    const fill = overwrite ? canonical : reconciliation.fill;
    if (Object.keys(fill).length === 0) {
      // A review an administrator hid stays hidden: moderation decisions are
      // not content drift, so `status` is deliberately not part of the fill.
      if (existing.status === 'PENDING') {
        report.skipped.push({ label, why: 'awaiting moderation (status PENDING)' });
      } else {
        report.unchanged.push(label);
      }
      continue;
    }

    await client.orm.public.Testimonials.where({ id: testimonial.id }).update(fill);
    report.filled.push({ label, fields: Object.keys(fill) });
  }

  /* ---- Opening hours ----------------------------------------------------- */
  // One schedule, seven days, no times — exactly what the live site renders.
  // Not iterated from a list because there is only ever one to import, and the
  // active-schedule uniqueness means a second would be rejected anyway.
  {
    const existing = await client.orm.public.OpeningSchedules
      .orderBy((schedule) => schedule.createdAt.asc())
      .include('openingDays', (day) => day.include('openingPeriods'))
      .first();

    if (!existing) {
      await client.orm.public.OpeningSchedules.create({
        name: CANONICAL_SCHEDULE_NAME,
        isActive: true,
        status: 'PUBLISHED',
        updatedAt: now(),
        // The schedule and its days are one atomic nested create, exactly as
        // before — a schedule that exists without its seven days would be an
        // import that half ran.
        openingDays: (days) =>
          days.create(CANONICAL_WEEK.map((weekday) => ({ weekday, closed: false }))),
      });
      report.created.push('opening schedule Regular');
    } else {
      const missingDays = CANONICAL_WEEK.filter(
        (weekday) => !existing.openingDays.some((day) => day.weekday === weekday),
      );

      // The site publishes a day as "open, times to be confirmed". A day the
      // database has marked closed, or given opening times it invented, is a
      // real difference between what is stored and what the website shows. It
      // is reported here rather than corrected, because the times might be the
      // desk's genuine hours entered through the CMS.
      const differingDays = existing.openingDays.filter(
        (day) => day.closed || day.openingPeriods.length > 0,
      );
      if (differingDays.length > 0) {
        report.diverged.push({
          label: 'opening schedule Regular',
          fields: differingDays.map((day) =>
            day.openingPeriods.length > 0
              ? `${day.weekday} (${day.openingPeriods.length} time block(s) not in the source)`
              : `${day.weekday} (closed, source has it open at unspecified times)`,
          ),
        });
      }

      if (overwrite) {
        await client.orm.public.OpeningPeriods
          .where((period) => period.day.some((day) => day.scheduleId.eq(existing.id)))
          .deleteAll();
        await client.orm.public.OpeningDays
          .where((day) => day.scheduleId.eq(existing.id))
          .updateAll({ closed: false });
      }

      if (missingDays.length > 0) {
        // `skipDuplicates` on the (schedule_id, weekday) unique index becomes
        // an `onConflict: 'skip'` insert of the missing days.
        await client.orm.public.OpeningDays.createAll(
          missingDays.map((weekday) => ({ scheduleId: existing.id, weekday, closed: false })),
          { onConflict: 'skip', conflictOn: ['scheduleId', 'weekday'] },
        );
        report.filled.push({
          label: 'opening schedule Regular',
          fields: missingDays.map((weekday) => `day ${weekday}`),
        });
      } else if (differingDays.length === 0) {
        report.unchanged.push('opening schedule Regular');
      } else if (overwrite) {
        report.filled.push({
          label: 'opening schedule Regular',
          fields: ['(days reset to the source)'],
        });
      } else {
        report.skipped.push({
          label: 'opening schedule Regular',
          why: 'days differ from the source; left alone',
        });
      }

      // The public read only ever serves the ACTIVE schedule, so a schedule
      // that is imported but inactive would be invisible. Activating it is a
      // content decision rather than an administrator's, so it is taken here —
      // but only when nothing else is active, never by displacing one.
      if (!existing.isActive) {
        const otherActive = await client.orm.public.OpeningSchedules
          .where((schedule) => schedule.isActive.eq(true))
          .aggregate((aggregate) => ({ n: aggregate.count() }));
        if (otherActive.n === 0) {
          await client.orm.public.OpeningSchedules.where({ id: existing.id }).update({
            isActive: true,
            updatedAt: now(),
            ...(existing.status === 'DRAFT' ? { status: 'PUBLISHED' as const } : {}),
          });
          report.filled.push({ label: 'opening schedule Regular', fields: ['isActive'] });
        } else {
          report.skipped.push({
            label: 'opening schedule Regular',
            why: 'another schedule is active; not displacing it',
          });
        }
      }
    }
  }

  /* ---- Incompleteness ---------------------------------------------------- */
  // A plan whose period label is still the migration's empty sentinel would
  // print a blank line above its price. Reported rather than guessed at, and
  // caught here rather than at render time.
  const publishedPlans = await client.orm.public.MembershipPlans
    .where((plan) => plan.status.eq('PUBLISHED'))
    .select('name', 'billingPeriod')
    .all();
  for (const plan of publishedPlans) {
    if (isUnset(plan.billingPeriod)) {
      report.incomplete.push(`plan ${JSON.stringify(plan.name)} has no billing period label`);
    }
  }

  return report;
}

/* -------------------------------------------------------------------------- */
/* Reporting                                                                   */
/* -------------------------------------------------------------------------- */

export function printReport(report: ImportReport): void {
  const list = (items: string[], prefix = '  '): void => {
    for (const item of items) console.log(`${prefix}${item}`);
  };

  console.log('Content import');
  console.log(`  created   ${report.created.length}`);
  if (report.created.length > 0) list(report.created);
  console.log(`  filled    ${report.filled.length}`);
  for (const entry of report.filled) console.log(`    ${entry.label}: ${entry.fields.join(', ')}`);
  console.log(`  unchanged ${report.unchanged.length}`);
  if (report.skipped.length > 0) {
    console.log(`  skipped   ${report.skipped.length}`);
    for (const entry of report.skipped) console.log(`    ${entry.label}: ${entry.why}`);
  }

  if (report.diverged.length > 0) {
    console.log('');
    console.log(`  DIVERGED  ${report.diverged.length} — these already hold a different value`);
    console.log('            and were left exactly as they are. Check whether the');
    console.log('            database or the website is the one that is out of date.');
    for (const entry of report.diverged) {
      console.log(`    ${entry.label}: ${entry.fields.join(', ')}`);
    }
  }

  if (report.incomplete.length > 0) {
    console.log('');
    console.log(`  INCOMPLETE ${report.incomplete.length}`);
    for (const entry of report.incomplete) console.log(`    ${entry}`);
  }
}
