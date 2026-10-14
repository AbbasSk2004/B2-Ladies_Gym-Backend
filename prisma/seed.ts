/**
 * Seed.
 *
 * The administrator account, the locker keys and a little development sample
 * data. The website's content — plans, prices, sections, services, reviews,
 * FAQs and opening hours — is NOT written here; it comes from the canonical
 * import in `prisma/content/`, so the development database and a deployed one
 * are given the same content by the same code. See `seedContent` below.
 *
 * Nothing here is a credential that may be committed: the admin password comes
 * from the environment, and in development an unset password produces a random
 * one that is printed once rather than a well-known default.
 *
 * Idempotent — every write is an upsert keyed on a stable identifier, so
 * running it twice changes nothing.
 *
 * The fee schedule is the gym's approved pricing, read from the public site.
 * The mock frontend's hardcoded `PER_CLASS_PRICE = 8` is deliberately NOT
 * carried over: the audit identified it as an inconsistent legacy value, and the
 * brief fixes the per-visit price at 400,000 LBP.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { and } from '@prisma/orm-postgres/orm-client';
import { generateStrongPassword, hashPassword } from '../src/core/auth/password';
import { asTimestamp, asVarchar, type InputJsonValue, type User } from '../src/core/prisma/types';
import { importCanonicalContent } from './content/import-content';

// Node 20.12+/24 can load .env without a dependency.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

/**
 * The process-wide client, required rather than imported.
 *
 * `db.ts` builds its `pg.Pool` when it is first evaluated and reads
 * `DATABASE_URL` at that moment. A top-level `import` would be hoisted ahead of
 * the `loadEnvFile` above, so the client would be sized against an environment
 * that does not have the file's variables yet. Requiring it here puts the load
 * first.
 */
const { db, pool } = require('../src/core/prisma/db') as typeof import('../src/core/prisma/db');

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

const t = (en: string, ar: string): { en: string; ar: string } => ({ en, ar });

/** A `timestamptz` write value; every timestamp column shares this shape. */
type Timestamp = User['updatedAt'];

/** A timestamp column's value, built from a `Date` as PostgreSQL's text form. */
const timestamp = (value: Date): Timestamp => asTimestamp<Timestamp>(value);

/**
 * The current instant, for the rows Prisma 6's `@updatedAt` used to stamp for
 * us. Prisma 8 dropped the directive, so every write states `updatedAt` itself.
 */
const now = (): Timestamp => timestamp(new Date());

