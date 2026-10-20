import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Matches,
  Min,
  ValidateBy,
  ValidateNested,
  type ValidationOptions,
} from 'class-validator';
import type { ServiceIcon } from '../../../core/prisma/types';
import { isOptionalSocialUrl, type SocialPlatform } from '../social';
import { normalizeReviewName, normalizeReviewPhone } from '../review-normalization';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/**
 * A cleared image field arrives as `null` or `""` from the console; both mean
 * "no picture". Normalised to `undefined` so `@IsOptional` reads the field as
 * absent rather than as an invalid URL.
 */
const blankToUndefined = ({ value }: { value: unknown }): unknown => {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

/** A cleared image object arrives as `null`; write it as "absent". */
const nullToUndefined = ({ value }: { value: unknown }): unknown =>
  value === null ? undefined : value;

/**
 * Where a stored image may live.
 *
 * Accepts an absolute http(s) URL — Cloudinary's `secure_url`, or a picture the
 * gym already hosts — and a site-relative path such as `/images/hero-demo.jpg`.
 * Refuses `blob:` and `data:`: a blob URL only means anything inside the tab
 * that created it, and storing one points the website at a picture no browser
 * can load.
 */
function isImageLocation(value: unknown): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }
  // Site-relative. `//host/...` is protocol-relative, not relative.
  return value.startsWith('/') && !value.startsWith('//') && !/\s/.test(value);
}

/** The decorator form of `isImageLocation`, with a constraint KEY as message. */
function IsImageLocation(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'mustBeAnImageUrl',
      validator: {
        validate: (value: unknown) => isImageLocation(value),
        defaultMessage: () => 'mustBeAnImageUrl',
      },
    },
    options,
  );
}

/**
 * A social link, checked against the platform's own domains.
 *
 * The rule itself is in `../social`, shared with the service — this is only the
 * decorator that makes class-validator ask it. The message is a constraint KEY,
 * not a sentence, because the frontend owns the wording in both languages.
 */
function IsSocialLink(
  platform: SocialPlatform,
  options?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: `isSocialLink:${platform}`,
      validator: {
        validate: (value: unknown) => isOptionalSocialUrl(platform, value),
        defaultMessage: () => `mustBeA${platform[0]!.toUpperCase()}${platform.slice(1)}Link`,
      },
    },
    options,
  );
}

/**
 * Bilingual copy. Both languages are required wherever the public section
 * requires them, because a heading present in only one is a blank section for
 * half the visitors — the same reason the database has a CHECK for it.
 */
export class ContentTextDto {
  @Transform(trim)
  @IsString()
  @Length(1, 240)
  en!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 240)
  ar!: string;
}

/** A paragraph. Long enough for an FAQ answer or a section's supporting text. */
export class ContentLongTextDto {
  @Transform(trim)
  @IsString()
  @Length(1, 2000)
  en!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 2000)
  ar!: string;
}

/** A link or button. `href` is a fragment, a path, or an absolute URL. */
export class ContentActionDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  label!: ContentTextDto;

  @Transform(trim)
  @IsString()
  @Length(1, 500)
  href!: string;
}

export class ContentImageDto {
  @Transform(blankToUndefined)
  @IsString()
  @Length(1, 500)
  @IsImageLocation()
  src!: string;

  @ValidateNested()
  @Type(() => ContentTextDto)
  alt!: ContentTextDto;

  @IsInt()
  @Min(1)
  @Max(20_000)
  width!: number;

  @IsInt()
  @Min(1)
  @Max(20_000)
  height!: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(80)
  objectPosition?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(80)
  objectPositionRtl?: string;

  /** True while the picture is a design sample. The site marks it as one. */
  @IsOptional()
  @IsBoolean()
  demo?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Singleton sections                                                          */
/* -------------------------------------------------------------------------- */

export class HeroContentDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  eyebrow!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  title!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  titleAccent!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description!: ContentLongTextDto;

  @ValidateNested()
  @Type(() => ContentActionDto)
  action!: ContentActionDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  footnote!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  imageCaption!: ContentTextDto;

  @IsOptional()
  @Transform(nullToUndefined)
  @ValidateNested()
  @Type(() => ContentImageDto)
  image?: ContentImageDto;
}

