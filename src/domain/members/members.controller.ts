import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Audience, CurrentUser, Roles } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { resolvePage, type Page } from '../../core/http/pagination';
import { PaginationQuery } from '../../core/http/pagination';
import { MembersService, type MemberDetailView, type MemberView } from './members.service';
import { CreateMemberDto, SetMemberStatusDto } from './dto/member.dto';

function actorFrom(user: SessionUser, req: Request) {
  return {
    userId: user.userId,
    role: user.role as 'ADMIN',
    ip: req.ip ?? undefined,
    userAgent: req.headers['user-agent'] ?? undefined,
  };
}

@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin/members')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  async list(@Query() query: PaginationQuery): Promise<Page<MemberView>> {
    const { page, pageSize, skip } = resolvePage(query);
    return this.members.list({ page, pageSize, skip, ...(query.q ? { q: query.q } : {}) });
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<MemberDetailView> {
    return this.members.getById(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body() body: CreateMemberDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<MemberView> {
    return this.members.create(body, actorFrom(user, req));
  }

  @Patch(':id/status')
  @HttpCode(HttpStatus.NO_CONTENT)
  async setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetMemberStatusDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.members.setStatus(id, body.status, actorFrom(user, req));
  }
}
