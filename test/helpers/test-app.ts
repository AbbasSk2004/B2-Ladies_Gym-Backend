import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from '../../src/app.module';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config';
import { MailService } from '../../src/core/mail/mail.service';
import { PrismaService } from '../../src/core/prisma/prisma.service';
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
 * Empties every table.
 *
 * TRUNCATE rather than DELETE: the audit_log triggers reject row deletes, which
 * is the point of them. Truncate bypasses row-level triggers, which is the
 * deliberate escape hatch no request path can reach.
 */
export async function resetDatabase(prisma: PrismaService): Promise<void> {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "locker_assignments", "locker_keys", "attendance",
      "class_enrollments", "class_sessions",
      "payments", "payment_attempts", "payment_events",
      "subscriptions", "membership_plans", "training_packages",
      "weight_entries", "notifications",
      "opening_periods", "opening_days", "opening_schedules",
      "content_sections", "services", "faqs", "testimonials",
      "audit_log", "sessions", "password_reset_codes", "credentials",
      "members", "users", "currencies"
    RESTART IDENTITY CASCADE
  `);

  await prisma.currency.createMany({
    data: [
      { code: 'USD', exponent: 2, unitsPerUsd: '1' },
      { code: 'LBP', exponent: 0, unitsPerUsd: '90000' },
    ],
  });
}

/** The CSRF header every mutating browser request must carry. */
export const CSRF_HEADERS = { 'x-requested-with': 'gym-portal' };
