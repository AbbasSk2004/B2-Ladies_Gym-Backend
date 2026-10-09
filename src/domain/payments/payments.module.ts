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
     * Both providers are constructed; the factory picks one.
     *
     * Constructing the unused one is deliberate — it makes `PAYMENT_PROVIDER`
     * a single well-typed token rather than a conditional graph, and it means a
     * misconfigured Whish deployment fails when it is used rather than failing
     * to boot an otherwise healthy mock deployment.
     */
    MockPaymentProvider,
    WhishPaymentProvider,
    {
      provide: PAYMENT_PROVIDER,
      inject: [APP_CONFIG, MockPaymentProvider, WhishPaymentProvider],
      useFactory: (
        config: AppConfig,
        mock: MockPaymentProvider,
        whish: WhishPaymentProvider,
      ): PaymentProvider => (config.payments.provider === 'whish' ? whish : mock),
    },
  ],
  /**
   * `MockPaymentProvider` is exported for tests: the only way to sign a callback
   * the application will accept is with the secret the process generated.
   */
  exports: [PaymentsService, PaymentEvents, PAYMENT_PROVIDER, MockPaymentProvider],
})
export class PaymentsModule {}
