import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from '../../src/app.module';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config';
import { MailService } from '../../src/core/mail/mail.service';
import { PrismaService } from '../../src/core/prisma/prisma.service';
import { asNumeric, asTimestamp, asVarchar } from '../../src/core/prisma/types';
import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { configureApp } from '../../src/main';

export interface SentMail {
  to: string;
  code: string;
}

export interface TestContext {
  app: NestExpressApplication;
  prisma: PrismaService;
  /** Every password-reset mail the application attempted to send. */
  sentMail: SentMail[];
  close: () => Promise<void>;
}

/**
 * Boots the real application against the test database.
 *
 * The whole HTTP pipeline is applied via `configureApp` — the same function
 * main.ts uses — so guards, the validation pipe and the exception filter behave
 * exactly as they do in production. A harness that assembled its own pipeline
 * would pass while production rejected the same request.
 *
 * MailService is the only override: it captures what would have been sent
 * instead of sending it.
 */
export async function createTestApp(): Promise<TestContext> {
  const sentMail: SentMail[] = [];

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(MailService)
    .useValue({
      sendPasswordResetCode: async (to: string, code: string): Promise<void> => {
        sentMail.push({ to, code });
      },
    })
    .compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
  configureApp(app, app.get<AppConfig>(APP_CONFIG));
  await app.init();

  const prisma = app.get(PrismaService);

  return {
    app,
    prisma,
    sentMail,
    close: async () => {
      await app.close();
    },
  };
}

/**
 * Empties the application fixture tables.
 *
 * TRUNCATE rather than DELETE: the audit_log triggers reject row deletes, which
 * is the point of them. Truncate bypasses row-level triggers, which is the
 * deliberate escape hatch no request path can reach.
 * Every foreign-key-dependent table is named explicitly: PostgreSQL requires
 * the child and parent in the same TRUNCATE, even when the child is empty.
 *
 * ─── WHY THIS FORCES SERIAL SUITES ───────────────────────────────────────────
 *
 * This truncates the WHOLE schema, and every integration suite calls it in its
 * `beforeEach`. Two suites running in parallel against the same database
 * therefore delete each other's fixtures mid-test: the failure surfaces as a
 * setup call like `/admin/auth/login` answering 401, because the row it just
 * created was truncated by a different worker. It is a race, so the set of
 * failing tests changes from run to run.
 *
 * `maxWorkers: 1` in package.json is what prevents it. Giving each worker its
 * own schema would be faster, but it would need the schema name threaded through
 * the connection, so serial is the honest fix at this size.
 */
export async function resetDatabase(prisma: PrismaService): Promise<void> {
  await prisma.runtime().execute(
    prisma.raw.sql`
      TRUNCATE TABLE
        "automation_tasks",
        "locker_assignments", "locker_keys", "attendance",
        "class_enrollments", "class_sessions",
        "payments", "payment_attempts", "payment_events",
        "subscriptions", "membership_plans", "training_packages",
        "exercises", "workout_days", "workout_plans",
        "weight_entries", "notifications",
        "opening_periods", "opening_days", "opening_schedules",
        "content_sections", "services", "faqs", "testimonials",
        "audit_log", "sessions", "password_reset_codes", "credentials",
        "members", "users", "currencies",
        "whatsapp_inbox", "whatsapp_outbox", "whatsapp_connections", "whatsapp_contacts",
        "whatsapp_signup_attempts", "pending_signups"
      RESTART IDENTITY
    `
      .affectedCount()
      .build(),
  );

  // One transaction rather than a `createMany`: ORM 8 has no multi-row insert on
  // the ORM lane, and two currencies appearing one-at-a-time would let a suite
  // observe a half-seeded table.
  //
  // `updatedAt` is set explicitly because Prisma 8 has no `@updatedAt` and the
  // contract could not express one without a destructive column change, so the
  // column is NOT NULL with no database default.
  await prisma.runInTransaction(async (tx) => {
    await tx.orm.public.Currencies.create({
      code: asVarchar<3>('USD'),
      exponent: 2,
      unitsPerUsd: asNumeric<18, 6>('1'),
      updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
    });
    await tx.orm.public.Currencies.create({
      code: asVarchar<3>('LBP'),
      exponent: 0,
      unitsPerUsd: asNumeric<18, 6>('90000'),
      updatedAt: asTimestamp<TimestamptzString<6>>(new Date()),
    });
  });
}

/** The CSRF header every mutating browser request must carry. */
export const CSRF_HEADERS = { 'x-requested-with': 'gym-portal' };