/**
 * The call-to-action band between the reviews and the FAQ.
 *
 * A headline, one sentence of persuasion and a button. `quote` keeps its line
 * breaks: the site renders it with `whitespace-pre-line`, so a line the
 * administrator breaks is a line the site breaks.
 */
export class CtaContentDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  eyebrow!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  quote!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description!: ContentLongTextDto;

  @ValidateNested()
  @Type(() => ContentActionDto)
  action!: ContentActionDto;
}

export class AboutContentDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  eyebrow!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  title!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description!: ContentLongTextDto;

  @ValidateNested()
  @Type(() => ContentLongTextDto)
  supportingText!: ContentLongTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  imageCaption!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  signature!: ContentTextDto;

  @IsOptional()
  @Transform(nullToUndefined)
  @ValidateNested()
  @Type(() => ContentImageDto)
  image?: ContentImageDto;
}

/**
 * The gym's whereabouts.
 *
 * Every field is optional, and the section is publishable while all of them are
 * empty — that is the live site's current state, and a page that says "address
 * to follow" is better than one that shows an address nobody confirmed.
 */
export class LocationContentDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => ContentLongTextDto)
  address?: ContentLongTextDto;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  googleMapsUrl?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  phone?: string;

  /**
   * Derived from `phone`, never typed.
   *
   * It is declared here — rather than dropped from the payload — because the
   * pipe rejects an unknown property outright, and the CMS round-trips a stored
   * draft back on every save. The service recomputes it from `phone` regardless
   * of what arrives, so this field is read-only in practice and the two can
   * never disagree.
   */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  whatsappUrl?: string;

  /** Each optional, and each checked against its own platform's domains. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @IsSocialLink('instagram')
  instagramUrl?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @IsSocialLink('facebook')
  facebookUrl?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @IsSocialLink('tiktok')
  tiktokUrl?: string;
}

export class FooterContentDto {
  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description!: ContentLongTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  copyright!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  note!: ContentTextDto;
}

/**
 * Site identity, SEO and the navigation.
 *
 * `seoImage` is a path or URL, checked as a URL only when it is absolute, so the
 * site's own `/images/...` assets remain valid.
 *
 * `logoUrl` and `seoImage` are both uploaded images now, and both are stored as
 * the Cloudinary `secure_url` the upload returned — but both still accept a path
 * or a hand-pasted URL, so a picture the gym already hosts keeps working.
 */
export class SiteMetaDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  name!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  descriptor!: ContentTextDto;

  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => ContentActionDto)
  navigation!: ContentActionDto[];

  @ValidateNested()
  @Type(() => ContentActionDto)
  navigationAction!: ContentActionDto;

  @Transform(trim)
  @IsString()
  @Length(1, 200)
  seoTitle!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 400)
  seoDescription!: string;

  @IsOptional()
  @Transform(blankToUndefined)
  @IsString()
  @MaxLength(500)
  @IsImageLocation()
  seoImage?: string;

  /** The site's own mark, rendered in the header and the footer. */
  @IsOptional()
  @Transform(blankToUndefined)
  @IsString()
  @MaxLength(500)
  @IsImageLocation()
  logoUrl?: string;

  /**
   * Retired ribbon keys some stored settings payloads still carry.
   *
   * The site no longer reads them, but the console round-trips the stored draft
   * on every save, and `forbidNonWhitelisted` would otherwise turn each save
   * into a 422. Declared only so the payload passes validation; the service
   * drops them before the write.
   */
  @IsOptional()
  preview?: boolean;

  @IsOptional()
  previewLabel?: unknown;
}

/** The four section headings the CMS edits. */
export class SectionHeadingDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  eyebrow!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentTextDto)
  title!: ContentTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description?: ContentLongTextDto;
}

/** Which sections exist once. Used for the publish/unpublish routes. */
export const SINGLETON_SECTIONS = [
  'hero',
  'about',
  'location',
  'footer',
  'settings',
  'cta',
] as const;
export type SingletonSection = (typeof SINGLETON_SECTIONS)[number];

export class SingletonSectionParamDto {
  @IsIn(SINGLETON_SECTIONS)
  section!: SingletonSection;
}

/** The headings, which publish with the collections they introduce. */
export const HEADING_KEYS = ['services', 'plans', 'testimonials', 'faq'] as const;
export type HeadingKey = (typeof HEADING_KEYS)[number];

