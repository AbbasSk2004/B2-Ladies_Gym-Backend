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
import { ClassesService, type ClassActor } from './classes.service';
import {
  AdminAddEnrollmentDto,
  AdminEnrollmentQueryDto,
  CreateClassDto,
  SetClassStatusDto,
  UpdateClassDto,
} from './dto/class.dto';
import { EnrollmentsService, type EnrollmentActor } from './enrollments.service';
import type {
  AdminEnrollmentDetailView,
  AdminEnrollmentView,
  ClassSessionView,
} from './views';

function actorFrom(user: SessionUser, req: Request): ClassActor & EnrollmentActor {
  return {
    userId: user.userId,
    role: 'ADMIN',
    ip: req.ip ?? undefined,
    userAgent: req.headers['user-agent'] ?? undefined,
  };
}

@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin/classes')
export class AdminClassesController {
  constructor(
    private readonly classes: ClassesService,
    private readonly enrollments: EnrollmentsService,
  ) {}

  @Get()
  async list(@Query() query: PaginationQuery): Promise<Page<ClassSessionView>> {
    const { page, pageSize, skip } = resolvePage(query);
    return this.classes.listAdmin({ page, pageSize, skip });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body() body: CreateClassDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<ClassSessionView> {
    return this.classes.create(body, actorFrom(user, req));
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<ClassSessionView> {
    return this.classes.getAdmin(id);
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateClassDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<ClassSessionView> {
    return this.classes.update(id, body, actorFrom(user, req));
  }

  /**
   * The coach's decision.
   *
   * A separate endpoint from `PATCH` on purpose: §38 requires that only an admin
   * confirms, cancels or completes a class, and keeping the transition on its own
   * route means it cannot happen as a side effect of editing a title.
   */
  @Post(':id/status')
  @HttpCode(HttpStatus.OK)
  async setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetClassStatusDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<ClassSessionView> {
    return this.classes.setStatus(id, body.status, actorFrom(user, req));
  }

  @Get(':id/enrollments')
  async listEnrollments(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminEnrollmentView[]> {
    return this.enrollments.listForSession(id);
  }

  /** The desk puts a member in a class. Same capacity rules as the member path. */
  @Post(':id/enrollments')
  @HttpCode(HttpStatus.CREATED)
  async addEnrollment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: AdminAddEnrollmentDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminEnrollmentDetailView> {
    return this.enrollments.addByAdmin(id, body.memberId, body.method ?? null, actorFrom(user, req));
  }
}

@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin/enrollments')
export class AdminEnrollmentsController {
  constructor(private readonly enrollments: EnrollmentsService) {}

  /**
   * Every place, newest first.
   *
   * The admin aggregate needs the whole set across classes — a member's detail
   * screen counts her classes, and a payment links back to its place — so this
   * exists alongside the per-class route rather than replacing it.
   */
  @Get()
  async list(@Query() query: AdminEnrollmentQueryDto): Promise<Page<AdminEnrollmentView>> {
    const { page, pageSize, skip } = resolvePage(query);
    return this.enrollments.listAll({
      page,
      pageSize,
      skip,
      ...(query.sessionId ? { sessionId: query.sessionId } : {}),
      ...(query.memberId ? { memberId: query.memberId } : {}),
    });
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<AdminEnrollmentDetailView> {
    return this.enrollments.getForAdmin(id);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    await this.enrollments.cancelByAdmin(id, actorFrom(user, req));
  }
}