/** Minor units. USD has exponent 2, LBP has exponent 0. */
const USD = (major: number): bigint => BigInt(Math.round(major * 100));
const LBP = (major: number): bigint => BigInt(Math.round(major));

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set before seeding. See .env.example.`);
  return value;
}

/**
 * Passwords the seed refuses, in every environment.
 *
 * ─── A NOTE ON WHAT CHANGED HERE ─────────────────────────────────────────────
 *
 * `12345678` was on this list, and the floors below were 16 characters (plus a
 * two-character-class rule) in production and 12 in development. Both were
 * lowered to 8 and the entry removed, on the operator's explicit instruction, so
 * that the documented administrator credentials work in every environment.
 *
 * That is a deliberate weakening of the only control standing in front of an
 * account with authority over payments, member data and the published website,
 * and there is no second factor behind it. It is written down
 * here rather than quietly done, because the next person to read this file will
 * otherwise assume the guard is stricter than it is. Reinstating it is removing
 * one string and raising one number.
 *
 * What the guard still does: refuses every other well-known default below, and
 * refuses anything shorter than 8 characters.
 */
const FORBIDDEN_ADMIN_PASSWORDS = new Set([
  'password', 'password1', 'password123', 'passw0rd', 'admin', 'admin123',
  'administrator', 'admin@123', 'changeme', 'change-me', 'changeit', 'secret',
  'letmein', 'welcome', 'welcome1', 'qwerty', 'qwerty123',
  '123456789', '1234567890', 'iloveyou', 'root', 'toor', 'default', 'test',
  'test1234', 'dev', 'development', 'ladiesgym', 'ladies-gym', 'ladies gym',
  'gym', 'gym123', 'owner', 'coach', 'receptionist', 'studio', 'nadi',
]);

/**
 * The minimum length, in every environment.
 *
 * Was 16 in production and 12 in development; lowered to 8 so the documented
 * credentials work everywhere. See the note above `FORBIDDEN_ADMIN_PASSWORDS`.
 */
const MIN_ADMIN_PASSWORD_LENGTH = 8;

/**
 * Refuses a weak administrator password, or throws with the reason.
 *
 * `env` is still a parameter because production may want to be stricter again
 * one day, but both branches now enforce the same rule. Keeping the parameter
 * means reinstating the stricter production policy is a change to this function
 * rather than to every caller.
 */
export function assertAdminPassword(password: string, env: string): void {
  const normalized = password.trim().toLowerCase();

  if (FORBIDDEN_ADMIN_PASSWORDS.has(normalized)) {
    throw new Error(
      `ADMIN_PASSWORD "${password}" is a well-known default. Choose another.`,
    );
  }
  if (password.length < MIN_ADMIN_PASSWORD_LENGTH) {
    throw new Error(
      `ADMIN_PASSWORD must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters ` +
        `(got ${password.length})${env === 'production' ? ', in production' : ''}.`,
    );
  }
}

/**
 * Why an ACCEPTED administrator password is still worth warning about, or null.
 *
 * `assertAdminPassword` above is the gate; this is the second opinion for the
 * passwords that get through it. It exists because the gate was lowered on the
 * operator's instruction to admit `12345678`, and the password is now the only
 * control standing in front of an account with full authority over payments and
 * member data — no second factor, no account lockout.
 *
 * It returns a REASON rather than a boolean so the caller can say what is wrong
 * without ever putting the password itself into a log line.
 */
export function weakAdminPasswordReason(password: string): string | null {
  if (/^\d+$/.test(password)) return 'it is digits only';
  if (password.length < 12) return `it is only ${password.length} characters long`;

  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((pattern) =>
    pattern.test(password),
  ).length;
  if (classes < 3) return 'it uses fewer than three character types';

  return null;
}

/* -------------------------------------------------------------------------- */
/* The administrative account                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The administrative account.
 *
 * `resetPassword` is the ONLY way a stored admin password is ever replaced, and
 * it has to be asked for by name:
 *
 *     npm run db:seed -- --reset-admin-password
 *
 * Without it, a re-seed leaves an existing credential exactly as it is. That
 * default matters — a seed run on a live database must not silently reset the
 * gym's way in — but it also meant there was no way in at all for anyone who
 * had lost the password, because the seed's `create` branch only fires for an
 * account that does not exist yet. This flag is that way in.
 *
 * The new password still goes through `assertAdminPassword`. A reset is an
 * operator's deliberate act, not a reason to accept a weak secret.
 */
async function seedAdmin(options: { resetPassword: boolean }): Promise<void> {
  const email = requireEnv('ADMIN_EMAIL').toLowerCase();
  const phone = requireEnv('ADMIN_PHONE');

  const alreadySeeded = await db.orm.public.Users
    .where((user) => user.emailNormalized.eq(asVarchar<254>(email)))
    .select('id', 'role')
    .include('credentials', (credential) => credential.select('userId'))
    .first();

  // The upsert below writes `role = 'ADMIN'`. Against a row that already exists
  // that is a promotion, and holding an address is not evidence of being the
  // administrator: refuse rather than silently widen somebody's authority.
  // Creating an administrator is this script's job; promoting a member is a
  // decision for a human to make deliberately.
  if (alreadySeeded && alreadySeeded.role !== 'ADMIN') {
    throw new Error(
      `A ${alreadySeeded.role} account already uses ${email}. Refusing to promote it to ` +
        'ADMIN. Choose another ADMIN_EMAIL, or change that account deliberately first.',
    );
  }

  // The account exists whenever the lookup found a row — `credentials` is null
  // for a user who has never had a password set, which is why this tests the
  // row's existence rather than the relation.
  const resetting = options.resetPassword && alreadySeeded !== null;

  // A re-seed must never reset a live password. If the account already has a
  // credential, generate nothing — printing a fresh password here would show
  // one that is not the one on the row.
  if (alreadySeeded?.credentials && !options.resetPassword) {
    console.log(`  admin: ${email} (already exists — password unchanged)`);
    return;
  }

  let password = process.env.ADMIN_PASSWORD?.trim() ?? '';
  let generated = false;

  if (resetting && password === '') {
    // A reset with nothing to reset to would either do nothing or invent a
    // secret, and both are worse than stopping.
    throw new Error(
      '--reset-admin-password needs ADMIN_PASSWORD to be set. Refusing to generate one for a ' +
        'reset: the generated value would be printed once and lost, which is how this account ' +
        'became unreachable in the first place.',
    );
  }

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

    // Accepted, but not silently. The password is the only control on this
    // account now, so a weak one is worth saying out loud — once, at the moment
    // it is written, which is the only moment anyone is looking. The value is
    // never printed; the reason is enough to find and fix it.
    const weak = weakAdminPasswordReason(password);
    if (weak && process.env.NODE_ENV === 'production') {
      console.warn(
        `  WARNING: ADMIN_PASSWORD is weak — ${weak}. It is the ONLY control on the ` +
          'administrator account: there is no second factor and no account lockout, and ' +
          'the account has full authority over payments and member data. Change it and ' +
          're-seed with --reset-admin-password.',
      );
    }
  }

  const { hash, params } = await hashPassword(password, {
    memoryKib: Number(process.env.ARGON2_MEMORY_KIB ?? 19_456),
    timeCost: Number(process.env.ARGON2_TIME_COST ?? 2),
    parallelism: Number(process.env.ARGON2_PARALLELISM ?? 1),
  });

  const phoneNormalized = phone.replace(/[\s()\-.]/g, '');
  const firstName = process.env.ADMIN_FIRST_NAME?.trim() || 'Studio';
  const fatherName = process.env.ADMIN_FATHER_NAME?.trim() || '';
  const familyName = process.env.ADMIN_FAMILY_NAME?.trim() || 'Owner';
  const updatedAt = now();

  // The upsert conflicts on `email_normalized`, which is a unique index rather
  // than a declared `@@unique` — so the ORM's typed `upsert` cannot name it as a
  // conflict target. The raw lane keeps the original statement, and with it the
  // exact conflict key and the exact create/update payloads. `id` is generated
  // here because `@default(uuid(7))` is a client-side default with no DDL, so
  // the column has none of its own.
  const [user] = await db.runtime().query(
    db.raw.sql`
      INSERT INTO users
        (id, role, first_name, father_name, family_name, email, email_normalized, phone, phone_normalized, status, updated_at)
      VALUES
        (${randomUUID()}, ${'ADMIN'}, ${firstName}, ${fatherName}, ${familyName}, ${email}, ${email}, ${phone}, ${phoneNormalized}, ${'ACTIVE'}, ${updatedAt})
      ON CONFLICT (email_normalized) DO UPDATE SET
        role = EXCLUDED.role,
        first_name = EXCLUDED.first_name,
        father_name = EXCLUDED.father_name,
        family_name = EXCLUDED.family_name,
        phone = EXCLUDED.phone,
        phone_normalized = EXCLUDED.phone_normalized,
        status = EXCLUDED.status,
        updated_at = EXCLUDED.updated_at
      RETURNING id
    `
      .returnsRow({ id: 'pg/uuid@1' })
      .build(),
  );

  if (!user) throw new Error('Seeding the administrator did not return a row.');

  await db.orm.public.Credentials.upsert({
    create: {
      userId: user.id,
      passwordHash: asVarchar<255>(hash),
      algo: asVarchar<32>('argon2id'),
      params: params as unknown as InputJsonValue,
      updatedAt,
    },
    // Never overwrite an existing password on re-seed — that would silently
    // reset a live admin's credential. `--reset-admin-password` is the one
    // exception, and it is an explicit instruction rather than a side effect.
    update: resetting
      ? {
          passwordHash: asVarchar<255>(hash),
          algo: asVarchar<32>('argon2id'),
          params: params as unknown as InputJsonValue,
          updatedAt,
        }
      : { updatedAt },
    conflictOn: { userId: user.id },
  });

  // A reset must not leave a live session behind: whoever knew the old password
  // may still be holding a cookie, and the point of rotating a credential is
  // that the old one stops working.
  if (resetting) {
    await db.orm.public.Sessions
      .where((session) => and(session.userId.eq(user.id), session.revokedAt.isNull()))
      .updateAll({ revokedAt: updatedAt, revokedReason: asVarchar<64>('PASSWORD_RESET') });
    console.log(`  admin: ${email} — PASSWORD RESET, existing sessions revoked`);
  } else {
    console.log(`  admin: ${email}`);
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
/* Content                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The public website's content, imported from the canonical set.
 *
 * The copy, imagery and prices a visitor sees are not this file's to invent.
 * They live in `prisma/content/public-content.ts`, extracted from the public
 * site, and the SAME module is what `npm run content:bootstrap` imports into a
 * deployed database. Keeping one copy is the point: a second set of headings
 * here would be a second answer to "what does the website say", and the two
 * would drift the first time anyone edited one of them.
 *
 * `overwrite: true` because this is the development seed and it owns its
 * database — a developer re-running `db:seed` wants the canonical content back,
 * including over an edit made while experimenting. The production bootstrap
 * leaves the flag off and never overwrites an administrator's edit.
 *
 * The currencies the fee schedule needs are written by the same import, so the
 * seed no longer upserts them itself.
 */
async function seedContent(): Promise<void> {
  const report = await importCanonicalContent(db, { overwrite: true });
  console.log(
    `  content: ${report.created.length} created, ${report.filled.length} filled, ` +
      `${report.unchanged.length} unchanged`,
  );
  if (report.incomplete.length > 0) {
    console.log(`  content: ${report.incomplete.length} row(s) still incomplete`);
  }
}

/* -------------------------------------------------------------------------- */
/* Locker keys                                                                 */
/* -------------------------------------------------------------------------- */

async function seedLockers(): Promise<void> {
  const count = 20;
  let created = 0;

  for (let index = 1; index <= count; index += 1) {
    const label = String(index);
    const existing = await db.orm.public.LockerKeys
      .where((key) => key.label.eq(asVarchar<32>(label)))
      .first();
    if (existing) continue;
    await db.orm.public.LockerKeys.create({
      label: asVarchar<32>(label),
      state: 'AVAILABLE',
      updatedAt: now(),
    });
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
  const updatedAt = now();

  // Conflicting on `phone_normalized` — again a unique index, not a declared
  // `@@unique` — so the raw lane carries the upsert and its conflict key.
  const [memberUser] = await db.runtime().query(
    db.raw.sql`
      INSERT INTO users
        (id, role, first_name, father_name, family_name, display_name, phone, phone_normalized, status, updated_at)
      VALUES
        (${randomUUID()}, ${'MEMBER'}, ${'Sample'}, ${''}, ${'Member'}, ${'Sample Member'}, ${phone}, ${phoneNormalized}, ${'ACTIVE'}, ${updatedAt})
      ON CONFLICT (phone_normalized) DO UPDATE SET updated_at = EXCLUDED.updated_at
      RETURNING id
    `
      .returnsRow({ id: 'pg/uuid@1' })
      .build(),
  );

  if (!memberUser) throw new Error('Seeding the sample member did not return a row.');

  await db.runtime().execute(
    db.raw.sql`
      INSERT INTO members (id, user_id, note, updated_at)
      VALUES (${randomUUID()}, ${memberUser.id}, ${'Development seed record.'}, ${updatedAt})
      ON CONFLICT (user_id) DO UPDATE SET updated_at = EXCLUDED.updated_at
    `
      .affectedCount()
      .build(),
  );

  const startsAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  startsAt.setHours(18, 0, 0, 0);

  // `title` is a JSONB column, and Prisma 8's ORM exposes no JSON predicate, so
  // the existence check drops to raw equality. JSONB comparison ignores key
  // order, which is exactly the `equals` filter it replaces.
  const existingClass = await db.runtime().query(
    db.raw.sql`
      SELECT id FROM class_sessions
      WHERE title = ${JSON.stringify(t('Reformer Pilates', 'بيلاتس ريفورمير'))}::jsonb
      LIMIT 1
    `
      .returnsRow({ id: 'pg/uuid@1' })
      .build(),
  );

  if (existingClass.length === 0) {
    await db.orm.public.ClassSessions.create({
      title: t('Reformer Pilates', 'بيلاتس ريفورمير'),
      description: t(
        'A controlled, low-impact session for posture and core strength.',
        'حصة هادئة ومنضبطة لتحسين وضعية الجسم وقوة منطقة الوسط.',
      ),
      coachLabel: t('Pilates coach', 'مدرّبة البيلاتس'),
      location: t('Studio 1', 'الاستديو 1'),
      startsAt: timestamp(startsAt),
      durationMinutes: 55,
      enrollmentDeadline: timestamp(new Date(startsAt.getTime() - 2 * 60 * 60 * 1000)),
      minParticipants: 3,
      maxParticipants: 12,
      status: 'OPEN',
      // 400,000 LBP: the per-visit price. A plan with no per-class price of
      // its own falls through to this.
      priceMinor: LBP(400_000),
      currencyCode: asVarchar<3>('LBP'),
      updatedAt,
    });
  }

  console.log('  development sample data: 1 member, 1 class');
}

/* -------------------------------------------------------------------------- */
/* Entry point                                                                 */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  const resetPassword = process.argv.includes('--reset-admin-password');
  const adminOnly = process.argv.includes('--admin-only');
  console.log('Seeding…');
  await seedAdmin({ resetPassword });

  // A deployed database wants its administrator and nothing else. The sample
  // member and class below exist so a developer's API has something to return,
  // and neither belongs on a preview or production database — the member is an
  // account nobody asked for, and the class is a session that will never run.
  // Content is not lost by stopping here: it is the one canonical set that
  // `npm run content:bootstrap` imports anyway. See `seedContent` above.
  if (adminOnly) {
    console.log('Done (administrator only).');
    return;
  }

  // Currencies, plans, sections, services, reviews, FAQs and opening hours all
  // come from the one canonical content import — see `seedContent` above.
  await seedContent();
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
    .finally(async () => {
      // Close the client, then the pool it was handed, so the process exits.
      await db.close();
      if (!pool.ended) await pool.end();
    });
}
