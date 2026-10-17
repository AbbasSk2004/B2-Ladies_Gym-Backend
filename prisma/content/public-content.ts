/**
 * The public website's content, in the shape the database stores it.
 *
 * ─── WHERE THIS COMES FROM ───────────────────────────────────────────────────
 *
 * Every value below was read out of the public site as it renders today, not
 * from a seed, a comment, a test fixture or an older backend record:
 *
 *   frontend/src/lib/pricing.ts             the fee schedule — plans, prices,
 *                                           durations, entitlements, PT bundles
 *   frontend/src/lib/content/mock-content.ts the page's sections, services,
 *                                           reviews, FAQs and site settings
 *
 * The fee schedule is the gym's official one: `pricing.ts` is described in its
 * own header as "the one place these numbers live", and the website, the admin
 * catalogue and the member portal all already read it. Its prices are therefore
 * authoritative and are reproduced here to the minor unit.
 *
 * Everything else in `mock-content.ts` is the copy the content owner supplied
 * for the preview site. It is imported verbatim — including the parts that read
 * as provisional ("Sample offerings shown for design") — because replacing it
 * with tidier prose would be inventing content, and dropping it would be a
 * reduced import. The `preview` / `previewLabel` ribbon keys that used to sit
 * here are gone: keeping the site out of search indexes until the owner
 * approves it was never this row's job — the frontend's own `SITE_PREVIEW`
 * flag decides that.
 *
 * Two things are deliberately NOT here:
 *
 *   • The interface labels (the ~40 UI strings like "Skip to content"). They are
 *     chrome, not content, and the backend does not ship UI strings.
 *   • The location's phone number and social accounts. The live site publishes
 *     none — `mock-content.ts` holds `location: {}` — and a made-up phone number
 *     would put a false one on a real gym's website, so those keys are absent.
 *     The address, map URL and coordinates ARE imported: they are read off the
 *     Google listing the live page already embeds, not supplied by the owner.
 *
 * ─── STABLE IDENTIFIERS ──────────────────────────────────────────────────────
 *
 * Rows are keyed on fixed ids in a reserved range, and sections on their enum
 * key, so a second run finds the same rows instead of creating duplicates. The
 * six plan ids are the ones `prisma/seed.ts` already used, so a development
 * database that has been seeded is recognised rather than duplicated.
 *
 * ─── PRICES ──────────────────────────────────────────────────────────────────
 *
 * Money is integer minor units plus an explicit currency code, matching the
 * backend's convention. USD has exponent 2 and LBP exponent 0, so the per-visit
 * pass is `400000n` LBP and the monthly plans are `2000n`/`2500n`/… USD cents.
 * `usdEquivalentDisplay` is the dollar figure the card prints beside the pound
 * price. It is display only and is never added to anything.
 *
 * The LBP plan is NOT converted to a dollar charge and the dollar plans are NOT
 * converted to pounds. What the card advertises is what the API charges.
 */

import type {
  ContentSectionKey,
  EntitlementMode,
  InputJsonValue,
  MembershipPeriod,
  ServiceIcon,
  Weekday,
} from '../../src/core/prisma/types';

/* -------------------------------------------------------------------------- */
/* Shared shapes                                                               */
/* -------------------------------------------------------------------------- */

/**
 * These are `type` aliases rather than `interface` declarations on purpose.
 * Only a type alias gets an implicit index signature, and that is what lets a
 * value of one be assigned to a Prisma `Json` column without a cast.
 */
export type LocalizedText = { en: string; ar: string };

/** A picture the site renders, addressed by path or URL. */
export type MediaRef = {
  src: string;
  alt: LocalizedText;
  width: number;
  height: number;
  objectPosition?: string;
  objectPositionRtl?: string;
  /** True while the picture is a design sample rather than the gym's own. */
  demo?: boolean;
};

export type ActionRef = {
  label: LocalizedText;
  href: string;
};

const t = (en: string, ar: string): LocalizedText => ({ en, ar });

/**
 * The rate the per-visit pass is quoted at. Reproduced from `pricing.ts` so the
 * display figure below can be checked against its source rather than trusted.
 */
export const LBP_PER_USD = 90_000;

