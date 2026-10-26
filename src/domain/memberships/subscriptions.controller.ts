import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { Audience, CurrentUser, Roles } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { errors } from '../../core/errors/app-error';
import { resolvePage, type Page } from '../../core/http/pagination';
import { MembersService } from '../members/members.service';
import {
  AdminCreateMembershipDto,
  AdminSubscriptionQueryDto,
  RequestMembershipDto,
} from '../members/dto/member.dto';
import {
  MembershipsService,
  type AdminSubscriptionView,
  type SubscriptionView,
} from './memberships.service';

function actorFrom(user: SessionUser, req: Request) {
  return {
    userId: user.userId,
    role: user.role,
    ip: req.ip ?? undefined,
    userAgent: req.headers['user-agent'] ?? undefined,
  };
}

/**
 * Reads the client's `Idempotency-Key`, if it sent one.
 *
 * Optional rather than required. The frontend does not send one today, and a
 * duplicate membership request is already impossible for a member — the partial
 * unique index allows only one pending subscription per member. The key matters
 * for a client that retries a request it never saw the response to, so it is
 * honoured where present and absent everywhere else.
 *
 * Length is checked against the column (VARCHAR(64)) here, so an over-long key
 * is a clear 422 rather than a database error.
 */
function idempotencyKeyFrom(req: Request): string | null {
  const header = req.headers['idempotency-key'];
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return null;

  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 64) throw errors.validation({ idempotencyKey: ['maxLength'] });

  return trimmed;
}

/**
 * Member-facing membership endpoints.
 *
 * The member is resolved from the session — no endpoint accepts a member id.
 */
@Controller('me/subscriptions')
export class MySubscriptionsController {
  constructor(
    private readonly memberships: MembershipsService,
    private readonly members: MembersService,
  ) {}

  @Get()
  async list(@CurrentUser() user: SessionUser): Promise<SubscriptionView[]> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.memberships.listForMember(memberId);
  }

  @Get('current')
  async current(@CurrentUser() user: SessionUser): Promise<SubscriptionView | null> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.memberships.currentForMember(memberId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async request(
    @Body() body: RequestMembershipDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<SubscriptionView> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.memberships.request(
      memberId,
      body.planId,
      body.method,
      actorFrom(user, req),
      idempotencyKeyFrom(req),
      body.startTiming,
    );
  }
}

@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin')
export class AdminMembershipsController {
  constructor(
    private readonly memberships: MembershipsService,
    private readonly members: MembersService,
  ) {}

  /**
   * Every subscription, newest first.
   *
   * Paginated and filterable by status and member, because this is the one
   * collection that grows without bound — one row per period each member has
   * ever bought. The frontend's local store could hold the whole history; a
   * database that has been running for three years cannot hand it to a browser
   * in one response.
   */
  @Get('subscriptions')
  async list(@Query() query: AdminSubscriptionQueryDto): Promise<Page<AdminSubscriptionView>> {
    const { page, pageSize, skip } = resolvePage({ ...query, pageSize: query.pageSize ?? 10 });
    return this.memberships.listAll({
      page,
      pageSize,
      skip,
      ...(query.status ? { status: query.status } : {}),
      ...(query.memberId ? { memberId: query.memberId } : {}),
      ...(query.planId ? { planId: query.planId } : {}),
      ...(query.q ? { q: query.q } : {}),
    });
  }

  @Post('subscriptions')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body() body: AdminCreateMembershipDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<SubscriptionView> {
    await this.members.getById(body.memberId);
    return this.memberships.request(
      body.memberId,
      body.planId,
      body.method,
      actorFrom(user, req),
      idempotencyKeyFrom(req),
      body.startTiming,
    );
  }

  @Post('subscriptions/:id/approve')
  @HttpCode(HttpStatus.NO_CONTENT)
  async approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.memberships.approve(id, actorFrom(user, req));
  }

  @Post('subscriptions/:id/cancel')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.memberships.cancel(id, actorFrom(user, req));
  }

  /**
   * The desk was handed cash. Settles the payment and activates the membership
   * in one transaction, and 409s if it was already settled.
   */
  @Post('payments/:id/cash-confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmCash(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.memberships.confirmCash(id, actorFrom(user, req));
  }
}
