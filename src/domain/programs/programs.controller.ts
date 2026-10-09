import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { MembersService } from '../members/members.service';
import { ExerciseDto, SetProgramNameDto, WorkoutDayDto } from './dto/program.dto';
import { ProgramsService, type ProgramActor } from './programs.service';

function actorFrom(user: SessionUser, req: Request): ProgramActor {
  return {
    userId: user.userId,
    ip: req.ip ?? undefined,
    userAgent: req.headers['user-agent'] ?? undefined,
  };
}

/**
 * The member's training programme.
 *
 * Every route here is `/me`, so the member is resolved from the session and no
 * request carries a member id to tamper with. Day and exercise ids *are* in the
 * path, and they are the part that has to be proven — each one is resolved
 * through the caller's own plan inside the service, so an id belonging to
 * somebody else is a 404 rather than an edit.
 *
 * Each write answers with the whole programme rather than the row it touched.
 * The screen renders the programme as one tree, and returning the tree after a
 * write is what makes the client's copy converge without a second round trip or
 * a client-side rebuild that can drift from the server's ordering.
 */
@Controller('me/program')
export class MyProgramController {
  constructor(
    private readonly programs: ProgramsService,
    private readonly members: MembersService,
  ) {}

  @Get()
  async get(@CurrentUser() user: SessionUser) {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.programs.getForMember(memberId);
  }

  /** Names the programme, creating it the first time. */
  @Post()
  @HttpCode(HttpStatus.OK)
  async setName(
    @Body() body: SetProgramNameDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ) {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.programs.setName(memberId, body.name, actorFrom(user, req));
  }

  @Post('days')
  @HttpCode(HttpStatus.CREATED)
  async addDay(
    @Body() body: WorkoutDayDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ) {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.programs.addDay(memberId, body, actorFrom(user, req));
  }

  @Patch('days/:id')
  @HttpCode(HttpStatus.OK)
  async updateDay(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: WorkoutDayDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ) {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.programs.updateDay(memberId, id, body, actorFrom(user, req));
  }

  @Delete('days/:id')
  @HttpCode(HttpStatus.OK)
  async removeDay(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ) {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.programs.removeDay(memberId, id, actorFrom(user, req));
  }

  @Post('days/:id/exercises')
  @HttpCode(HttpStatus.CREATED)
  async addExercise(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ExerciseDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ) {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.programs.addExercise(memberId, id, body, actorFrom(user, req));
  }

  @Patch('exercises/:id')
  @HttpCode(HttpStatus.OK)
  async updateExercise(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ExerciseDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ) {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.programs.updateExercise(memberId, id, body, actorFrom(user, req));
  }

  @Delete('exercises/:id')
  @HttpCode(HttpStatus.OK)
  async removeExercise(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ) {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return this.programs.removeExercise(memberId, id, actorFrom(user, req));
  }
}