/**
 * Minor units. USD carries cents, LBP carries whole pounds — the exponents the
 * `currencies` table already records.
 */
const usdMinor = (major: number): bigint => BigInt(Math.round(major * 100));
const lbpMinor = (major: number): bigint => BigInt(Math.round(major));

/** The display-only dollar figure beside an LBP price, rounded to the cent. */
const toUsdDisplay = (pounds: number): string =>
  (Math.round((pounds / LBP_PER_USD) * 100) / 100).toFixed(2);

/**
 * The action every public plan card carries. Plans are enquired about, not
 * bought, on the marketing site — the portal is where a membership is purchased.
 */
export const PLAN_ACTION: ActionRef = {
  label: t('Enquire about this plan', 'استفسري عن الاشتراك'),
  href: '#location',
};

/* -------------------------------------------------------------------------- */
/* Membership plans — the public catalogue AND the sellable catalogue          */
/* -------------------------------------------------------------------------- */

/**
 * One row serves both roles on purpose.
 *
 * A separate marketing plan and sellable plan would be two editable records of
 * the same price, and the failure mode is a card advertising $55 while the
 * checkout charges something else. `MembershipPlan` is the single row the
 * website renders and the one `MembershipsService` snapshots at purchase, so
 * they cannot disagree. The entitlement columns are the same ones the class
 * price resolver reads.
 */
export interface CanonicalPlan {
  id: string;
  position: number;
  period: MembershipPeriod;
  durationDays: number;
  priceMinor: bigint;
  currencyCode: string;
  usdEquivalentDisplay: string | null;
  entitlementMode: EntitlementMode;
  includedPerCycle: number | null;
  perClassPriceMinor: bigint | null;
  featured: boolean;
  name: LocalizedText;
  description: LocalizedText;
  billingPeriod: LocalizedText;
  benefits: LocalizedText[];
  limitations: LocalizedText[];
}

const PER_MONTH = t('per month', 'شهريًا');
const USD_CODE = 'USD';

