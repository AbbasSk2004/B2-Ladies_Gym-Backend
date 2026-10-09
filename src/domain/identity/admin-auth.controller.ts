import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Audience, CurrentUser, Public } from '../../core/auth/auth.decorators';
import { SessionService, type SessionUser } from '../../core/auth/session.service';
import { IdentityService } from './identity.service';
import { AdminSignInDto } from './dto/auth.dto';

function meta(req: Request) {
  return { ip: req.ip ?? undefined, userAgent: req.headers['user-agent'] ?? undefined };
}

/**
 * The administrative account. There is no signup endpoint and no invitation
 * flow: the single admin is created by the seed from environment variables.
 */
@Controller('admin/auth')
@Audience('ADMIN')
export class AdminAuthController {
  constructor(
    private readonly identity: IdentityService,
    private readonly sessions: SessionService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: AdminSignInDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true }> {
    const user = await this.identity.adminSignIn(body.email, body.password, body.totp, meta(req));
    const token = await this.sessions.create(user.id, 'ADMIN', meta(req));
    this.sessions.setCookie(res, 'ADMIN', token);
    return { ok: true };
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.identity.signOut(user.sessionId, user.userId, user.role, meta(req));
    this.sessions.clearCookie(res, 'ADMIN');
  }
}
