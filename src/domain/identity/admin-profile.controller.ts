import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Audience, CurrentUser, Roles } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { errors } from '../../core/errors/app-error';
import { ChangeAdminPasswordDto, UpdateAdminProfileDto } from './dto/auth.dto';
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

  /**
   * The administrator's own password.
   *
   * Her id comes from the session, so this can only ever change the password of
   * whoever is signed in — and the current password is required, so possession
   * of a borrowed session is not on its own enough to lock the owner out.
   *
   * The heavy lifting — verifying the current password, hashing the new one,
   * keeping this device signed in and revoking every other session — is the
   * same code the member route uses. Only the confirmation step is added here,
   * and it is checked before anything is written.
   */
  @Post('password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(
    @Body() body: ChangeAdminPasswordDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<void> {
    if (body.newPassword !== body.confirmPassword) {
      throw errors.validation({ confirmPassword: ['passwordMismatch'] });
    }

    await this.identity.changePassword(
      user.userId,
      body.currentPassword,
      body.newPassword,
      user.sessionId,
      {
        ip: req.ip ?? undefined,
        userAgent: req.headers['user-agent'] ?? undefined,
      },
    );
  }
}