export const CANONICAL_PLANS: readonly CanonicalPlan[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    position: 0,
    period: 'DAILY',
    durationDays: 1,
    priceMinor: lbpMinor(400_000),
    currencyCode: 'LBP',
    usdEquivalentDisplay: toUsdDisplay(400_000),
    // One class in the day. Past that, the day's extra classes are paid.
    entitlementMode: 'INCLUDED',
    includedPerCycle: 1,
    perClassPriceMinor: null,
    featured: false,
    name: t('Per Visit (Class or Weights)', 'زيارة واحدة (صفوف أو حديد)'),
    description: t(
      'One day at the gym — the weights floor or a single class.',
      'يوم واحد في النادي — صالة الأوزان أو حصة واحدة.',
    ),
    billingPeriod: t('per visit', 'للزيارة'),
    benefits: [
      t('One day of gym floor access', 'دخول الصالة ليوم واحد'),
      t('The weights floor, or one group class', 'صالة الأوزان أو حصة جماعية واحدة'),
    ],
    limitations: [t('Extra classes that day are paid', 'الحصص الإضافية في اليوم نفسه مدفوعة')],
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    position: 1,
    period: 'MONTHLY',
    durationDays: 15,
    priceMinor: usdMinor(20),
    currencyCode: USD_CODE,
    usdEquivalentDisplay: null,
    entitlementMode: 'PAY_PER_CLASS',
    includedPerCycle: null,
    // Null, so a class is charged at the session's own price. The retired $8
    // mock constant is deliberately not carried over.
    perClassPriceMinor: null,
    featured: false,
    name: t('Half Month', 'نصف شهر'),
    description: t('Fifteen days on the gym floor.', 'خمسة عشر يوماً في صالة التمارين.'),
    billingPeriod: t('per half month', 'لنصف شهر'),
    benefits: [
      t('Fifteen days of gym floor access', 'دخول الصالة لمدة 15 يوماً'),
      t('Weights area and cardio machines', 'منطقة الأوزان وأجهزة الكارديو'),
    ],
    limitations: [t('Classes are paid one at a time', 'الحصص تُدفع حصة بحصة')],
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    position: 2,
    period: 'MONTHLY',
    durationDays: 30,
    priceMinor: usdMinor(25),
    currencyCode: USD_CODE,
    usdEquivalentDisplay: null,
    entitlementMode: 'INCLUDED',
    // Unlimited within the period.
    includedPerCycle: null,
    perClassPriceMinor: null,
    featured: false,
    name: t('Classes or Weights (3 days/week)', 'صفوف أو حديد (٣ أيام في الأسبوع)'),
    description: t(
      'Three days a week, in classes or on the weights floor.',
      'ثلاثة أيام في الأسبوع، بين الصفوف أو صالة الأوزان.',
    ),
    billingPeriod: PER_MONTH,
    benefits: [
      t('Three visits a week, for a month', 'ثلاث زيارات أسبوعياً لمدة شهر'),
      t('Group classes, or the weights floor', 'الحصص الجماعية أو صالة الأوزان'),
    ],
    limitations: [t('Three days a week, not every day', 'ثلاثة أيام في الأسبوع، وليس كل يوم')],
  },
  {
    id: '00000000-0000-4000-8000-000000000004',
    position: 3,
    period: 'MONTHLY',
    durationDays: 30,
    priceMinor: usdMinor(30),
    currencyCode: USD_CODE,
    usdEquivalentDisplay: null,
    entitlementMode: 'INCLUDED',
    includedPerCycle: null,
    perClassPriceMinor: null,
    featured: false,
    name: t('All Classes (5 days/week)', 'جميع الصفوف (٥ أيام في الأسبوع)'),
    description: t(
      'Every group class, five days a week.',
      'كل الحصص الجماعية، خمسة أيام في الأسبوع.',
    ),
    billingPeriod: PER_MONTH,
    benefits: [
      t('Every group class, five days a week', 'كل الحصص الجماعية، خمسة أيام في الأسبوع'),
      t('Book your place before anyone else', 'احجزي مقعدكِ قبل غيركِ'),
    ],
    limitations: [t('Five days a week, not every day', 'خمسة أيام في الأسبوع، وليس كل يوم')],
  },
  {
    id: '00000000-0000-4000-8000-000000000005',
    position: 4,
    period: 'MONTHLY',
    durationDays: 30,
    priceMinor: usdMinor(35),
    currencyCode: USD_CODE,
    usdEquivalentDisplay: null,
    entitlementMode: 'PAY_PER_CLASS',
    includedPerCycle: null,
    perClassPriceMinor: null,
    featured: false,
    name: t('Weight Training (Full Month)', 'حديد (شهر كامل)'),
    description: t(
      'The whole weights floor, every day of the month.',
      'صالة الأوزان كاملة، كل يوم في الشهر.',
    ),
    billingPeriod: PER_MONTH,
    benefits: [
      t('Unlimited gym floor access for 30 days', 'دخول غير محدود إلى الصالة لمدة 30 يوماً'),
      t('Weights area and cardio machines', 'منطقة الأوزان وأجهزة الكارديو'),
      t('Build your own weekly program', 'إنشاء برنامجكِ الأسبوعي الخاص'),
    ],
    limitations: [t('Classes are paid one at a time', 'الحصص تُدفع حصة بحصة')],
  },
  {
    id: '00000000-0000-4000-8000-000000000006',
    position: 5,
    period: 'MONTHLY',
    durationDays: 30,
    priceMinor: usdMinor(55),
    currencyCode: USD_CODE,
    usdEquivalentDisplay: null,
    entitlementMode: 'INCLUDED',
    includedPerCycle: null,
    perClassPriceMinor: null,
    // The gym's headline offer. Exactly one plan carries it.
    featured: true,
    name: t('Weights + All Classes (Special Offer)', 'حديد + جميع الصفوف (عرض خاص)'),
    description: t(
      'The gym floor and every class, for a full month.',
      'صالة التمارين وكل الحصص، لشهر كامل.',
    ),
    billingPeriod: PER_MONTH,
    benefits: [
      t('Unlimited gym floor access for 30 days', 'دخول غير محدود إلى الصالة لمدة 30 يوماً'),
      t('All group classes included', 'كل الحصص الجماعية مشمولة'),
      t('Build your own weekly program', 'إنشاء برنامجكِ الأسبوعي الخاص'),
      t('Track your weight and progress', 'متابعة وزنكِ وتقدّمكِ'),
    ],
    limitations: [],
  },
];

