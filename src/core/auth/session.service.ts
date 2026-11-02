import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Session, SessionAudience, UserRole } from '../prisma/types';
import { asVarchar } from '../prisma/types';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';
import type { TxContext } from '../prisma/db';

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
 * A timestamp column takes the branded PostgreSQL text Prisma 8 emits, not a
 * `Date`; `toISOString` is the same instant the old `Date` carried.
 */
const asTimestamp = (value: Date): Session['issuedAt'] => value.toISOString() as Session['issuedAt'];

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
    transaction?: TxContext,
  ): Promise<string> {
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const now = Date.now();
    const { absoluteMs, idleMs } = this.lifetime(audience);

    await (transaction?.orm ?? this.prisma.orm).public.Sessions.create({
      userId,
      audience,
      tokenHash: asVarchar<64>(hashToken(token)),
      expiresAt: asTimestamp(new Date(now + absoluteMs)),
      idleExpiresAt: asTimestamp(new Date(now + idleMs)),
      ip: meta.ip === undefined ? null : asVarchar<45>(meta.ip),
      userAgent:
        meta.userAgent === undefined ? null : asVarchar<512>(meta.userAgent.slice(0, 512)),
      rotatedFromId: rotatedFromId ?? null,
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
    const session = await this.prisma.orm.public.Sessions
      .where((row) => row.tokenHash.eq(asVarchar<64>(hashToken(token))))
      .include('user', (branch) => branch.select('id', 'role', 'status'))
      .first();

    if (!session) return null;
    if (session.audience !== audience) return null;
    if (session.revokedAt !== null) return null;

    const now = new Date();
    if (new Date(session.expiresAt) <= now || new Date(session.idleExpiresAt) <= now) return null;
    if (!session.user || session.user.status !== 'ACTIVE') return null;

    // Sliding idle window: a request within the window extends it, bounded by
    // the absolute expiry.
    const { idleMs } = this.lifetime(audience);
    const nextIdle = new Date(Math.min(now.getTime() + idleMs, new Date(session.expiresAt).getTime()));
    if (nextIdle.getTime() - new Date(session.idleExpiresAt).getTime() > 60_000) {
      await this.prisma.orm.public.Sessions.where((row) => row.id.eq(session.id)).update({
        lastSeenAt: asTimestamp(now),
        idleExpiresAt: asTimestamp(nextIdle),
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
    await this.prisma.orm.public.Sessions
      .where((row) => row.id.eq(sessionId))
      .where((row) => row.revokedAt.isNull())
      .updateAll({ revokedAt: asTimestamp(new Date()), revokedReason: asVarchar<64>(reason) });
  }

  async revokeAllForUser(userId: string, reason: string, exceptSessionId?: string): Promise<void> {
    const active = this.prisma.orm.public.Sessions
      .where((row) => row.userId.eq(userId))
      .where((row) => row.revokedAt.isNull());
    const scoped = exceptSessionId ? active.where((row) => row.id.neq(exceptSessionId)) : active;
    await scoped.updateAll({
      revokedAt: asTimestamp(new Date()),
      revokedReason: asVarchar<64>(reason),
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
