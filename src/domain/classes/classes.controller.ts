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
import { CurrentUser, Public } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import { PaginationQuery, resolvePage, type Page } from '../../core/http/pagination';
import { resolveReturnUrl } from '../../core/http/return-url';
import { MembersService } from '../members/members.service';
import { PAYMENT_PROVIDER, type PaymentProvider } from '../payments/payment-provider';
import { ClassesService } from './classes.service';
import { ChooseEnrollmentMethodDto, EnrollInClassDto } from './dto/class.dto';
import { EnrollmentsService, type EnrollmentActor } from './enrollments.service';
import type { ClassEligibilityView, ClassSessionView, MyEnrollmentView } from './views';

function actorFrom(user: SessionUser, req: Request): EnrollmentActor {
  return {
    userId: user.userId,
    role: user.role,
    ip: req.ip ?? undefined,
    userAgent: req.headers['user-agent'] ?? undefined,
  };
}

/**
 * The public class timetable.
 *
 * `@Public()` still resolves an existing session, so the route works for a
 * signed-out visitor and for a member alike. Drafts are excluded in the query,
 * not in the view — a draft session must not be reachable, let alone visible.
 */
@Public()
@Controller('classes')
export class PublicClassesController {
  constructor(private readonly classes: ClassesService) {}

  @Get()
  async list(@Query() query: PaginationQuery): Promise<Page<ClassSessionView>> {
    const { page, pageSize, skip } = resolvePage(query);
    return this.classes.listPublic({ page, pageSize, skip });
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<ClassSessionView> {
    return this.classes.getPublic(id);
  }
}

@Controller('me/classes')
export class MyClassesController {
  constructor(
    private readonly enrollments: EnrollmentsService,
    private readonly members: MembersService,
  ) {}

  /**
   * What this class would cost her, and whether she can take a place.
   *
   * A preview. The authoritative answer is the one `POST /me/enrollments`
   * returns, because only that one is computed under the session's lock.
   */
  @Get(':id/eligibility')
  async eligibility(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
  ): Promise<ClassEligibilityView> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.enrollments.eligibility(id, memberId);
  }
}

/**
 * Member enrollment operations.
 *
 * The member is resolved from the session throughout — no endpoint accepts a
 * member id, so there is no id to tamper with.
 */
@Controller('me/enrollments')
export class MyEnrollmentsController {
  constructor(
    private readonly enrollments: EnrollmentsService,
    private readonly members: MembersService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  @Get()
  async list(@CurrentUser() user: SessionUser): Promise<MyEnrollmentView[]> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.enrollments.listForMember(memberId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async request(
    @Body() body: EnrollInClassDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<MyEnrollmentView> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.enrollments.request(body.classSessionId, memberId, actorFrom(user, req));
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    await this.enrollments.cancel(id, memberId, actorFrom(user, req));
  }

  /**
   * Choose cash or online for a granted place.
   *
   * Cash leaves the place reserved and the money owed at the door — it is never
   * marked paid here. Online returns a redirect; the payment only settles on a
   * verified provider response, exactly as a membership payment does.
   */
  @Post(':id/method')
  @HttpCode(HttpStatus.OK)
  async chooseMethod(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ChooseEnrollmentMethodDto,
    @CurrentUser() user: SessionUser,
  ): Promise<{ paymentId: string; redirectUrl: string | null }> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);

    return this.enrollments.chooseMethod({
      enrollmentId: id,
      memberId,
      method: body.method,
      returnUrl: resolveReturnUrl(this.config, body.returnUrl),
      provider: this.provider,
    });
  }
}
