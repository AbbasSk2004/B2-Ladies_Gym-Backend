import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { CurrentUser } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { resolvePage } from '../../core/http/pagination';
import { MembersService } from '../members/members.service';
import { NotificationsQuery } from './dto/notification.dto';
import { NotificationsService, type NotificationFeed } from './notifications.service';

/**
 * The member's notifications.
 *
 * Read-and-acknowledge only: nothing here creates a notice. Every notice in the
 * system is a side effect of something that actually happened — a class
 * confirmed, a payment settled, a membership expiring — and it is written in the
 * same transaction as that change. An endpoint that could push one would be a
 * second writer for a fact the domain services already own.
 *
 * The member is resolved from the session, so no route takes a member id.
 */
@Controller('me/notifications')
export class MyNotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly members: MembersService,
  ) {}

  @Get()
  async list(
    @Query() query: NotificationsQuery,
    @CurrentUser() user: SessionUser,
  ): Promise<NotificationFeed> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    const { page, pageSize, skip } = resolvePage(query);
    return this.notifications.listForMember(memberId, {
      page,
      pageSize,
      skip,
      ...(query.unreadOnly === undefined ? {} : { unreadOnly: query.unreadOnly }),
    });
  }

  /**
   * Marks one notice read. Idempotent — pressing it twice is one timestamp.
   */
  @Post(':id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markRead(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
  ): Promise<void> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    await this.notifications.markRead(memberId, id);
  }

  /**
   * Clears the badge.
   *
   * Answers with how many it changed rather than a bare 204: a client that shows
   * "3 marked read" needs the number, and it is the honest count of what the
   * statement actually touched.
   */
  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  async markAllRead(@CurrentUser() user: SessionUser): Promise<{ markedRead: number }> {
    const memberId = await this.members.requireMemberIdForUser(user.userId);
    return { markedRead: await this.notifications.markAllRead(memberId) };
  }
}