export class HeadingKeyParamDto {
  @IsIn(HEADING_KEYS)
  key!: HeadingKey;
}

/* -------------------------------------------------------------------------- */
/* Collections                                                                 */
/* -------------------------------------------------------------------------- */

/** The state a collection item is in. ARCHIVED retires it without deleting it. */
export const ITEM_STATUSES = ['DRAFT', 'PUBLISHED', 'HIDDEN', 'ARCHIVED'] as const;
export const TESTIMONIAL_STATUSES = ['PENDING', 'PUBLISHED', 'HIDDEN', 'ARCHIVED'] as const;

export class SetStatusDto {
  @IsIn(ITEM_STATUSES)
  status!: (typeof ITEM_STATUSES)[number];
}

export class SetTestimonialStatusDto {
  @IsIn(TESTIMONIAL_STATUSES)
  status!: (typeof TESTIMONIAL_STATUSES)[number];
}

export class ReorderDto {
  /** Every id in the collection, in the order it should read. */
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  orderedIds!: string[];
}

export class CreateServiceDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  title!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description!: ContentLongTextDto;

  @IsIn(['strength', 'movement', 'guidance'])
  icon!: ServiceIcon;

  @IsOptional()
  @Transform(nullToUndefined)
  @ValidateNested()
  @Type(() => ContentImageDto)
  image?: ContentImageDto;
}

export class UpdateServiceDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  title?: ContentTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description?: ContentLongTextDto;

  @IsOptional()
  @IsIn(['strength', 'movement', 'guidance'])
  icon?: ServiceIcon;

  @IsOptional()
  @Transform(nullToUndefined)
  @ValidateNested()
  @Type(() => ContentImageDto)
  image?: ContentImageDto;
}

/**
 * A public plan. The same row the website advertises and the one a purchase
 * snapshots, which is why this DTO is the only place a price may be set.
 *
 * `price` is in MAJOR units — 55, or 400000 — because that is what the form
 * shows. The service converts it to minor units once, using the currency's
 * exponent, so the amount the card prints and the amount the payment charges
 * are the same integer.
 *
 * A client can never send a currency the currency table does not hold: the
 * foreign key refuses it. It can never send an entitled-class count without
 * saying classes are included, which the service checks.
 */
export class CreatePlanDto {
  @IsIn(['daily', 'monthly'])
  type!: 'daily' | 'monthly';

  @ValidateNested()
  @Type(() => ContentTextDto)
  name!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description!: ContentLongTextDto;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000_000)
  price!: number;

  @Transform(trim)
  @IsString()
  @Length(3, 3)
  currency!: string;

  /** How long one paid period lasts. A day pass is 1. */
  @IsInt()
  @Min(1)
  @Max(3650)
  durationDays!: number;

  @ValidateNested()
  @Type(() => ContentTextDto)
  billingPeriod!: ContentTextDto;

  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ContentTextDto)
  features!: ContentTextDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ContentTextDto)
  limitations?: ContentTextDto[];

  @IsBoolean()
  featured!: boolean;

  /**
   * What the plan does about group classes.
   *
   * Optional, and defaulting to PAY_PER_CLASS rather than NONE. The two failure
   * modes are not symmetrical: defaulting to INCLUDED would give away classes
   * nobody granted, and defaulting to NONE would refuse a member a class she is
   * willing to pay for. PAY_PER_CLASS does neither — it promises nothing free
   * and blocks nobody.
   */
  @IsOptional()
  @IsIn(['INCLUDED', 'PAY_PER_CLASS', 'NONE'])
  entitlementMode?: 'INCLUDED' | 'PAY_PER_CLASS' | 'NONE';

  /** Only meaningful for INCLUDED. Null means unlimited within the period. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  includedPerCycle?: number | null;
}

/** A partial edit. Omitted fields are left exactly as they are. */
export class UpdatePlanDto {
  @IsOptional()
  @IsIn(['daily', 'monthly'])
  type?: 'daily' | 'monthly';

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  name?: ContentTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description?: ContentLongTextDto;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000_000)
  price?: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(3, 3)
  currency?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  durationDays?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  billingPeriod?: ContentTextDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ContentTextDto)
  features?: ContentTextDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ContentTextDto)
  limitations?: ContentTextDto[];

  @IsOptional()
  @IsBoolean()
  featured?: boolean;

  @IsOptional()
  @IsIn(['INCLUDED', 'PAY_PER_CLASS', 'NONE'])
  entitlementMode?: 'INCLUDED' | 'PAY_PER_CLASS' | 'NONE';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  includedPerCycle?: number | null;
}

