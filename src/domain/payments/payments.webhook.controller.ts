import { Controller, HttpCode, HttpStatus, Inject, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Public, SkipCsrf } from '../../core/auth/auth.decorators';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { PAYMENT_PROVIDER, type PaymentProvider } from './payment-provider';
import { PaymentWebhookService, type WebhookOutcome } from './payment-webhook.service';

/** Nest populates `rawBody` because the app is created with `{ rawBody: true }`. */
type RawBodyRequest = Request & { rawBody?: Buffer };

/**
 * The provider callback endpoint.
 *
 * `@Public()` and `@SkipCsrf()` are both required and both deliberate. The
 * caller is a machine that holds no session and cannot set a custom browser
 * header; its authority is the signature over the body, checked in
 * `PaymentWebhookService` before anything else runs. This is the only route in
 * the application that opts out of the CSRF check, and it is the only one that
 * should ever do so.
 *
 * The route is NOT unauthenticated in any meaningful sense — it simply
 * authenticates by signature instead of by cookie.
 */
@Controller('webhooks/payments')
export class PaymentWebhookController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    private readonly webhooks: PaymentWebhookService,
  ) {}

  @Public()
  @SkipCsrf()
  @Post(':provider')
  @HttpCode(HttpStatus.OK)
  async receive(
    @Param('provider') providerName: string,
    @Req() req: RawBodyRequest,
  ): Promise<{ outcome: WebhookOutcome }> {
    /**
     * Only the provider this deployment is configured for is reachable.
     *
     * Without this, a Whish deployment would still expose
     * `/webhooks/payments/mock`, and the mock's secret — random per process, but
     * present — would become an alternative way in. A misconfigured or
     * forgotten provider route is not a thing that should exist.
     */
    if (providerName !== this.config.payments.provider) {
      throw errors.notFound('provider');
    }

    const rawBody = req.rawBody;
    if (!rawBody || rawBody.length === 0) {
      // Fail closed rather than falling back to the parsed body: a signature
      // cannot be checked against bytes we do not have.
      throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
        message: 'Raw request body unavailable; the webhook signature cannot be verified',
      });
    }

    return this.webhooks.handle(this.provider, { rawBody, headers: req.headers });
  }
}
