import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { SessionService, type SessionUser } from '../../core/auth/session.service';
import { CurrentUser, Public } from '../../core/auth/auth.decorators';
import { IdentityService } from './identity.service';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import {
  ChangePasswordDto,
  ConfirmPasswordResetDto,
  RequestPasswordResetDto,
  SignInDto,
  SignUpDto,
  SignupVerificationDto,
  WhatsAppPreferencesDto,
  UpdateProfileDto,
} from './dto/auth.dto';
import type { MemberProfileView, SessionView } from './views';

function meta(req: Request) {
  return { ip: req.ip ?? undefined, userAgent: req.headers['user-agent'] ?? undefined };
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly identity: IdentityService,
    private readonly sessions: SessionService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('signup')
  @HttpCode(HttpStatus.CREATED)
  async signUp(
    @Body() body: SignUpDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true } | Awaited<ReturnType<IdentityService['startWhatsAppSignup']>>> {
    if (this.config.whatsapp.signupVerificationEnabled) return this.identity.startWhatsAppSignup(body);
    const user = await this.identity.signUp(body, meta(req));
    const token = await this.sessions.create(user.id, 'MEMBER', meta(req));
    this.sessions.setCookie(res, 'MEMBER', token);
    return { ok: true };
  }

  @Public()
  @Throttle({ default: { limit: 40, ttl: 60_000 } })
  @Post('signup/verification')
  @HttpCode(HttpStatus.OK)
  async signupVerification(@Body() body: SignupVerificationDto, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<{ status: 'pending' | 'expired' | 'verified' }> {
    let token: string | undefined;
    const result = await this.identity.claimWhatsAppSignup(body.pollToken, async (userId, tx) => {
      token = await this.sessions.create(userId, 'MEMBER', meta(req), undefined, tx);
    });
    if (result.status === 'verified' && token) this.sessions.setCookie(res, 'MEMBER', token);
    return { status: result.status };
  }

  @Public()
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('signup/verification/resend')
  @HttpCode(HttpStatus.OK)
  resendSignupVerification(@Body() body: SignupVerificationDto) {
    return this.identity.resendWhatsAppSignup(body.pollToken);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: SignInDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true } | Extract<Awaited<ReturnType<IdentityService['signIn']>>, { status: 'verification_required' }>> {
    const user = await this.identity.signIn(body, meta(req));
    if ('status' in user) {
      this.sessions.clearCookie(res, 'MEMBER');
      return user;
    }
    const token = await this.sessions.create(user.id, 'MEMBER', meta(req));
    this.sessions.setCookie(res, 'MEMBER', token);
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
    this.sessions.clearCookie(res, 'MEMBER');
  }

  /** Revokes every session for this user, including the caller's. */
  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logoutAll(
    @CurrentUser() user: SessionUser,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.sessions.revokeAllForUser(user.userId, 'SIGNOUT_ALL');
    this.sessions.clearCookie(res, 'MEMBER');
  }

  /** Always 202, whether or not the account exists or has an email. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('password/reset-request')
  @HttpCode(HttpStatus.ACCEPTED)
  async requestReset(@Body() body: RequestPasswordResetDto, @Req() req: Request): Promise<{ ok: true }> {
    await this.identity.requestPasswordReset(body.identifier, meta(req));
    return { ok: true };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('password/reset-confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmReset(@Body() body: ConfirmPasswordResetDto, @Req() req: Request): Promise<void> {
    await this.identity.confirmPasswordReset(body, meta(req));
  }

  @Get('sessions')
  async listSessions(@CurrentUser() user: SessionUser): Promise<SessionView[]> {
    return this.identity.listSessions(user.userId, user.sessionId);
  }
}

@Controller('me')
export class MeController {
  constructor(
    private readonly identity: IdentityService,
    private readonly sessions: SessionService,
  ) {}

  @Get('whatsapp-preferences')
  whatsappPreferences(@CurrentUser() user: SessionUser) {
    return this.identity.whatsappPreferences(user.userId);
  }

  @Post('whatsapp-preferences')
  @HttpCode(HttpStatus.OK)
  updateWhatsAppPreferences(@CurrentUser() user: SessionUser, @Body() body: WhatsAppPreferencesDto, @Req() req: Request) {
    return this.identity.updateWhatsAppPreferences(user.userId, body, meta(req));
  }

  @Get()
  async get(@CurrentUser() user: SessionUser): Promise<MemberProfileView> {
    return this.identity.getProfile(user.userId);
  }

  @Post('password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(
    @CurrentUser() user: SessionUser,
    @Body() body: ChangePasswordDto,
    @Req() req: Request,
  ): Promise<void> {
    await this.identity.changePassword(
      user.userId,
      body.currentPassword,
      body.newPassword,
      user.sessionId,
      meta(req),
    );
  }

  @Get('profile')
  async profile(@CurrentUser() user: SessionUser): Promise<MemberProfileView> {
    return this.identity.getProfile(user.userId);
  }

  @Post('profile')
  async updateProfile(
    @CurrentUser() user: SessionUser,
    @Body() body: UpdateProfileDto,
    @Req() req: Request,
  ): Promise<MemberProfileView> {
    return this.identity.updateProfile(user.userId, body, meta(req));
  }
}
