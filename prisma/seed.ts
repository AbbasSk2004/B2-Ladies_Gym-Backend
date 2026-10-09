/**
 * Seed.
 *
 * Reference data and initial content only. Nothing here is a credential that
 * may be committed: the admin password comes from the environment, and in
 * development an unset password produces a random one that is printed once
 * rather than a well-known default.
 *
 * Idempotent — every write is an upsert keyed on a stable identifier, so
 * running it twice changes nothing.
 *
 * The official fee schedule below is the gym's approved pricing. The mock
 * frontend's hardcoded `PER_CLASS_PRICE = 8` is deliberately NOT carried over:
 * the audit identified it as an inconsistent legacy value, and the brief fixes
 * the per-visit price at 400,000 LBP.
 */

import { existsSync } from 'node:fs';
import { Prisma, PrismaClient, type ContentSectionKey } from '@prisma/client';
import { generateStrongPassword, hashPassword } from '../src/core/auth/password';

// Node 20.12+/24 can load .env without a dependency.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

const prisma = new PrismaClient();

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

const t = (en: string, ar: string): { en: string; ar: string } => ({ en, ar });

/** Minor units. USD has exponent 2, LBP has exponent 0. */
const USD = (major: number): bigint => BigInt(Math.round(major * 100));
const LBP = (major: number): bigint => BigInt(Math.round(major));

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set before seeding. See .env.example.`);
  return value;
}

/**
 * Values that must never reach a production administrator account.
 *
 * The seed refuses to create or update an admin credential with any of these,
 * so a deployment cannot silently stand up a predictable account. Belt and
 * braces with the length rule below.
 */
const FORBIDDEN_ADMIN_PASSWORDS = new Set([
  'password', 'password1', 'password123', 'passw0rd', 'admin', 'admin123',
  'administrator', 'admin@123', 'changeme', 'change-me', 'changeit', 'secret',
  'letmein', 'welcome', 'welcome1', 'qwerty', 'qwerty123', '12345678',
  '123456789', '1234567890', 'iloveyou', 'root', 'toor', 'default', 'test',
  'test1234', 'dev', 'development', 'ladiesgym', 'ladies-gym', 'ladies gym',
  'gym', 'gym123', 'owner', 'coach', 'receptionist', 'studio', 'nadi',
]);

export function assertAdminPassword(password: string, env: string): void {
  const normalized = password.trim().toLowerCase();

  if (env === 'production') {
    if (FORBIDDEN_ADMIN_PASSWORDS.has(normalized)) {
      throw new Error(
        'ADMIN_PASSWORD is a well-known default. Choose a unique secret; a predictable ' +
          'administrator account on a system holding payments and member data is not acceptable.',
      );
    }
    if (password.length < 16) {
      throw new Error(
        `ADMIN_PASSWORD must be at least 16 characters in production (got ${password.length}).`,
      );
    }
    // A password that is only one character class is trivially extended by a
    // rule-based cracker; require at least two.
    const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) =>
      re.test(password),
    ).length;
    if (classes < 2) {
      throw new Error(
        'ADMIN_PASSWORD must mix at least two character classes (lower, upper, digit, symbol).',
      );
    }
    return;
  }

  // Not production: still refuse the obvious ones and a floor length, so a
  // development habit does not become a production one.
  if (FORBIDDEN_ADMIN_PASSWORDS.has(normalized)) {
    throw new Error(`ADMIN_PASSWORD "${password}" is a well-known default. Choose another.`);
  }
  if (password.length < 12) {
    throw new Error(`ADMIN_PASSWORD must be at least 12 characters (got ${password.length}).`);
  }
}

/* -------------------------------------------------------------------------- */
/* Reference data                                                              */
/* -------------------------------------------------------------------------- */

async function seedCurrencies(): Promise<void> {
  // unitsPerUsd is DISPLAY ONLY and is never applied to a payment amount.
  await prisma.currency.upsert({
    where: { code: 'USD' },
    update: { exponent: 2, unitsPerUsd: '1' },
    create: { code: 'USD', exponent: 2, unitsPerUsd: '1' },
  });

  await prisma.currency.upsert({
    where: { code: 'LBP' },
    update: { exponent: 0, unitsPerUsd: '90000' },
    create: { code: 'LBP', exponent: 0, unitsPerUsd: '90000' },
  });
}

/* -------------------------------------------------------------------------- */
/* The administrative account                                                  */
/* -------------------------------------------------------------------------- */

async function seedAdmin(): Promise<void> {
  const email = requireEnv('ADMIN_EMAIL').toLowerCase();
  const phone = requireEnv('ADMIN_PHONE');

  const alreadySeeded = await prisma.user.findUnique({
    where: { emailNormalized: email },
    select: { credential: { select: { userId: true } } },
  });

  // A re-seed must never reset a live password. If the account already has a
  // credential, generate nothing — printing a fresh password here would show
  // one that is not the one on the row.
  if (alreadySeeded?.credential) {
    console.log(`  admin: ${email} (already exists — password unchanged)`);
    return;
  }

  let password = process.env.ADMIN_PASSWORD?.trim() ?? '';
  let generated = false;
  if (password === '') {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'ADMIN_PASSWORD must be supplied when seeding production. Refusing to generate one, ' +
          'because a generated password would be printed to a log nobody reads.',
      );
    }
    password = generateStrongPassword();
    generated = true;
  } else {
    assertAdminPassword(password, process.env.NODE_ENV ?? 'development');
  }

  const { hash, params } = await hashPassword(password, {
    memoryKib: Number(process.env.ARGON2_MEMORY_KIB ?? 19_456),
    timeCost: Number(process.env.ARGON2_TIME_COST ?? 2),
    parallelism: Number(process.env.ARGON2_PARALLELISM ?? 1),
  });

  const phoneNormalized = phone.replace(/[\s()\-.]/g, '');

  const user = await prisma.user.upsert({
    where: { emailNormalized: email },
    update: {
      role: 'ADMIN',
      firstName: process.env.ADMIN_FIRST_NAME?.trim() || 'Studio',
      fatherName: process.env.ADMIN_FATHER_NAME?.trim() || '',
      familyName: process.env.ADMIN_FAMILY_NAME?.trim() || 'Owner',
      phone,
      phoneNormalized,
      status: 'ACTIVE',
    },
    create: {
      role: 'ADMIN',
      firstName: process.env.ADMIN_FIRST_NAME?.trim() || 'Studio',
      fatherName: process.env.ADMIN_FATHER_NAME?.trim() || '',
      familyName: process.env.ADMIN_FAMILY_NAME?.trim() || 'Owner',
      email,
      emailNormalized: email,
      phone,
      phoneNormalized,
      status: 'ACTIVE',
    },
  });

  await prisma.credential.upsert({
    where: { userId: user.id },
    // Never overwrite an existing password on re-seed — that would silently
    // reset a live admin's credential.
    update: {},
    create: {
      userId: user.id,
      passwordHash: hash,
      algo: 'argon2id',
      params: params as unknown as Prisma.InputJsonValue,
    },
  });

  console.log(`  admin: ${email}`);

  const totpSecret = process.env.ADMIN_TOTP_SECRET?.trim();
  if (totpSecret) {
    console.log('  admin TOTP: configured (second factor required at sign-in)');
  }

  if (generated) {
    console.log('');
    console.log('  ┌──────────────────────────────────────────────────────────────┐');
    console.log('  │  ADMIN_PASSWORD was not set, so one was generated.           │');
    console.log('  │  It is shown once, here, and is not stored anywhere else.    │');
    console.log('  └──────────────────────────────────────────────────────────────┘');
    console.log(`     ${password}`);
    console.log('');
  }
}

/* -------------------------------------------------------------------------- */
/* The official fee schedule                                                   */
/* -------------------------------------------------------------------------- */

interface SeedPlan {
  id: string;
  position: number;
  period: 'DAILY' | 'MONTHLY';
  durationDays: number;
  priceMinor: bigint;
  currencyCode: string;
  usdEquivalentDisplay: string | null;
  entitlementMode: 'INCLUDED' | 'PAY_PER_CLASS' | 'NONE';
  includedPerCycle: number | null;
  perClassPriceMinor: bigint | null;
  featured: boolean;
  name: { en: string; ar: string };
  description: { en: string; ar: string };
  benefits: { en: string; ar: string }[];
  limitations: { en: string; ar: string }[];
}

const PLANS: SeedPlan[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    position: 0,
    period: 'DAILY',
    durationDays: 1,
    priceMinor: LBP(400_000),
    currencyCode: 'LBP',
    // Display label only. Never a transaction amount, never summed.
    usdEquivalentDisplay: '4.44',
    entitlementMode: 'INCLUDED',
    includedPerCycle: 1,
    perClassPriceMinor: null,
    featured: false,
    name: t('Per Visit (Class or Weights)', 'زيارة واحدة (صفوف أو حديد)'),
    description: t(
      'One day at the gym — the weights floor or a single class.',
      'يوم واحد في النادي — صالة الأوزان أو حصة واحدة.',
    ),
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
    priceMinor: USD(20),
    currencyCode: 'USD',
    usdEquivalentDisplay: null,
    entitlementMode: 'PAY_PER_CLASS',
    includedPerCycle: null,
    // Null, so the session's own price applies. See the price precedence note
    // in the README: the retired $8 mock value is not carried over.
    perClassPriceMinor: null,
    featured: false,
    name: t('Half Month', 'نصف شهر'),
    description: t('Fifteen days on the gym floor.', 'خمسة عشر يوماً في صالة التمارين.'),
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
    priceMinor: USD(25),
    currencyCode: 'USD',
    usdEquivalentDisplay: null,
    entitlementMode: 'INCLUDED',
    includedPerCycle: null,
    perClassPriceMinor: null,
    featured: false,
    name: t('Classes or Weights (3 days/week)', 'صفوف أو حديد (٣ أيام في الأسبوع)'),
    description: t(
      'Three days a week, in classes or on the weights floor.',
      'ثلاثة أيام في الأسبوع، بين الصفوف أو صالة الأوزان.',
    ),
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
    priceMinor: USD(30),
    currencyCode: 'USD',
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
    priceMinor: USD(35),
    currencyCode: 'USD',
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
    priceMinor: USD(55),
    currencyCode: 'USD',
    usdEquivalentDisplay: null,
    entitlementMode: 'INCLUDED',
    includedPerCycle: null,
    perClassPriceMinor: null,
    featured: true,
    name: t('Weights + All Classes (Special Offer)', 'حديد + جميع الصفوف (عرض خاص)'),
    description: t(
      'The gym floor and every class, for a full month.',
      'صالة التمارين وكل الحصص، لشهر كامل.',
    ),
    benefits: [
      t('Unlimited gym floor access for 30 days', 'دخول غير محدود إلى الصالة لمدة 30 يوماً'),
      t('All group classes included', 'كل الحصص الجماعية مشمولة'),
      t('Build your own weekly program', 'إنشاء برنامجكِ الأسبوعي الخاص'),
      t('Track your weight and progress', 'متابعة وزنكِ وتقدّمكِ'),
    ],
    limitations: [],
  },
];

async function seedPlans(): Promise<void> {
  for (const plan of PLANS) {
    const data = {
      name: plan.name,
      description: plan.description,
      period: plan.period,
      durationDays: plan.durationDays,
      priceMinor: plan.priceMinor,
      currencyCode: plan.currencyCode,
      usdEquivalentDisplay: plan.usdEquivalentDisplay,
      entitlementMode: plan.entitlementMode,
      includedPerCycle: plan.includedPerCycle,
      perClassPriceMinor: plan.perClassPriceMinor,
      benefits: plan.benefits,
      limitations: plan.limitations,
      featured: plan.featured,
      position: plan.position,
    } as const;

    await prisma.membershipPlan.upsert({
      where: { id: plan.id },
      // Prices and entitlement are reference data, so a re-seed updates them.
      // Published status is left alone: an admin may have hidden a plan, and a
      // re-seed must not silently republish it.
      update: data,
      create: { id: plan.id, ...data, status: 'PUBLISHED', publishedAt: new Date() },
    });
  }
  console.log(`  plans: ${PLANS.length}`);
}

/* -------------------------------------------------------------------------- */
/* CMS                                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Singleton sections are seeded as DRAFT, not PUBLISHED.
 *
 * The public site must never go live on placeholder copy. The admin publishes
 * each section deliberately, which is also what the frontend's preview mode was
 * designed around.
 */
async function seedContentSections(): Promise<void> {
  const sections: { key: ContentSectionKey; draft: Prisma.InputJsonValue }[] = [
    {
      key: 'HERO',
      draft: {
        eyebrow: t('Women-only studio', 'استوديو للنساء فقط'),
        title: t('Train with', 'تدرّبي مع'),
        titleAccent: t('confidence', 'ثقة'),
        description: t(
          'A calm, private space to move, grow stronger and feel at home.',
          'مساحة هادئة وخاصة للحركة واكتساب القوة والشعور بالانتماء.',
        ),
        action: { label: t('Join us', 'انضمّي إلينا'), href: '#memberships' },
        footnote: t('First session is on us.', 'الجلسة الأولى علينا.'),
        imageCaption: t('Our main training floor', 'قاعة التدريب الرئيسي'),
      },
    },
    {
      key: 'ABOUT',
      draft: {
        eyebrow: t('About us', 'من نحن'),
        title: t('Built for women, by women', 'مبني للنساء، بأيدي نساء'),
        description: t('', ''),
        supportingText: t('', ''),
        imageCaption: t('', ''),
        signature: t('', ''),
      },
    },
    {
      key: 'LOCATION',
      draft: {
        address: t('', ''),
        googleMapsUrl: '',
        phone: '',
        whatsappUrl: '',
        instagramUrl: '',
      },
    },
    {
      key: 'FOOTER',
      draft: {
        description: t('', ''),
        copyright: t('', ''),
        note: t('', ''),
      },
    },
    {
      key: 'SETTINGS',
      draft: {
        name: t('Ladies Gym', 'نادي السيدات'),
        descriptor: t('', ''),
        preview: true,
        previewLabel: t('Preview', 'معاينة'),
        navigation: [],
        navigationAction: { label: t('Join us', 'انضمّي إلينا'), href: '#memberships' },
        seoTitle: 'Ladies Gym',
        seoDescription: '',
        seoImage: '',
      },
    },
    {
      key: 'SERVICES_HEADING',
      draft: {
        eyebrow: t('What we offer', 'ما نقدّمه'),
        title: t('Services', 'الخدمات'),
      },
    },
    {
      key: 'PLANS_HEADING',
      draft: {
        eyebrow: t('Membership', 'العضوية'),
        title: t('Plans', 'الخطط'),
      },
    },
    {
      key: 'TESTIMONIALS_HEADING',
      draft: {
        eyebrow: t('Reviews', 'التقييمات'),
        title: t('What members say', 'ماذا تقول العضوات'),
      },
    },
    {
      key: 'FAQ_HEADING',
      draft: {
        eyebrow: t('Questions', 'أسئلة'),
        title: t('Frequently asked', 'الأسئلة الشائعة'),
      },
    },
  ];

  for (const section of sections) {
    await prisma.contentSection.upsert({
      where: { key: section.key },
      update: { draft: section.draft },
      create: {
        key: section.key,
        draft: section.draft,
        // SQL NULL, not the JSON literal null: the column is Json?, and
        // Prisma treats those as two different values.
        published: Prisma.DbNull,
        status: 'DRAFT',
      },
    });
  }
  console.log(`  cms sections: ${sections.length} (all DRAFT — publish deliberately)`);
}

/* -------------------------------------------------------------------------- */
/* Opening hours                                                               */
/* -------------------------------------------------------------------------- */

async function seedOpeningSchedule(): Promise<void> {
  const existing = await prisma.openingSchedule.findFirst({ where: { isActive: true } });
  if (existing) {
    console.log('  opening schedule: already active, left alone');
    return;
  }

  const weekdays = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;

  await prisma.openingSchedule.create({
    data: {
      name: t('Regular', 'الدوام العادي'),
      isActive: true,
      status: 'PUBLISHED',
      days: {
        create: weekdays.map((weekday) => ({
          weekday,
          // Friday is closed by default; the gym confirms its real hours.
          closed: weekday === 'FRI',
          periods:
            weekday === 'FRI'
              ? undefined
              : { create: [{ opensAt: new Date('1970-01-01T08:00:00Z'), closesAt: new Date('1970-01-01T21:00:00Z'), position: 0 }] },
        })),
      },
    },
  });

  console.log('  opening schedule: Regular (active)');
}

/* -------------------------------------------------------------------------- */
/* Locker keys                                                                 */
/* -------------------------------------------------------------------------- */

async function seedLockers(): Promise<void> {
  const count = 20;
  let created = 0;

  for (let index = 1; index <= count; index += 1) {
    const label = String(index);
    const existing = await prisma.lockerKey.findUnique({ where: { label } });
    if (existing) continue;
    await prisma.lockerKey.create({ data: { label, state: 'AVAILABLE' } });
    created += 1;
  }

  console.log(`  locker keys: ${created} created, ${count} total`);
}

/* -------------------------------------------------------------------------- */
/* Development-only sample data                                                */
/* -------------------------------------------------------------------------- */

/**
 * A couple of classes and a desk-created member, so the API has something to
 * return during development.
 *
 * Guarded by NODE_ENV: never runs in production, and the member it creates has
 * no credential, so it cannot be signed into.
 */
async function seedDevelopmentData(): Promise<void> {
  if (process.env.NODE_ENV === 'production') return;

  const phone = '+96170000001';
  const phoneNormalized = phone.replace(/[\s()\-.]/g, '');

  const user = await prisma.user.upsert({
    where: { phoneNormalized },
    update: {},
    create: {
      role: 'MEMBER',
      firstName: 'Sample',
      fatherName: '',
      familyName: 'Member',
      displayName: 'Sample Member',
      phone,
      phoneNormalized,
      status: 'ACTIVE',
    },
  });

  await prisma.member.upsert({
    where: { userId: user.id },
    update: {},
    create: { userId: user.id, note: 'Development seed record.' },
  });

  const startsAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  startsAt.setHours(18, 0, 0, 0);

  const existingClass = await prisma.classSession.findFirst({
    where: { title: { equals: t('Reformer Pilates', 'بيلاتس ريفورمير') } },
  });

  if (!existingClass) {
    await prisma.classSession.create({
      data: {
        title: t('Reformer Pilates', 'بيلاتس ريفورمير'),
        description: t(
          'A controlled, low-impact session for posture and core strength.',
          'حصة هادئة ومنضبطة لتحسين وضعية الجسم وقوة منطقة الوسط.',
        ),
        coachLabel: t('Pilates coach', 'مدرّبة البيلاتس'),
        location: t('Studio 1', 'الاستديو 1'),
        startsAt,
        durationMinutes: 55,
        enrollmentDeadline: new Date(startsAt.getTime() - 2 * 60 * 60 * 1000),
        minParticipants: 3,
        maxParticipants: 12,
        status: 'OPEN',
        // 400,000 LBP: the per-visit price. A plan with no per-class price of
        // its own falls through to this.
        priceMinor: LBP(400_000),
        currencyCode: 'LBP',
      },
    });
  }

  console.log('  development sample data: 1 member, 1 class');
}

/* -------------------------------------------------------------------------- */
/* Entry point                                                                 */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  console.log('Seeding…');
  await seedCurrencies();
  await seedAdmin();
  await seedPlans();
  await seedContentSections();
  await seedOpeningSchedule();
  await seedLockers();
  await seedDevelopmentData();
  console.log('Done.');
}

// Only run when executed directly, so importing this module from a test does
// not seed the database as a side effect.
if (require.main === module) {
  main()
    .catch((error) => {
      console.error('Seed failed:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(() => {
      void prisma.$disconnect();
    });
}
