import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { Audience, CurrentUser, Roles } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { resolvePage, type Page } from '../../core/http/pagination';
import { MembersService } from '../members/members.service';
import { AttendanceService, type AttendanceActor } from './attendance.service';
import { AttendanceQuery, CheckInDto, CheckOutDto, UpdateAttendanceDto } from './dto/attendance.dto';
import type { AdminAttendanceView, AttendanceView } from './views';

function actorFrom(user: SessionUser, req: Request): AttendanceActor {
  return {
    userId: user.userId,
    role: 'ADMIN',
    ip: req.ip ?? undefined,
    userAgent: req.headers['user-agent'] ?? undefined,
  };
}

/**
 * The floor.
 *
 * §1135 gives the desk check in/out as a RECEPTIONIST operation. This build has
 * one admin role by decision, so the endpoint is ADMIN — the narrowing is
 * recorded rather than lost.
 */
@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin/attendance')
export class AdminAttendanceController {
  constructor(private readonly attendance: AttendanceService) {}

  /** `?currentlyInside=true` is the filter the desk and the dashboard both use. */
  @Get()
  async list(@Query() query: AttendanceQuery): Promise<Page<AdminAttendanceView>> {
    const { page, pageSize, skip } = resolvePage({ ...query, ...(query.history ? { pageSize: 10 } : {}) });
    return this.attendance.listAdmin({
      page,
      pageSize,
      skip,
      ...(query.currentlyInside === undefined ? {} : { currentlyInside: query.currentlyInside }),
      ...(query.memberId ? { memberId: query.memberId } : {}),
      ...(query.planId ? { planId: query.planId } : {}),
      ...(query.subscriptionId ? { subscriptionId: query.subscriptionId } : {}),
      ...(query.history ? { history: query.history } : {}),
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
      ...(query.q ? { q: query.q } : {}),
    });
  }

  /**
   * Member, optional key, optional class — one transaction.
   *
   * A taken key fails the whole request, so there is never a visit without the
   * key it promised.
   */
  @Post('check-in')
  @HttpCode(HttpStatus.CREATED)
  async checkIn(
    @Body() body: CheckInDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminAttendanceView> {
    return this.attendance.checkIn(body, actorFrom(user, req));
  }

  /**
   * Closes the visit and releases its key.
   *
   * Reception may correct the time backward, but never before check-in.
   */
  @Post(':id/check-out')
  @HttpCode(HttpStatus.OK)
  async checkOut(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CheckOutDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminAttendanceView> {
    return this.attendance.checkOut(id, body, actorFrom(user, req));
  }

  @Patch(':id')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateAttendanceDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminAttendanceView> {
    return this.attendance.update(id, body, actorFrom(user, req));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.attendance.delete(id, actorFrom(user, req));
  }
}

/**
 * The member's own visits.
 *
 * The member is resolved from the session throughout, as everywhere else on
 * `/me` — there is no member id in the request to tamper with.
 */
@Controller('me/attendance')
export class MyAttendanceController {
  constructor(
    private readonly attendance: AttendanceService,
    private readonly members: MembersService,
  ) {}

  @Get()
  async list(
    @Query() query: AttendanceQuery,
    @CurrentUser() user: SessionUser,
  ): Promise<Page<AttendanceView>> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    const { page, pageSize, skip } = resolvePage(query);
    return this.attendance.listForMember(memberId, { page, pageSize, skip });
  }
}