/* -------------------------------------------------------------------------- */
/* Personal-training bundles — advertised, never sold online                   */
/* -------------------------------------------------------------------------- */

export interface CanonicalPackage {
  id: string;
  position: number;
  sessions: number;
  /** Minutes in one session. Every bundle here is a one-hour session. */
  sessionMinutes: number;
  priceMinor: bigint;
  currencyCode: string;
  name: LocalizedText;
  description: LocalizedText;
  billingPeriod: LocalizedText;
  benefits: LocalizedText[];
}

/**
 * The gym's own bundles: ten sessions work out at $13 each, fifteen at $10.67.
 *
 * These are imported for the same reason as the plans — the website prints real
 * prices — but they are a different table from `membership_plans` because they
 * are a different product. There is no checkout for them and none is invented:
 * the card's action is the enquiry anchor, exactly as the site behaves today.
 */
export const CANONICAL_PACKAGES: readonly CanonicalPackage[] = [
  {
    id: '00000000-0000-4000-8000-000000000401',
    position: 0,
    sessions: 1,
    sessionMinutes: 60,
    priceMinor: usdMinor(15),
    currencyCode: USD_CODE,
    name: t('1 Session', 'جلسة واحدة'),
    description: t('One hour of one-to-one coaching.', 'ساعة واحدة من التدريب الفردي.'),
    billingPeriod: t('one session', 'جلسة واحدة'),
    benefits: [
      t('One hour with a coach', 'ساعة واحدة مع مدربة'),
      t('A program built around your goal', 'برنامج مبني على هدفكِ'),
    ],
  },
  {
    id: '00000000-0000-4000-8000-000000000402',
    position: 1,
    sessions: 10,
    sessionMinutes: 60,
    priceMinor: usdMinor(130),
    currencyCode: USD_CODE,
    name: t('10 Sessions', '١٠ جلسات'),
    description: t('Ten sessions, taken at your own pace.', 'عشر جلسات، في الإيقاع الذي يناسبكِ.'),
    billingPeriod: t('ten sessions', 'عشر جلسات'),
    benefits: [
      t('Ten one-to-one sessions', 'عشر جلسات تدريب فردي'),
      t('$13 a session', '13$ للجلسة'),
      t('A program built around your goal', 'برنامج مبني على هدفكِ'),
    ],
  },
  {
    id: '00000000-0000-4000-8000-000000000403',
    position: 2,
    sessions: 15,
    sessionMinutes: 60,
    priceMinor: usdMinor(160),
    currencyCode: USD_CODE,
    name: t('15 Sessions', '١٥ جلسة'),
    description: t(
      'Fifteen sessions, the best value per session.',
      'خمس عشرة جلسة، وأفضل سعر للجلسة.',
    ),
    billingPeriod: t('fifteen sessions', 'خمس عشرة جلسة'),
    benefits: [
      t('Fifteen one-to-one sessions', 'خمس عشرة جلسة تدريب فردي'),
      t('$10.67 a session', '10.67$ للجلسة'),
      t('A program built around your goal', 'برنامج مبني على هدفكِ'),
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* Services, FAQs and reviews                                                  */
/* -------------------------------------------------------------------------- */

export interface CanonicalService {
  id: string;
  position: number;
  icon: ServiceIcon;
  title: LocalizedText;
  description: LocalizedText;
  image: MediaRef | null;
}

export const CANONICAL_SERVICES: readonly CanonicalService[] = [
  {
    id: '00000000-0000-4000-8000-000000000101',
    position: 0,
    icon: 'strength',
    title: t('Strength & weights', 'القوة والأوزان'),
    description: t(
      'Explore movement built around strength, one repetition at a time.',
      'اكتشفي حركة تتمحور حول القوة، تكراراً بعد تكرار.',
    ),
    image: {
      src: '/images/strength-demo.jpg',
      alt: t('Illustrative strength training equipment', 'معدات توضيحية لتمارين القوة'),
      width: 900,
      height: 1100,
      objectPosition: 'center',
      demo: true,
    },
  },
  {
    id: '00000000-0000-4000-8000-000000000102',
    position: 1,
    icon: 'movement',
    title: t('Group movement', 'حركة جماعية'),
    description: t(
      'A shared rhythm. A fresh way to bring movement into your day.',
      'إيقاع مشترك. وطريقة جديدة لإضافة الحركة إلى يومكِ.',
    ),
    image: {
      src: '/images/movement-demo.jpg',
      alt: t(
        'Illustrative group of women exercising together with light weights',
        'صورة توضيحية لمجموعة من السيدات يتمرنّ بأوزان خفيفة',
      ),
      width: 900,
      height: 600,
      objectPosition: 'center',
      demo: true,
    },
  },
  {
    id: '00000000-0000-4000-8000-000000000103',
    position: 2,
    icon: 'guidance',
    title: t('Personal training', 'تدريب شخصي'),
    description: t(
      'Space for a more personal approach to your fitness journey.',
      'مساحة لنهج أكثر خصوصية في رحلتكِ مع اللياقة.',
    ),
    image: {
      src: '/images/personal-demo.jpg',
      alt: t(
        'Illustrative woman training in a fitness studio',
        'صورة توضيحية لسيدة تتمرن في استوديو للياقة',
      ),
      width: 900,
      height: 1100,
      objectPosition: 'center',
      demo: true,
    },
  },
];

export interface CanonicalFaq {
  id: string;
  position: number;
  question: LocalizedText;
  answer: LocalizedText;
}

export const CANONICAL_FAQS: readonly CanonicalFaq[] = [
  {
    id: '00000000-0000-4000-8000-000000000201',
    position: 0,
    question: t('Is this a women-only gym?', 'هل النادي مخصص للسيدات فقط؟'),
    answer: t(
      'Yes. This website is being created for a women-only gym. More information about the space will be published with the gym’s confirmed details.',
      'نعم. يُعدّ هذا الموقع لنادٍ مخصص للسيدات فقط. سننشر المزيد عن المكان عند تأكيد تفاصيل النادي.',
    ),
  },
  {
    id: '00000000-0000-4000-8000-000000000202',
    position: 1,
    question: t(
      'What membership options will be available?',
      'ما خيارات الاشتراك التي ستكون متاحة؟',
    ),
    answer: t(
      'We offer a per-visit pass, a half-month plan, and monthly plans for weight training, classes, or both — plus personal training packages sold by the session. Current prices are listed in the membership section above.',
      'نوفّر بطاقة زيارة واحدة، واشتراك نصف شهر، واشتراكات شهرية لتمارين الأوزان أو الحصص أو كليهما، إضافة إلى باقات التدريب الشخصي التي تُشترى بالجلسة. الأسعار الحالية مدرجة في قسم الاشتراكات أعلاه.',
    ),
  },
  {
    id: '00000000-0000-4000-8000-000000000203',
    position: 2,
    question: t(
      'Where can I find the gym and opening hours?',
      'أين أجد موقع النادي وأوقات العمل؟',
    ),
    answer: t(
      'The full address, map directions, and opening hours will be added to the location section as soon as they are confirmed. No location or schedule has been announced on this preview.',
      'سيُضاف العنوان الكامل واتجاهات الوصول وأوقات العمل إلى قسم الموقع فور تأكيدها. لم يُعلن عن موقع أو جدول عمل في هذه المعاينة.',
    ),
  },
  {
    id: '00000000-0000-4000-8000-000000000204',
    position: 3,
    question: t('How can I join?', 'كيف يمكنني الانضمام؟'),
    answer: t(
      'Joining instructions and the gym’s official contact channels will be shared here when ready. This preview does not accept registrations, bookings, or payments.',
      'سنشارك خطوات الانضمام وقنوات التواصل الرسمية عندما تصبح جاهزة. لا تستقبل هذه المعاينة تسجيلات أو حجوزات أو دفعات.',
    ),
  },
];

export interface CanonicalTestimonial {
  id: string;
  position: number;
  name: LocalizedText;
  quote: LocalizedText;
  rating: number;
}

/**
 * Reviews are published in the language they were written in, so both locale
 * slots hold the same original text. A review is never translated — that is the
 * frontend's `verbatim()` helper, kept as-is here.
 *
 * These arrived from the content owner (`mock-content.ts`), which is also where
 * the ratings come from: they are the scores she supplied, not ones this file
 * worked out. `source` is ADMIN because no public submission form exists yet.
 */
const verbatim = (text: string): LocalizedText => ({ en: text, ar: text });

export const CANONICAL_TESTIMONIALS: readonly CanonicalTestimonial[] = [
  {
    id: '00000000-0000-4000-8000-000000000301',
    position: 0,
    name: verbatim('Hanin Abdallah'),
    rating: 5,
    quote: verbatim(
      'A gym made for strong women—where every girl finds her power. Best gym ever😍❤️❤️',
    ),
  },
  {
    id: '00000000-0000-4000-8000-000000000302',
    position: 1,
    name: verbatim('Sallyyy Ghaziii'),
    rating: 5,
    quote: verbatim(
      'Best gym everrr😍😍 has such a positive vibe and it really feels like a second home where I can focus on my goals and enjoy the process 💪🏼',
    ),
  },
  {
    id: '00000000-0000-4000-8000-000000000303',
    position: 2,
    name: verbatim('Yasmine'),
    rating: 5,
    quote: verbatim(
      'Great atmosphere, well organized, and always clean. Highly recommended!',
    ),
  },
  {
    id: '00000000-0000-4000-8000-000000000304',
    position: 3,
    name: verbatim('Malak Hammoud'),
    rating: 5,
    quote: verbatim('The best gym in the world 60 starrrssss'),
  },
  {
    id: '00000000-0000-4000-8000-000000000305',
    position: 4,
    name: verbatim('Rayan Zaraket'),
    rating: 5,
    quote: verbatim('The best!!!'),
  },
];

/* -------------------------------------------------------------------------- */
/* Opening schedule                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Seven days, none closed, no times.
 *
 * That is what the live site renders: `mock-content.ts` builds the week with
 * `{ closed: false }` and no open/close pair, so every row prints the site's
 * "to be confirmed" label. Inventing plausible hours would put a schedule on a
 * real gym's website that nobody supplied — the desk can fill them in from the
 * opening-hours screen, and until then the page says so.
 */
export const CANONICAL_WEEK: readonly Weekday[] = [
  'MON',
  'TUE',
  'WED',
  'THU',
  'FRI',
  'SAT',
  'SUN',
];

export const CANONICAL_SCHEDULE_NAME: LocalizedText = t('Regular', 'الأوقات الاعتيادية');

/* -------------------------------------------------------------------------- */
/* Singleton sections                                                          */
/* -------------------------------------------------------------------------- */

export interface CanonicalSection {
  key: ContentSectionKey;
  payload: Record<string, InputJsonValue>;
}

const HERO_IMAGE: MediaRef = {
  src: '/images/hero-demo.jpg',
  alt: t(
    'Illustrative photo of women stretching in a bright fitness studio',
    'صورة توضيحية لسيدات يمارسن تمارين الإطالة في استوديو مضيء',
  ),
  width: 1920,
  height: 1280,
  objectPosition: '52% center',
  demo: true,
};

const ABOUT_IMAGE: MediaRef = {
  src: '/images/about-demo.jpg',
  alt: t(
    'Illustrative photo of two women enjoying a workout together',
    'صورة توضيحية لسيدتين تستمتعان بالتمرين معاً',
  ),
  width: 1100,
  height: 759,
  objectPosition: 'center',
  demo: true,
};

/**
 * A section payload is exactly what the matching public type expects, so the
 * reader can hand it straight back. Two headings carry one extra key each —
 * `services.note` and the personal-training group's own title and description —
 * because the public section renders them and the CMS has no field for them yet.
 * The heading save merges rather than replaces, so editing a heading from the
 * admin screen keeps them (see `ContentService.saveHeading`).
 */
export const CANONICAL_SECTIONS: readonly CanonicalSection[] = [
  {
    key: 'SETTINGS',
    payload: {
      name: t('B2 Ladies Gym', 'نادي B2 للسيدات'),
      descriptor: t('A SPACE FOR YOU', 'مساحة لكِ'),
      navigation: [
        { label: t('About', 'عن النادي'), href: '#about' },
        { label: t('Services', 'الخدمات'), href: '#services' },
        { label: t('Memberships', 'الاشتراكات'), href: '#memberships' },
        { label: t('Location', 'الموقع'), href: '#location' },
        { label: t('Stories', 'قصص العضوات'), href: '#testimonials' },
        { label: t('FAQ', 'الأسئلة'), href: '#faq' },
      ],
      navigationAction: {
        label: t('Find your membership', 'اختاري اشتراكك'),
        href: '#memberships',
      },
      // Official production copy. The previous pair described the site as a
      // preview of a design — which is what search engines were showing for
      // the gym's own name. This names the gym, its city and what it offers.
      seoTitle:
        'B2 Ladies Gym — Women-Only Gym & Personal Training in Hadath, Lebanon',
      seoDescription:
        'B2 Ladies Gym in Hadath, Lebanon is a dedicated women-only fitness space offering strength and weights training, group movement classes, and one-to-one personal coaching.',
      seoImage: '/images/hero-demo.jpg',
    },
  },
  {
    key: 'HERO',
    payload: {
      eyebrow: t('MOVEMENT. CONFIDENCE. YOU.', 'حركة. ثقة. أنتِ.'),
      title: t('Make space', 'امنحي نفسك'),
      titleAccent: t('for yourself.', 'مساحة.'),
      description: t(
        'A new chapter in feeling strong. Discover a women-only fitness space, designed around you.',
        'فصل جديد من القوة والثقة. اكتشفي مساحة للياقة البدنية مخصصة للسيدات، تتمحور حولكِ.',
      ),
      action: {
        label: t('Explore memberships', 'اكتشفي الاشتراكات'),
        href: '#memberships',
      },
      footnote: t('YOUR PACE. YOUR POSSIBILITY.', 'إيقاعكِ. إمكانياتكِ.'),
      imageCaption: t('A little movement. A little more you.', 'قليل من الحركة. مساحة أكبر لكِ.'),
      image: HERO_IMAGE,
    },
  },
  {
    key: 'ABOUT',
    payload: {
      eyebrow: t('01 / OUR SPACE', '٠١ / مساحتنا'),
      title: t(
        'More than movement.\nA moment for you.',
        'أكثر من حركة.\nلحظة تخصّكِ.',
      ),
      description: t(
        'Some spaces invite you to slow down. Others inspire you to go a little further. This is where your next chapter can begin.',
        'هناك مساحات تدعوكِ للتأني، وأخرى تلهمكِ للتقدّم خطوة إضافية. هنا يمكن أن يبدأ فصلكِ الجديد.',
      ),
      supportingText: t(
        'We’re creating a place for women to connect with movement, with their strength, and with themselves. Our story and the details of our space will be shared here soon.',
        'نُعدّ مساحة تتواصل فيها السيدات مع الحركة، ومع قوتهنّ، ومع أنفسهنّ. سنشارك قصة النادي وتفاصيله هنا قريباً.',
      ),
      imageCaption: t(
        'A glimpse of the feeling. Our own photography is coming.',
        'لمحة عن الأجواء. صور نادينا ستأتي لاحقاً.',
      ),
      image: ABOUT_IMAGE,
      signature: t('ROOM TO GROW. SPACE TO BELONG.', 'مساحة للنمو. مكان للانتماء.'),
    },
  },
  {
    // Read off the public site rather than supplied by the owner: the `cid` is
    // the Google place the live page already embeds, and the coordinates are the
    // plus code that same listing prints — `RGH8+9CV`, which decodes to the
    // point below. Nothing here is invented, so the CMS now shows the location a
    // visitor already sees instead of an empty form.
    //
    // The plus code is NOT part of the address. It is how the coordinates were
    // derived, and it stays out of the copy: Google prints it on the map for
    // anyone who needs to navigate to the door.
    //
    // The phone and the social accounts stay absent: the live site publishes
    // none, and a made-up number is worse than a blank field.
    key: 'LOCATION',
    payload: {
      address: t('B2 Ladies Gym, Hadath, Lebanon', 'B2 Ladies Gym، حدث، لبنان'),
      googleMapsUrl: 'https://maps.google.com/?cid=403276593820360037',
      latitude: 33.82848,
      longitude: 35.51606,
    },
  },
  {
    key: 'FOOTER',
    payload: {
      description: t(
        'A women-only space for movement, strength, and a little time for you.',
        'مساحة للسيدات للحركة والقوة، ولبعض الوقت لكِ.',
      ),
      copyright: t('All rights reserved.', 'جميع الحقوق محفوظة.'),
      note: t('A design in progress. A space with possibility.', 'تصميم قيد الإعداد. مساحة تحمل الإمكانات.'),
    },
  },
  {
    key: 'SERVICES_HEADING',
    payload: {
      eyebrow: t('02 / WAYS TO MOVE', '٠٢ / طرق الحركة'),
      title: t('Find what moves you.', 'اكتشفي ما يحرّككِ.'),
      description: t(
        'Different ways to move. One space to make them your own.',
        'طرق متنوعة للحركة. ومساحة تجعلينها لكِ.',
      ),
      note: t(
        'Sample offerings shown for design. The confirmed service list will follow.',
        'خدمات توضيحية لمعاينة التصميم. ستُضاف قائمة الخدمات المعتمدة لاحقاً.',
      ),
    },
  },
  {
    key: 'PLANS_HEADING',
    payload: {
      eyebrow: t('03 / YOUR MEMBERSHIP', '٠٣ / اشتراككِ'),
      title: t('Your goals. Your rhythm.', 'أهدافكِ. إيقاعكِ.'),
      description: t(
        'Start with a day, or make movement part of your month.',
        'ابدئي بيوم، أو اجعلي الحركة جزءاً من شهركِ.',
      ),
      packagesTitle: t('Personal training packages', 'باقات التدريب الشخصي'),
      packagesDescription: t(
        'One-to-one sessions with a coach, bought one at a time or as a bundle.',
        'جلسات فردية مع مدربة، تُشترى جلسة بجلسة أو ضمن باقة.',
      ),
    },
  },
  {
    key: 'VISIT_HEADING',
    payload: {
      eyebrow: t('04 / COME FIND US', '٠٤ / تفضّلي بزيارتنا'),
      title: t('We’ll save you a space.', 'مساحتكِ بانتظاركِ.'),
      description: t(
        'Everything you need to plan your first visit, all in one place.',
        'كل ما تحتاجينه للتخطيط لزيارتكِ الأولى، في مكان واحد.',
      ),
    },
  },
  {
    key: 'TESTIMONIALS_HEADING',
    payload: {
      eyebrow: t('05 / SHARED STORIES', '٠٥ / قصص مشتركة'),
      title: t('Stronger, in our own words.', 'القوة، بكلماتنا.'),
      description: t(
        'Every journey is personal. Every story deserves its own space.',
        'لكل رحلة خصوصيتها. ولكل قصة مساحتها.',
      ),
    },
  },
  {
    key: 'CTA',
    payload: {
      eyebrow: t('THIS IS YOUR MOMENT', 'هذه لحظتكِ'),
      quote: t(
        'Your strength.\nYour confidence.\nYour space.',
        'قوتكِ.\nثقتكِ.\nمساحتكِ.',
      ),
      description: t(
        'A little time for yourself can be the start of something beautiful.',
        'قليل من الوقت لنفسكِ قد يكون بداية لشيء جميل.',
      ),
      action: {
        label: t('Find your membership', 'اختاري اشتراككِ'),
        href: '#memberships',
      },
    },
  },
  {
    key: 'FAQ_HEADING',
    payload: {
      eyebrow: t('06 / A LITTLE CLARITY', '٠٦ / تفاصيل أوضح'),
      title: t('Before you begin.', 'قبل أن تبدئي.'),
      description: t('A few things you might be wondering.', 'إجابات عن بعض ما قد يدور في بالكِ.'),
    },
  },
];

/* -------------------------------------------------------------------------- */
/* Currencies                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The two currencies the fee schedule uses, with their exponents.
 *
 * `unitsPerUsd` on LBP is the rate the gym quotes the per-visit pass at, so the
 * display figure on the card can be recomputed from the database rather than
 * being an unexplained literal.
 */
export const CANONICAL_CURRENCIES: readonly {
  code: string;
  exponent: number;
  unitsPerUsd: string | null;
}[] = [
  { code: 'USD', exponent: 2, unitsPerUsd: '1' },
  { code: 'LBP', exponent: 0, unitsPerUsd: String(LBP_PER_USD) },
];
