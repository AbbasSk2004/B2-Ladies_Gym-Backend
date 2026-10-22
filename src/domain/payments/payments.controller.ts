import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { Audience, CurrentUser, Roles } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import { PaginationQuery, resolvePage, type Page } from '../../core/http/pagination';
import { resolveReturnUrl } from '../../core/http/return-url';
import { MembersService } from '../members/members.service';
import { InitiatePaymentDto, RefundPaymentDto } from './dto/payment.dto';
import { PAYMENT_PROVIDER, type PaymentProvider } from './payment-provider';
import { PaymentReconciliationService } from './payment-reconciliation.service';
import { PaymentsService } from './payments.service';
import type { AdminPaymentView, InitiatePaymentResponse, PaymentView, ReconciliationReport } from './views';

/**
 * Member-facing payment endpoints.
 *
 * The member is resolved from the session — no endpoint accepts a member id, so
 * there is no id to tamper with. `PaymentsService.initiateOnline` re-checks
 * ownership anyway, and reports someone else's payment as NOT_FOUND rather than
 * FORBIDDEN so the endpoint cannot be used to discover which ids exist.
 */
@Controller('me/payments')
export class MyPaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly members: MembersService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  @Get()
  async list(@CurrentUser() user: SessionUser): Promise<PaymentView[]> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.payments.listForMember(memberId);
  }

  /**
   * Starts an online payment and returns where to send the browser.
   *
   * There is no request field for the amount, the currency or the status. All
   * three come from the stored obligation, which was snapshotted from the plan
   * when the membership was requested. The body carries nothing but where to
   * come back to.
   */
  @Post(':id/initiate')
  @HttpCode(HttpStatus.OK)
  async initiate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: InitiatePaymentDto,
    @CurrentUser() user: SessionUser,
  ): Promise<InitiatePaymentResponse> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    const returnUrl = resolveReturnUrl(this.config, body.returnUrl);

    const attempt = await this.payments.initiateOnline({
      paymentId: id,
      memberId,
      returnUrl,
      provider: this.provider,
    });

    return {
      paymentId: id,
      attemptId: attempt.attemptId,
      providerReference: attempt.providerReference,
      redirectUrl: attempt.redirectUrl,
      reused: attempt.reused,
    };
  }
}

@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin/payments')
export class AdminPaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly reconciliation: PaymentReconciliationService,
  ) {}

  @Get()
  async list(@Query() query: PaginationQuery): Promise<Page<AdminPaymentView>> {
    const { page, pageSize, skip } = resolvePage(query);
    return this.payments.listForAdmin({
      page,
      pageSize,
      skip,
      ...(query.q ? { q: query.q } : {}),
    });
  }

  /**
   * Runs reconciliation on demand.
   *
   * The same sweep the scheduled job performs, exposed so an operator who has
   * just taken a phone call about a missing payment does not have to wait for
   * the next tick. It is idempotent and safe to run repeatedly.
   */
  @Post('reconcile')
  @HttpCode(HttpStatus.OK)
  async reconcile(): Promise<ReconciliationReport> {
    return this.reconciliation.reconcile();
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<AdminPaymentView> {
    return this.payments.getForAdmin(id);
  }

  @Post(':id/refund')
  @HttpCode(HttpStatus.NO_CONTENT)
  async refund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RefundPaymentDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.payments.refund(id, body.reason, {
      userId: user.userId,
      role: user.role,
      ip: req.ip ?? undefined,
      userAgent: req.headers['user-agent'] ?? undefined,
    });
  }
}
