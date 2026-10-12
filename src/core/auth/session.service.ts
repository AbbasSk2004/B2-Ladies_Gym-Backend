import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import type { SessionAudience, UserRole } from '../../generated/prisma/client';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';

export interface SessionUser {
  userId: string;
  role: UserRole;
  audience: SessionAudience;
  sessionId: string;
}

export interface SessionMeta {
  ip?: string;
  userAgent?: string;
}

const TOKEN_BYTES = 32;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Opaque server-side sessions in HttpOnly cookies.
 *
 * The token is random and never stored — only its SHA-256 hash. A database read
 * therefore yields nothing usable, and revocation is a single UPDATE rather
 * than waiting for a token to expire.
 */
@Injectable()
export class SessionService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private lifetime(audience: SessionAudience): { absoluteMs: number; idleMs: number } {
    return audience === 'ADMIN' ? this.config.cookies.admin : this.config.cookies.member;
  }

  private cookieName(audience: SessionAudience): string {
    return audience === 'ADMIN' ? this.config.cookies.adminName : this.config.cookies.memberName;
  }

  async create(
    userId: string,
    audience: SessionAudience,
    meta: SessionMeta = {},
    rotatedFromId?: string,
  ): Promise<string> {
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const now = Date.now();
    const { absoluteMs, idleMs } = this.lifetime(audience);

    await this.prisma.session.create({
      data: {
        userId,
        audience,
        tokenHash: hashToken(token),
        expiresAt: new Date(now + absoluteMs),
        idleExpiresAt: new Date(now + idleMs),
        ip: meta.ip ?? null,
        userAgent: meta.userAgent?.slice(0, 512) ?? null,
        rotatedFromId: rotatedFromId ?? null,
      },
    });

    return token;
  }

  /**
   * Resolves a token to a session, or null.
   *
   * Returned null covers every failure the same way — unknown token, expired,
   * revoked, wrong audience — so a caller cannot accidentally leak which.
   */
  async verify(token: string, audience: SessionAudience): Promise<SessionUser | null> {
    const session = await this.prisma.session.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { select: { id: true, role: true, status: true } } },
    });

    if (!session) return null;
    if (session.audience !== audience) return null;
    if (session.revokedAt !== null) return null;

    const now = new Date();
    if (session.expiresAt <= now || session.idleExpiresAt <= now) return null;
    if (session.user.status !== 'ACTIVE') return null;

    // Sliding idle window: a request within the window extends it, bounded by
    // the absolute expiry.
    const { idleMs } = this.lifetime(audience);
    const nextIdle = new Date(Math.min(now.getTime() + idleMs, session.expiresAt.getTime()));
    if (nextIdle.getTime() - session.idleExpiresAt.getTime() > 60_000) {
      await this.prisma.session.update({
        where: { id: session.id },
        data: { lastSeenAt: now, idleExpiresAt: nextIdle },
      });
    }

    return {
      userId: session.userId,
      role: session.user.role,
      audience: session.audience,
      sessionId: session.id,
    };
  }

  async revoke(sessionId: string, reason: string): Promise<void> {
    await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  async revokeAllForUser(userId: string, reason: string, exceptSessionId?: string): Promise<void> {
    await this.prisma.session.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}),
      },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  /** Rotates a session: issues a new token and invalidates the old one. */
  async rotate(current: SessionUser, meta: SessionMeta = {}): Promise<string> {
    await this.revoke(current.sessionId, 'ROTATED');
    return this.create(current.userId, current.audience, meta, current.sessionId);
  }

  /* ---- cookie plumbing ---- */

  readToken(req: Request, audience: SessionAudience): string | null {
    const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
    return cookies?.[this.cookieName(audience)] ?? null;
  }

  setCookie(res: Response, audience: SessionAudience, token: string): void {
    const { absoluteMs } = this.lifetime(audience);
    res.cookie(this.cookieName(audience), token, {
      httpOnly: true,
      secure: this.config.cookies.secure,
      sameSite: this.config.cookies.sameSite,
      path: '/',
      maxAge: absoluteMs,
    });
  }

  clearCookie(res: Response, audience: SessionAudience): void {
    res.clearCookie(this.cookieName(audience), {
      httpOnly: true,
      secure: this.config.cookies.secure,
      sameSite: this.config.cookies.sameSite,
      path: '/',
    });
  }
}
