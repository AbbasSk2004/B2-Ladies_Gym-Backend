import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { Audience, CurrentUser, Roles } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { PaginationQuery, resolvePage, type Page } from '../../core/http/pagination';
import { AssignLockerDto, CreateLockerDto, LockersQuery, SetLockerStateDto, UpdateLockerDto } from './dto/locker.dto';
import { LockersService, type LockerActor } from './lockers.service';
import type { LockerAssignmentView, LockerView } from './views';

function actorFrom(user: SessionUser, req: Request): LockerActor {
  return {
    userId: user.userId,
    role: 'ADMIN',
    ip: req.ip ?? undefined,
    userAgent: req.headers['user-agent'] ?? undefined,
  };
}

/**
 * The locker board.
 *
 * §1135 splits these between RECEPTIONIST (assign, release) and OWNER (add,
 * relabel, withdraw). This build has one admin role by decision, so both collapse
 * to ADMIN — the distinction is recorded here rather than lost.
 */
@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin/lockers')
export class AdminLockersController {
  constructor(private readonly lockers: LockersService) {}

  /** The filtered board; selectors can walk every page for the complete set. */
  @Get()
  async board(@Query() query: LockersQuery): Promise<Page<LockerView>> {
    return this.lockers.board(query);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body() body: CreateLockerDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<LockerView> {
    return this.lockers.create(body, actorFrom(user, req));
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<LockerView> {
    return this.lockers.getBoardKey(id);
  }

  /** The history the frontend could not keep: every holder this key has had. */
  @Get(':id/assignments')
  async assignments(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PaginationQuery,
  ): Promise<Page<LockerAssignmentView>> {
    const { page, pageSize, skip } = resolvePage(query);
    return this.lockers.history(id, { page, pageSize, skip });
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateLockerDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<LockerView> {
    return this.lockers.update(id, body, actorFrom(user, req));
  }

  /**
   * Withdraw or restore. Not a generic status setter: `IN_USE` cannot be asked
   * for, because it is not a state — it is what an open assignment means.
   */
  @Patch(':id/state')
  @HttpCode(HttpStatus.OK)
  async setState(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetLockerStateDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<LockerView> {
    return this.lockers.setState(id, body.state, actorFrom(user, req));
  }

  /** 409 `LOCKER_NOT_AVAILABLE` on a key that is already out. */
  @Post(':id/assign')
  @HttpCode(HttpStatus.OK)
  async assign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: AssignLockerDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<LockerView> {
    return this.lockers.assign(id, body, actorFrom(user, req));
  }

  @Post(':id/release')
  @HttpCode(HttpStatus.OK)
  async release(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<LockerView> {
    return this.lockers.release(id, actorFrom(user, req));
  }
}
