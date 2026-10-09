import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Audience, CurrentUser, Roles } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { UpdateAdminProfileDto } from './dto/auth.dto';
import { IdentityService, type AdminProfileView } from './identity.service';

/**
 * The administrator's own account.
 *
 * Separate from `admin/auth` because it is not authentication, and separate from
 * the member's `/me/profile` because it is a different audience: the global
 * guards read a different cookie for each, so an admin session presented to the
 * member route fails and vice versa.
 *
 * There is one administrative account in this deployment and no staff
 * management. This screen exists so its name, email and phone can be corrected
 * — not so accounts can be created. There is no admin signup endpoint, by
 * design, and this does not add one.
 */
@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin/profile')
export class AdminProfileController {
  constructor(private readonly identity: IdentityService) {}

  @Get()
  async get(@CurrentUser() user: SessionUser): Promise<AdminProfileView> {
    return this.identity.getAdminProfile(user.userId);
  }

  /**
   * A correction to the administrator's own details.
   *
   * The administrator id comes from the session and is never accepted from the
   * body: an account may edit itself, and no endpoint lets it edit another.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  async update(
    @Body() body: UpdateAdminProfileDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminProfileView> {
    return this.identity.updateAdminProfile(user.userId, body, {
      ip: req.ip ?? undefined,
      userAgent: req.headers['user-agent'] ?? undefined,
    });
  }
}