/**
 * A personal-training bundle: the session packs the website advertises beside
 * the plans.
 *
 * Deliberately not a plan. There is no `durationDays` and no entitlement mode,
 * because a bundle is not a membership period and grants nothing on its own —
 * the two numbers that describe it are how many sessions it holds and how long
 * one session runs.
 */
export class CreatePackageDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  name!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description!: ContentLongTextDto;

  /** How many one-to-one sessions the bundle contains. */
  @IsInt()
  @Min(1)
  @Max(1000)
  sessions!: number;

  /** Minutes in one session. Every bundle the site sells is one hour. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(600)
  sessionMinutes?: number | null;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000_000)
  price!: number;

  @Transform(trim)
  @IsString()
  @Length(3, 3)
  currency!: string;

  @ValidateNested()
  @Type(() => ContentTextDto)
  billingPeriod!: ContentTextDto;

  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ContentTextDto)
  benefits!: ContentTextDto[];
}

/** A partial edit of a bundle. Omitted fields are left exactly as they are. */
export class UpdatePackageDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  name?: ContentTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentLongTextDto)
  description?: ContentLongTextDto;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  sessions?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(600)
  sessionMinutes?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000_000)
  price?: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(3, 3)
  currency?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  billingPeriod?: ContentTextDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ContentTextDto)
  benefits?: ContentTextDto[];
}

export class CreateFaqDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  question!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentLongTextDto)
  answer!: ContentLongTextDto;
}

export class UpdateFaqDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  question?: ContentTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentLongTextDto)
  answer?: ContentLongTextDto;
}

/** Required public fields; localization and moderation status are server-owned. */
export class SubmitTestimonialDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeReviewName(value) : value)
  @IsString()
  @Length(3, 100)
  name!: string;

  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeReviewPhone(value) : value)
  @IsString()
  @Matches(/^\+[1-9]\d{6,14}$/)
  reviewerPhone!: string;

  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @Transform(trim)
  @IsString()
  @Length(10, 2000)
  quote!: string;
}

/** A desk-entered review may omit its rating, role and verification phone. */
export class CreateTestimonialDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  name!: ContentTextDto;

  @ValidateNested()
  @Type(() => ContentLongTextDto)
  quote!: ContentLongTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  role?: ContentTextDto;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  reviewerPhone?: string;
}

/**
 * A correction to a review that is already stored.
 *
 * A partial edit: an omitted field is left exactly as it is. `role`, `rating`
 * and `reviewerPhone` accept null as well, because clearing one is a real edit
 * — an admin who removes a wrong star rating must be able to save without it,
 * and "absent" and "cleared" are not the same instruction. `status` is not here:
 * moderation has its own routes and its own line in the log.
 */
export class UpdateTestimonialDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  name?: ContentTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentLongTextDto)
  quote?: ContentLongTextDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  role?: ContentTextDto | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number | null;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  reviewerPhone?: string | null;
}

/* -------------------------------------------------------------------------- */
/* Opening hours                                                               */
/* -------------------------------------------------------------------------- */

export class OpeningPeriodDto {
  /** "09:00" — a wall-clock time, 24-hour. */
  @Transform(trim)
  @IsString()
  @Length(5, 5)
  opensAt!: string;

  @Transform(trim)
  @IsString()
  @Length(5, 5)
  closesAt!: string;
}

export class OpeningDayDto {
  @IsIn(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'])
  weekday!: 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';

  @IsBoolean()
  closed!: boolean;

  @IsArray()
  @ArrayMaxSize(6)
  @ValidateNested({ each: true })
  @Type(() => OpeningPeriodDto)
  periods!: OpeningPeriodDto[];
}

export class CreateScheduleDto {
  @ValidateNested()
  @Type(() => ContentTextDto)
  name!: ContentTextDto;
}

export class UpdateScheduleDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => ContentTextDto)
  name?: ContentTextDto;

  /** The whole week, replaced. A partial week would leave stale days behind. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @ValidateNested({ each: true })
  @Type(() => OpeningDayDto)
  days?: OpeningDayDto[];
}
