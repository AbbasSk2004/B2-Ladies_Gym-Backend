import type {
  ContentStatus,
  EntitlementMode,
  SectionStatus,
  ServiceIcon,
  TestimonialSource,
  TestimonialStatus,
  Weekday,
} from '../../core/prisma/types';

/* -------------------------------------------------------------------------- */
/* Public                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The public website's content, in the shape the site already renders.
 *
 * It mirrors `HomePageContent` in the frontend's `src/types/content.ts` section
 * for section, so the content repository's swap is a passthrough rather than a
 * translation. Two deliberate differences:
 *
 *   • No `labels`. The ~40 interface strings are chrome — "Skip to content",
 *     "Previous review" — and this API does not ship UI copy.
 *   • No `action` on a plan card. The card's "enquire" button is a navigation
 *     decision the site owns, not content anyone edits.
 *
 * Every price is emitted as integer minor units plus the currency's exponent,
 * and never as a float. The card divides by 10^exponent to display it, which is
 * exact for USD cents and for whole pounds, and the amount the API would charge
 * is the same integer.
 */
export interface PublicMembershipPlanView {
  id: string;
  /** The site's own vocabulary — "daily" / "monthly", not the column's enum. */
  period: 'daily' | 'monthly';
  name: unknown;
  description: unknown;
  /** Minor units, as a string so a large LBP value keeps every digit. */
  priceMinor: string;
  currencyCode: string;
  /** 2 for USD, 0 for LBP. The card needs it to place the decimal point. */
  currencyExponent: number;
  /** Display only — the dollar figure beside a pound price. Never summed. */
  usdEquivalentDisplay: string | null;
  billingPeriod: unknown;
  benefits: unknown;
  limitations: unknown;
  featured: boolean;
  entitlementMode: EntitlementMode;
  includedPerCycle: number | null;
  durationDays: number;
  position: number;
}

/** Advertising only: there is no way to buy one of these through this API. */
export interface PublicTrainingPackageView {
  id: string;
  name: unknown;
  description: unknown;
  sessions: number;
  /** Minutes in one session, or null when the bundle does not state one. */
  sessionMinutes: number | null;
  priceMinor: string;
  currencyCode: string;
  currencyExponent: number;
  billingPeriod: unknown;
  benefits: unknown;
  position: number;
}

export interface PublicServiceView {
  id: string;
  title: unknown;
  description: unknown;
  icon: ServiceIcon;
  image: unknown;
  position: number;
}

export interface PublicTestimonialView {
  id: string;
  name: unknown;
  quote: unknown;
  role: unknown;
  rating: number | null;
  position: number;
}

export interface PublicFaqView {
  id: string;
  question: unknown;
  answer: unknown;
  position: number;
}

/**
 * One weekday of the active schedule.
 *
 * `weekday` is the enum, not a translated name — the site turns `MON` into
 * "Monday" or "الإثنين" with its own copy, the same way it labels every other
 * calendar value. `periods` is empty while the gym has not published times,
 * which is exactly what the live site shows today.
 */
export interface PublicOpeningDayView {
  weekday: Weekday;
  closed: boolean;
  periods: { opensAt: string; closesAt: string }[];
}

export interface PublicHomeContentView {
  site: unknown;
  hero: unknown;
  about: unknown;
  services: unknown;
  serviceItems: PublicServiceView[];
  memberships: unknown;
  plans: Record<'daily' | 'monthly', PublicMembershipPlanView[]>;
  packages: PublicTrainingPackageView[];
  visit: unknown;
  openingHours: PublicOpeningDayView[];
  location: unknown;
  testimonials: unknown;
  reviewItems: PublicTestimonialView[];
  cta: unknown;
  faq: unknown;
  faqItems: PublicFaqView[];
  footer: unknown;
}

/* -------------------------------------------------------------------------- */
/* Admin                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * A singleton section: the draft the admin edits and the snapshot the public
 * site reads. Saving writes `draft`; publishing copies it to `published`;
 * unpublishing flips `status` to HIDDEN and keeps both.
 */
export interface SectionBlockView {
  draft: unknown;
  published: unknown;
  status: SectionStatus;
  updatedAt: string;
  publishedAt: string | null;
}

/**
 * One uploaded image, as the admin API answers with it.
 *
 * `url` is the Cloudinary `secure_url` the payload stores. `publicId` is
 * returned alongside it for the console's own diagnostics, and is what the
 * cleanup pass derives again from the URL — the field is a convenience, not a
 * second source of truth. The dimensions are Cloudinary's reading of the file,
 * which is what the site's `Media` type needs to reserve the right space before
 * the picture arrives.
 */
export interface ImageUploadView {
  url: string;
  publicId: string;
  width: number;
  height: number;
}

export interface ServiceItemView {
  id: string;
  title: unknown;
  description: unknown;
  icon: ServiceIcon;
  image: unknown;
  status: ContentStatus;
  position: number;
  updatedAt: string;
}

/**
 * A plan as the CMS edits it.
 *
 * `price` is in major units because that is the number the form shows and the
 * admin types; the column keeps minor units. It is NOT a second source of
 * truth — the same row is what the website renders and what a purchase
 * snapshots, and the conversion happens once, here.
 */
export interface MembershipPlanItemView {
  id: string;
  type: 'daily' | 'monthly';
  name: unknown;
  description: unknown;
  price: number | null;
  currency: string;
  durationDays: number;
  billingPeriod: unknown;
  features: unknown;
  featured: boolean;
  status: ContentStatus;
  position: number;
  updatedAt: string;
}

/**
 * A personal-training bundle as the console manages it. Same row the website
 * advertises; `price` is in major units for the form, exactly as the plan view
 * does it, and the minor-unit column stays authoritative.
 */
export interface TrainingPackageItemView {
  id: string;
  name: unknown;
  description: unknown;
  sessions: number;
  sessionMinutes: number | null;
  price: number | null;
  currency: string;
  billingPeriod: unknown;
  benefits: unknown;
  status: ContentStatus;
  position: number;
  updatedAt: string;
}

export interface TestimonialItemView {
  id: string;
  name: unknown;
  quote: unknown;
  role: unknown;
  rating: number | null;
  status: TestimonialStatus;
  source: TestimonialSource;
  /** Private moderation data. Present in this view only; never in a public one. */
  reviewerPhone: string | null;
  submittedAt: string;
  reviewedAt: string | null;
  position: number;
}

export interface FaqItemView {
  id: string;
  question: unknown;
  answer: unknown;
  status: ContentStatus;
  position: number;
  updatedAt: string;
}

export interface OpeningScheduleView {
  id: string;
  name: unknown;
  days: {
    weekday: Weekday;
    closed: boolean;
    periods: { id: string; opensAt: string; closesAt: string }[];
  }[];
  active: boolean;
  status: ContentStatus;
  updatedAt: string;
}

export interface AdminContentView {
  hero: SectionBlockView;
  about: SectionBlockView;
  cta: SectionBlockView;
  location: SectionBlockView;
  footer: SectionBlockView;
  settings: SectionBlockView;
  services: ServiceItemView[];
  plans: MembershipPlanItemView[];
  packages: TrainingPackageItemView[];
  testimonials: TestimonialItemView[];
  faqs: FaqItemView[];
  schedules: OpeningScheduleView[];
  servicesHeading: unknown;
  plansHeading: unknown;
  testimonialsHeading: unknown;
  faqHeading: unknown;
}
