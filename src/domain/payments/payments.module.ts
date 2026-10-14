import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import { MembersModule } from '../members/members.module';
import { PaymentEvents } from './payment-events';
import { PAYMENT_PROVIDER, type PaymentProvider } from './payment-provider';
import { PaymentReconciliationService } from './payment-reconciliation.service';
import { PaymentWebhookService } from './payment-webhook.service';
import { PaymentJobs } from './payment.jobs';
import { AdminPaymentsController, MyPaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PaymentWebhookController } from './payments.webhook.controller';
import { DisabledPaymentProvider } from './providers/disabled-payment.provider';
import { MockPaymentProvider } from './providers/mock-payment.provider';
import { WhishPaymentProvider } from './providers/whish-payment.provider';

/**
 * Payments.
 *
 * `MembersModule` is imported for the member-session lookup the member
 * controller needs. This module does NOT import `MembershipsModule`, even though
 * a settled payment must activate a membership — that edge is handled by
 * `PaymentEvents`, which keeps the dependency one-directional. See
 * `payment-events.ts` for why, and for what it costs.
 */
@Module({
  imports: [MembersModule],
  controllers: [MyPaymentsController, AdminPaymentsController, PaymentWebhookController],
  providers: [
    PaymentsService,
    PaymentEvents,
    PaymentWebhookService,
    PaymentReconciliationService,
    PaymentJobs,

    /**
     * Every provider is constructed; the factory picks one.
     *
     * Constructing the unused ones is deliberate — it makes `PAYMENT_PROVIDER`
     * a single well-typed token rather than a conditional graph, and it means a
     * misconfigured Whish deployment fails when it is used rather than failing
     * to boot an otherwise healthy mock deployment. The misconfiguration that
     * could not be caught here — `whish` selected with no credentials — is a
     * startup failure in `app-config.ts` instead.
     */
    MockPaymentProvider,
    WhishPaymentProvider,
    DisabledPaymentProvider,
    {
      provide: PAYMENT_PROVIDER,
      inject: [APP_CONFIG, MockPaymentProvider, WhishPaymentProvider, DisabledPaymentProvider],
      useFactory: (
        config: AppConfig,
        mock: MockPaymentProvider,
        whish: WhishPaymentProvider,
        disabled: DisabledPaymentProvider,
      ): PaymentProvider => {
        switch (config.payments.provider) {
          case 'whish':
            return whish;
          case 'disabled':
            return disabled;
          default:
            return mock;
        }
      },
    },
  ],
  /**
   * `MockPaymentProvider` is exported for tests: the only way to sign a callback
   * the application will accept is with the secret the process generated.
   */
  exports: [PaymentsService, PaymentEvents, PAYMENT_PROVIDER, MockPaymentProvider],
})
export class PaymentsModule {}
