import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { authenticator } from 'otplib';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { MailService } from '../../core/mail/mail.service';
import { hashPassword, needsRehash, verifyPassword } from '../../core/auth/password';
import { PrismaService } from '../../core/prisma/prisma.service';
import { classifyContact, normalizeEmail, normalizePhone } from '../../core/util/normalize';
import type {
  ConfirmPasswordResetDto,
  SignInDto,
  SignUpDto,
  UpdateAdminProfileDto,
  UpdateProfileDto,
} from './dto/auth.dto';
import type { AdminProfileView, MemberProfileView, SessionView } from './views';
export type { AdminProfileView };

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
}

interface AuthedUser {
  id: string;
  role: 'ADMIN' | 'MEMBER';
}

const RESET_CODE_DIGITS = 6;

function hashResetCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

function toDateOnly(value: Date | null): string | null {
  return value === null ? null : value.toISOString().slice(0, 10);
}

@Injectable()
export class IdentityService {
  private readonly logger = new Logger(IdentityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /* ------------------------------------------------------------------ */
  /* Sign up                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * Creates a member account.
   *
   * Auto-links to a desk-created member record when the phone matches. See the
   * README: this is an accepted risk for members who have never signed up, and
   * the link is audited and reversible so the desk can correct a bad claim.
   */
  async signUp(input: SignUpDto, meta: RequestMeta): Promise<AuthedUser> {
    if (input.password !== input.confirmPassword) {
      throw errors.validation({ confirmPassword: ['passwordMismatch'] });
    }

    const phoneNormalized = normalizePhone(input.phone);
    if (phoneNormalized === null) {
      throw errors.validation({ phone: ['isPhone'] });
    }

    const { hash, params } = await hashPassword(input.password, this.argonParams());

    const result = await this.prisma.runInTransaction(async (tx) => {
      const existing = await tx.user.findUnique({
        where: { phoneNormalized },
        include: { credential: { select: { userId: true } }, member: { select: { id: true } } },
      });

      if (existing) {
        // Already has a login, or the phone belongs to a non-member account.
        // Both answer identically so the response says nothing about who exists.
        if (existing.credential || existing.role !== 'MEMBER') {
          throw new AppError(ErrorCode.PHONE_ALREADY_USED);
        }

        // Linked (not created): the desk already registered this member.
        const user = await tx.user.update({
          where: { id: existing.id },
          data: {
            firstName: input.firstName,
            fatherName: input.fatherName,
            familyName: input.familyName,
            email: null,
          },
        });

        await tx.credential.create({
          data: {
            userId: user.id,
            passwordHash: hash,
            params: params as unknown as object,
            passwordChangedAt: new Date(),
          },
        });

        // A desk-created member normally has a profile already; create one only
        // if the record predates it, so we never end up with two.
        if (!existing.member) {
          await tx.member.create({ data: { userId: user.id } });
        }

        await this.audit.record(
          {
            action: 'MEMBER_ACCOUNT_LINKED',
            entity: 'MEMBER',
            entityId: existing.id,
            subject: `${input.firstName} ${input.familyName}`,
            actorId: user.id,
            actorRole: 'MEMBER',
            ip: meta.ip ?? null,
            userAgent: meta.userAgent ?? null,
          },
          tx,
        );

        return { id: user.id, role: 'MEMBER' as const };
      }

      const user = await tx.user.create({
        data: {
          role: 'MEMBER',
          firstName: input.firstName,
          fatherName: input.fatherName,
          familyName: input.familyName,
          phone: input.phone.trim(),
          phoneNormalized,
          email: null,
        },
      });

      await tx.member.create({ data: { userId: user.id } });
      await tx.credential.create({
        data: {
          userId: user.id,
          passwordHash: hash,
          params: params as unknown as object,
          passwordChangedAt: new Date(),
        },
      });

      await this.audit.record(
        {
          action: 'MEMBER_CREATED',
          entity: 'MEMBER',
          entityId: user.id,
          subject: `${input.firstName} ${input.familyName}`,
          actorId: user.id,
          actorRole: 'MEMBER',
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        },
        tx,
      );

      return { id: user.id, role: 'MEMBER' as const };
    });

    return result;
  }

  /* ------------------------------------------------------------------ */
  /* Sign in                                                             */
  /* ------------------------------------------------------------------ */

  async signIn(input: SignInDto, meta: RequestMeta): Promise<AuthedUser> {
    const contact = classifyContact(input.identifier);
    // Always run a hash comparison, even with no account, so the response time
    // does not reveal whether the identifier exists.
    if (contact === null) {
      await verifyPassword(
        '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHR2YWx1ZQ$0000000000000000000000000000000000000000000',
        input.password,
      );
      throw errors.invalidCredentials();
    }

    const user = await this.prisma.user.findFirst({
      where:
        contact.kind === 'phone'
          ? { phoneNormalized: contact.value }
          : { emailNormalized: contact.value },
      include: { credential: true },
    });

    if (!user?.credential) {
      await verifyPassword(
        '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHR2YWx1ZQ$0000000000000000000000000000000000000000000',
        input.password,
      );
      throw errors.invalidCredentials();
    }

    const ok = await verifyPassword(user.credential.passwordHash, input.password);
    if (!ok) {
      await this.audit.record({
        action: 'LOGIN_FAILED',
        entity: 'SECURITY',
        entityId: user.id,
        actorLabel: input.identifier.slice(0, 254),
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
      throw errors.invalidCredentials();
    }

    if (user.status !== 'ACTIVE') throw errors.suspended();

    // Opportunistic upgrade when the hashing parameters have been raised.
    if (needsRehash(user.credential.passwordHash, this.argonParams())) {
      const rehashed = await hashPassword(input.password, this.argonParams());
      await this.prisma.credential.update({
        where: { userId: user.id },
        data: { passwordHash: rehashed.hash, params: rehashed.params as unknown as object },
      });
    }

    await this.audit.record({
      action: 'SIGN_IN',
      entity: 'SESSION',
      entityId: user.id,
      actorId: user.id,
      actorRole: user.role,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });

    return { id: user.id, role: user.role };
  }

  /**
   * Admin sign-in. Email only, plus TOTP when the account has a secret.
   * The admin account has no signup endpoint and is created by the seed.
   */
  async adminSignIn(email: string, password: string, totp: string | undefined, meta: RequestMeta): Promise<AuthedUser> {
    const emailNormalized = normalizeEmail(email);
    const user = await this.prisma.user.findFirst({
      where: { emailNormalized },
      include: { credential: true },
    });

    if (!user?.credential || user.role !== 'ADMIN') {
      await verifyPassword(
        '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHR2YWx1ZQ$0000000000000000000000000000000000000000000',
        password,
      );
      throw errors.invalidCredentials();
    }

    const ok = await verifyPassword(user.credential.passwordHash, password);
    if (!ok) {
      await this.audit.record({
        action: 'LOGIN_FAILED',
        entity: 'SECURITY',
        entityId: user.id,
        actorLabel: emailNormalized,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
      throw errors.invalidCredentials();
    }

    if (user.status !== 'ACTIVE') throw errors.suspended();

    const secret = process.env.ADMIN_TOTP_SECRET?.trim();
    if (secret) {
      if (!totp) {
        throw new AppError(ErrorCode.FORBIDDEN, {
          message: 'Second factor required',
          context: { reason: 'totp_required' },
        });
      }
      if (!authenticator.check(totp, secret)) {
        await this.audit.record({
          action: 'LOGIN_FAILED',
          entity: 'SECURITY',
          entityId: user.id,
          actorLabel: emailNormalized,
          metadata: { reason: 'totp' },
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        });
        throw errors.invalidCredentials();
      }
    }

    await this.audit.record({
      action: 'SIGN_IN',
      entity: 'SESSION',
      entityId: user.id,
      actorId: user.id,
      actorRole: 'ADMIN',
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });

    return { id: user.id, role: 'ADMIN' };
  }

  async signOut(sessionId: string, userId: string, role: 'ADMIN' | 'MEMBER', meta: RequestMeta): Promise<void> {
    await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'SIGNOUT' },
    });
    await this.audit.record({
      action: 'SIGN_OUT',
      entity: 'SESSION',
      entityId: userId,
      actorId: userId,
      actorRole: role,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  /* ------------------------------------------------------------------ */
  /* Password reset (email OTP)                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Always answers the same way, whether or not the account exists and whether
   * or not it has an email. Nothing is sent when there is no email on file.
   */
  async requestPasswordReset(identifier: string, meta: RequestMeta): Promise<void> {
    const contact = classifyContact(identifier);
    if (contact === null) return;

    const user = await this.prisma.user.findFirst({
      where:
        contact.kind === 'phone'
          ? { phoneNormalized: contact.value }
          : { emailNormalized: contact.value },
      select: { id: true, email: true, status: true },
    });

    if (!user || user.status !== 'ACTIVE' || !user.email) return;

    const code = Array.from({ length: RESET_CODE_DIGITS }, () => randomInt(0, 10)).join('');

    await this.prisma.$transaction([
      // One live code at a time: any previous unconsumed code is invalidated.
      this.prisma.passwordResetCode.updateMany({
        where: { userId: user.id, consumedAt: null },
        data: { consumedAt: new Date() },
      }),
      this.prisma.passwordResetCode.create({
        data: {
          userId: user.id,
          codeHash: hashResetCode(code),
          expiresAt: new Date(Date.now() + this.config.reset.codeTtlMs),
          requestedIp: meta.ip ?? null,
        },
      }),
    ]);

    await this.mail.sendPasswordResetCode(user.email, code);

    await this.audit.record({
      action: 'PASSWORD_RESET_REQUESTED',
      entity: 'SECURITY',
      entityId: user.id,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  async confirmPasswordReset(input: ConfirmPasswordResetDto, meta: RequestMeta): Promise<void> {
    const contact = classifyContact(input.identifier);
    if (contact === null) throw new AppError(ErrorCode.RESET_CODE_INVALID);

    const user = await this.prisma.user.findFirst({
      where:
        contact.kind === 'phone'
          ? { phoneNormalized: contact.value }
          : { emailNormalized: contact.value },
      select: { id: true },
    });
    if (!user) throw new AppError(ErrorCode.RESET_CODE_INVALID);

    const record = await this.prisma.passwordResetCode.findFirst({
      where: { userId: user.id, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!record) throw new AppError(ErrorCode.RESET_CODE_INVALID);
    if (record.expiresAt <= new Date()) throw new AppError(ErrorCode.RESET_CODE_INVALID);

    if (record.attempts >= this.config.reset.maxAttempts) {
      throw new AppError(ErrorCode.RESET_CODE_INVALID);
    }

    const provided = Buffer.from(hashResetCode(input.code), 'hex');
    const expected = Buffer.from(record.codeHash, 'hex');
    const matches =
      provided.length === expected.length && timingSafeEqual(provided, expected);

    if (!matches) {
      await this.prisma.passwordResetCode.update({
        where: { id: record.id },
        data: { attempts: { increment: 1 } },
      });
      throw new AppError(ErrorCode.RESET_CODE_INVALID);
    }

    const { hash, params } = await hashPassword(input.newPassword, this.argonParams());

    await this.prisma.runInTransaction(async (tx) => {
      await tx.credential.update({
        where: { userId: user.id },
        data: {
          passwordHash: hash,
          params: params as unknown as object,
          passwordChangedAt: new Date(),
          mustChangePassword: false,
        },
      });
      await tx.passwordResetCode.update({
        where: { id: record.id },
        data: { consumedAt: new Date() },
      });
      // Every existing session is invalid after a reset.
      await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'PASSWORD_RESET' },
      });
      await this.audit.record(
        {
          action: 'PASSWORD_RESET_COMPLETED',
          entity: 'SECURITY',
          entityId: user.id,
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        },
        tx,
      );
    });
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    sessionId: string,
    meta: RequestMeta,
  ): Promise<void> {
    const credential = await this.prisma.credential.findUnique({ where: { userId } });
    if (!credential) throw errors.notFound('credential');

    const ok = await verifyPassword(credential.passwordHash, currentPassword);
    if (!ok) throw errors.invalidCredentials();

    const { hash, params } = await hashPassword(newPassword, this.argonParams());

    await this.prisma.runInTransaction(async (tx) => {
      await tx.credential.update({
        where: { userId },
        data: {
          passwordHash: hash,
          params: params as unknown as object,
          passwordChangedAt: new Date(),
        },
      });
      // Keep the current device signed in; every other session is dropped.
      await tx.session.updateMany({
        where: { userId, revokedAt: null, id: { not: sessionId } },
        data: { revokedAt: new Date(), revokedReason: 'PASSWORD_CHANGED' },
      });
      await this.audit.record(
        {
          action: 'PASSWORD_CHANGED',
          entity: 'SECURITY',
          entityId: userId,
          actorId: userId,
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        },
        tx,
      );
    });
  }

  /* ------------------------------------------------------------------ */
  /* Profile                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * The administrator's own account.
   *
   * `lastLoginAt` is read from the most recent session rather than stored on the
   * user: a session row already records when it was issued, and a second column
   * holding the same fact is a second column that can disagree with it.
   */
  async getAdminProfile(userId: string): Promise<AdminProfileView> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { sessions: { orderBy: { issuedAt: 'desc' }, take: 1, select: { issuedAt: true } } },
    });
    if (!user) throw errors.notFound('user');
    if (user.role !== 'ADMIN') throw new AppError(ErrorCode.FORBIDDEN);

    return {
      id: user.id,
      role: user.role,
      name: user.displayName ?? [user.firstName, user.fatherName, user.familyName].filter(Boolean).join(' '),
      email: user.email,
      phone: user.phone,
      createdAt: user.createdAt.toISOString(),
      lastLoginAt: user.sessions[0]?.issuedAt.toISOString() ?? null,
    };
  }

  /**
   * A correction to the administrator's own details.
   *
   * The name goes to `display_name` and leaves the three name parts alone — see
   * the note on `UpdateAdminProfileDto`. A phone change is an identity change,
   * so it is normalised, refused if another account holds it, and written to
   * both columns together.
   */
  async updateAdminProfile(
    userId: string,
    input: UpdateAdminProfileDto,
    meta: RequestMeta,
  ): Promise<AdminProfileView> {
    const data: Record<string, unknown> = {};

    if (input.name !== undefined) data['displayName'] = input.name;

    if (input.email !== undefined) {
      const emailNormalized = normalizeEmail(input.email);
      const clash = await this.prisma.user.findFirst({
        where: { emailNormalized, id: { not: userId } },
        select: { id: true },
      });
      if (clash) throw new AppError(ErrorCode.EMAIL_ALREADY_USED);
      data['email'] = input.email.trim();
      data['emailNormalized'] = emailNormalized;
    }

    if (input.phone !== undefined) {
      const phoneNormalized = normalizePhone(input.phone);
      if (phoneNormalized === null) throw errors.validation({ phone: ['isPhone'] });

      const clash = await this.prisma.user.findFirst({
        where: { phoneNormalized, id: { not: userId } },
        select: { id: true },
      });
      if (clash) throw new AppError(ErrorCode.PHONE_ALREADY_USED);

      data['phone'] = input.phone.trim();
      data['phoneNormalized'] = phoneNormalized;
    }

    if (Object.keys(data).length > 0) {
      await this.prisma.runInTransaction(async (tx) => {
        await tx.user.update({ where: { id: userId }, data });
        await this.audit.record(
          {
            action: 'PROFILE_UPDATED',
            entity: 'PROFILE',
            entityId: userId,
            actorId: userId,
            actorRole: 'ADMIN',
            ip: meta.ip ?? null,
            userAgent: meta.userAgent ?? null,
          },
          tx,
        );
      });
    }

    return this.getAdminProfile(userId);
  }

  async getProfile(userId: string): Promise<MemberProfileView> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { member: true },
    });
    if (!user) throw errors.notFound('user');
    return this.toProfileView(user);
  }

  async updateProfile(userId: string, input: UpdateProfileDto, meta: RequestMeta): Promise<MemberProfileView> {
    const data: Record<string, unknown> = {};
    if (input.firstName !== undefined) data['firstName'] = input.firstName;
    if (input.fatherName !== undefined) data['fatherName'] = input.fatherName;
    if (input.familyName !== undefined) data['familyName'] = input.familyName;

    if (input.email !== undefined) {
      const emailNormalized = normalizeEmail(input.email);
      const clash = await this.prisma.user.findFirst({
        where: { emailNormalized, id: { not: userId } },
        select: { id: true },
      });
      if (clash) throw new AppError(ErrorCode.EMAIL_ALREADY_USED);
      data['email'] = input.email.trim();
      data['emailNormalized'] = emailNormalized;
    }

    const memberData: Record<string, unknown> = {};
    if (input.birthDate !== undefined) memberData['birthDate'] = new Date(input.birthDate);
    if (input.goalWeightKg !== undefined) memberData['goalWeightKg'] = input.goalWeightKg;

    await this.prisma.runInTransaction(async (tx) => {
      if (Object.keys(data).length > 0) {
        await tx.user.update({ where: { id: userId }, data });
      }
      if (Object.keys(memberData).length > 0) {
        await tx.member.updateMany({ where: { userId }, data: memberData });
      }
      await this.audit.record(
        {
          action: 'PROFILE_UPDATED',
          entity: 'PROFILE',
          entityId: userId,
          actorId: userId,
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        },
        tx,
      );
    });

    return this.getProfile(userId);
  }

  /* ------------------------------------------------------------------ */
  /* Sessions                                                            */
  /* ------------------------------------------------------------------ */

  async listSessions(userId: string, currentSessionId: string): Promise<SessionView[]> {
    const sessions = await this.prisma.session.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastSeenAt: 'desc' },
      take: 50,
    });

    return sessions.map((session) => ({
      id: session.id,
      issuedAt: session.issuedAt.toISOString(),
      lastSeenAt: session.lastSeenAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
      ip: session.ip,
      userAgent: session.userAgent,
      current: session.id === currentSessionId,
    }));
  }

  /** Revoking a session that is not yours is a 404, not a 403. */
  async revokeSession(userId: string, sessionId: string, meta: RequestMeta): Promise<void> {
    const session = await this.prisma.session.findFirst({
      where: { id: sessionId, userId, revokedAt: null },
      select: { id: true },
    });
    if (!session) throw errors.notFound('session');

    await this.prisma.session.update({
      where: { id: sessionId },
      data: { revokedAt: new Date(), revokedReason: 'REVOKED_BY_USER' },
    });

    await this.audit.record({
      action: 'SESSION_REVOKED',
      entity: 'SESSION',
      entityId: userId,
      actorId: userId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  /* ------------------------------------------------------------------ */

  private argonParams() {
    return {
      memoryKib: this.config.argon2.memoryKib,
      timeCost: this.config.argon2.timeCost,
      parallelism: this.config.argon2.parallelism,
    };
  }

  private toProfileView(
    user: {
      id: string;
      role: 'ADMIN' | 'MEMBER';
      firstName: string;
      fatherName: string;
      familyName: string;
      email: string | null;
      phone: string;
      status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
      member: {
        id: string;
        memberSince: Date;
        birthDate: Date | null;
        birthYear: number | null;
        goalWeightKg: unknown;
      } | null;
    },
  ): MemberProfileView {
    return {
      id: user.id,
      role: user.role,
      firstName: user.firstName,
      fatherName: user.fatherName,
      familyName: user.familyName,
      email: user.email,
      phone: user.phone,
      status: user.status,
      member: user.member
        ? {
            id: user.member.id,
            memberSince: user.member.memberSince.toISOString(),
            birthDate: toDateOnly(user.member.birthDate),
            birthYear: user.member.birthYear,
            goalWeightKg:
              user.member.goalWeightKg === null || user.member.goalWeightKg === undefined
                ? null
                : String(user.member.goalWeightKg),
          }
        : null,
    };
  }
}
