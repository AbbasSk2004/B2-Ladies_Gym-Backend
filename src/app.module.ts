import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppConfigModule } from './core/config/config.module';
import { APP_CONFIG, type AppConfig } from './core/config/app-config';
import { AuditModule } from './core/audit/audit.module';
import { AuthModule } from './core/auth/auth.module';
import { HealthModule } from './core/health/health.module';
import { MailModule } from './core/mail/mail.module';
import { PrismaModule } from './core/prisma/prisma.module';
import { AttendanceModule } from './domain/attendance/attendance.module';
import { CatalogModule } from './domain/catalog/catalog.module';
import { ClassesModule } from './domain/classes/classes.module';
import { ContentModule } from './domain/content/content.module';
import { IdentityModule } from './domain/identity/identity.module';
import { LockersModule } from './domain/lockers/lockers.module';
import { MembersModule } from './domain/members/members.module';
import { MembershipsModule } from './domain/memberships/memberships.module';
import { NotificationsModule } from './domain/notifications/notifications.module';
import { PaymentsModule } from './domain/payments/payments.module';
import { ProgramsModule } from './domain/programs/programs.module';
import { ProgressModule } from './domain/progress/progress.module';
import { WhatsAppModule } from './domain/whatsapp/whatsapp.module';

@Module({
  imports: [
    AppConfigModule,
    PrismaModule,
    AuditModule,
    MailModule,
    AuthModule,
    ScheduleModule.forRoot(),

    /**
     * A permissive global default; the limits that matter are declared per
     * route with @Throttle on the auth controllers.
     *
     * `skipIf` is what makes THROTTLE_ENABLED a real switch: a route-level
     * @Throttle overrides the default limit, so raising the default would not
     * disable anything. The test suite turns throttling off this way, and
     * ratelimit.int.spec.ts turns it back on to prove the 429.
     */
    ThrottlerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        throttlers: [{ name: 'default', ttl: 60_000, limit: 300 }],
        skipIf: () => !config.throttle.enabled,
        errorMessage: 'Too many requests',
      }),
    }),

    HealthModule,
    IdentityModule,
    CatalogModule,
    ContentModule,
    MembersModule,
    PaymentsModule,
    NotificationsModule,
    MembershipsModule,
    ClassesModule,
    AttendanceModule,
    LockersModule,
    ProgramsModule,
    ProgressModule,
    WhatsAppModule,
  ],
  providers: [
    /**
     * Registered here rather than in AuthModule so it runs FIRST. The @Throttle
     * decorators on the auth routes are inert without this guard, and an
     * unthrottled login endpoint is an open invitation to credential stuffing.
     */
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
