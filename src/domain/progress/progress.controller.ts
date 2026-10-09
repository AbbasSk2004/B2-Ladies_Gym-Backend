import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { resolvePage, PaginationQuery, type Page } from '../../core/http/pagination';
import { MembersService } from '../members/members.service';
import { LogWeightEntryDto } from './dto/progress.dto';
import { ProgressService, type ProgressActor, type WeightEntryView } from './progress.service';

function actorFrom(user: SessionUser, req: Request): ProgressActor {
  return {
    userId: user.userId,
    ip: req.ip ?? undefined,
    userAgent: req.headers['user-agent'] ?? undefined,
  };
}

/**
 * The member's weigh-ins.
 *
 * The member is resolved from the session, so no route takes a member id. The
 * goal weight the progress screen draws against lives on her profile and is
 * updated through `PATCH /me/profile` — it is a property of the member, not of a
 * reading, and duplicating it here would give one fact two writers.
 */
@Controller('me/weight-entries')
export class MyProgressController {
  constructor(
    private readonly progress: ProgressService,
    private readonly members: MembersService,
  ) {}

  @Get()
  async list(
    @Query() query: PaginationQuery,
    @CurrentUser() user: SessionUser,
  ): Promise<Page<WeightEntryView>> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    const { page, pageSize, skip } = resolvePage(query);
    return this.progress.listForMember(memberId, { page, pageSize, skip });
  }

  /**
   * Logs a reading, or corrects the one already logged for that day.
   *
   * PUT rather than POST because the day is the identity: the second call for a
   * date replaces the first instead of adding to it.
   */
  @Put()
  @HttpCode(HttpStatus.OK)
  async log(
    @Body() body: LogWeightEntryDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<WeightEntryView> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.progress.log(memberId, body, actorFrom(user, req));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    await this.progress.remove(memberId, id, actorFrom(user, req));
  }
}
