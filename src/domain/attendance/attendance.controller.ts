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
import { resolvePage, type Page } from '../../core/http/pagination';
import { MembersService } from '../members/members.service';
import { AttendanceService, type AttendanceActor } from './attendance.service';
import { AttendanceQuery, CheckInDto, CheckOutDto } from './dto/attendance.dto';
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
    const { page, pageSize, skip } = resolvePage(query);
    return this.attendance.listAdmin({
      page,
      pageSize,
      skip,
      ...(query.currentlyInside === undefined ? {} : { currentlyInside: query.currentlyInside }),
      ...(query.memberId ? { memberId: query.memberId } : {}),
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
   * `force` marks a check-out the desk performed without the member present. It
   * is a column, not a suffix on a label, so "how many visits did we close
   * administratively" is a query rather than a string match.
   */
  @Post(':id/check-out')
  @HttpCode(HttpStatus.OK)
  async checkOut(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CheckOutDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminAttendanceView> {
    return this.attendance.checkOut(id, { force: body.force ?? false }, actorFrom(user, req));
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
