import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { MailService } from '../../core/mail/mail.service';
import { hashPassword, needsRehash, verifyPassword } from '../../core/auth/password';
import { PrismaService } from '../../core/prisma/prisma.service';
import type { TxContext } from '../../core/prisma/db';
import { asNumeric, asVarchar, type JsonValue, type Member, type User } from '../../core/prisma/types';
import { classifyContact, normalizeEmail, normalizePhone } from '../../core/util/normalize';
import { MemberAccountsService, type PreparedMemberAccount } from './member-accounts.service';
import { toIso } from '../../core/util/dates';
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

/**
 * A timestamp column takes the branded PostgreSQL text Prisma 8 emits, not a
 * `Date`; `toISOString` is the same instant the old `Date` carried.
 */
const asTimestamp = (value: Date): User['createdAt'] => value.toISOString() as User['createdAt'];

@Injectable()
export class IdentityService {
  private readonly logger = new Logger(IdentityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly accounts: MemberAccountsService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /* ------------------------------------------------------------------ */
  /* Sign up                                                             */
  /* ------------------------------------------------------------------ */

  async signUp(input: SignUpDto, meta: RequestMeta): Promise<AuthedUser> {
    const { user } = await this.accounts.create(input, undefined, meta);
    return { id: user.id, role: 'MEMBER' };
  }

  async startWhatsAppSignup(input: SignUpDto) {
    const connection = await this.prisma.runtime().query(this.prisma.raw.sql`
      SELECT display_phone FROM whatsapp_connections
      WHERE id = 'primary' AND coexistence AND expires_at > now()
    `.returnsRow({ display_phone: 'pg/text@1' }).build());
    const destination = connection[0] ? normalizePhone(connection[0].display_phone) : null;
    if (!this.config.whatsapp.appSecret || !destination) {
      throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, { message: 'WhatsApp verification is temporarily unavailable' });
    }
    const prepared = await this.accounts.prepare(input);
    await this.accounts.assertUnique(this.prisma.client, prepared.identity);
    const reference = `GYM-VERIFY-${randomBytes(12).toString('hex').toUpperCase()}`;
    const pollToken = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    await this.prisma.runtime().execute(this.prisma.raw.sql`
      INSERT INTO pending_signups(id, reference_hash, poll_hash, phone_normalized, prepared, expires_at)
      VALUES (${randomUUID()}::uuid, ${hashResetCode(reference)}, ${hashResetCode(pollToken)}, ${prepared.identity.phoneNormalized}, ${JSON.stringify(prepared)}::jsonb, ${expiresAt}::timestamptz)
    `.affectedCount().build());
    return { verification: { reference, pollToken, expiresAt,
      whatsappUrl: `https://wa.me/${destination.slice(1)}?text=${encodeURIComponent(reference)}` } };
  }

  /** Only signed, live incoming messages on the connected account reach this method. */
  async completeWhatsAppSignup(sender: string, body: string, onVerified?: (tx: TxContext) => Promise<unknown>): Promise<boolean> {
    const reference = body.trim().toUpperCase();
    const phone = normalizePhone(sender);
    if (!phone || !/^GYM-VERIFY-[A-F0-9]{24}$/.test(reference)) return false;
    return this.prisma.runInTransaction(async (tx) => {
      const records = await tx.query(this.prisma.raw.sql`
        SELECT id, prepared FROM pending_signups
        WHERE reference_hash = ${hashResetCode(reference)} AND phone_normalized = ${phone}
          AND consumed_at IS NULL AND expires_at > now()
        FOR UPDATE
      `.returnsRow({ id: 'pg/uuid@1', prepared: 'pg/jsonb@1' }).build());
      const pending = records[0];
      if (!pending) return false;
      const prepared = pending.prepared as unknown as PreparedMemberAccount;
      const { user } = await this.accounts.createPrepared(prepared, tx);
      await onVerified?.(tx);
      await tx.execute(this.prisma.raw.sql`
        UPDATE pending_signups SET user_id = ${user.id}::uuid, consumed_at = now(), prepared = '{}'::jsonb
        WHERE id = ${pending.id}::uuid
      `.affectedCount().build());
      return true;
    });
  }

  async claimWhatsAppSignup(pollToken: string, onClaim?: (userId: string, tx: TxContext) => Promise<void>): Promise<{ status: 'pending' | 'expired' } | { status: 'verified'; userId: string }> {
    if (!/^[a-f0-9]{64}$/.test(pollToken)) return { status: 'expired' };
    return this.prisma.runInTransaction(async (tx) => {
      const rows = await tx.query(this.prisma.raw.sql`
        SELECT user_id, expires_at::text, claimed_at::text FROM pending_signups
        WHERE poll_hash = ${hashResetCode(pollToken)} FOR UPDATE
      `.returnsRow({ user_id: 'pg/uuid@1', expires_at: 'pg/text@1', claimed_at: 'pg/text@1' }).build());
      const row = rows[0];
      // A reference verified just before its deadline can still be claimed by
      // its originating browser for 15 minutes; the reference itself is never extended.
      if (!row || row.claimed_at || Date.parse(row.expires_at) + (row.user_id ? 15 * 60_000 : 0) <= Date.now()) return { status: 'expired' };
      if (!row.user_id) return { status: 'pending' };
      const user = await tx.orm.public.Users.select('id', 'status', 'role').first({ id: row.user_id });
      if (!user || user.status !== 'ACTIVE' || user.role !== 'MEMBER') return { status: 'expired' };
      await onClaim?.(user.id, tx);
      await tx.execute(this.prisma.raw.sql`
        UPDATE pending_signups SET claimed_at = now() WHERE poll_hash = ${hashResetCode(pollToken)}
      `.affectedCount().build());
      return { status: 'verified', userId: user.id };
    });
  }

  async whatsappPreferences(userId: string) {
    const rows = await this.prisma.runtime().query(this.prisma.raw.sql`
      SELECT m.whatsapp_consent, u.phone_normalized FROM members m JOIN users u ON u.id = m.user_id WHERE u.id = ${userId}::uuid
    `.returnsRow({ whatsapp_consent: 'pg/jsonb@1', phone_normalized: 'pg/varchar@1' }).build());
    const row = rows[0];
    if (!row) throw errors.notFound('member');
    const consent = row.whatsapp_consent as Record<string, unknown> | null;
    const current = consent?.phone === row.phone_normalized;
    return { birthday: current && consent?.birthday === true, membershipExpiry: current && consent?.membershipExpiry === true,
      updatedAt: typeof consent?.updatedAt === 'string' ? consent.updatedAt : null };
  }

  async updateWhatsAppPreferences(userId: string, input: { birthday: boolean; membershipExpiry: boolean }, meta: RequestMeta) {
    await this.prisma.runInTransaction(async (tx) => {
      await tx.execute(this.prisma.raw.sql`
        UPDATE members m SET whatsapp_consent = jsonb_build_object('phone',u.phone_normalized,'birthday',${input.birthday}::boolean,'membershipExpiry',${input.membershipExpiry}::boolean,'updatedAt',now()), updated_at = now()
        FROM users u WHERE u.id = m.user_id AND u.id = ${userId}::uuid
      `.affectedCount().build());
      await this.audit.record({ action: 'PROFILE_UPDATED', entity: 'PROFILE', entityId: userId, actorId: userId, actorRole: 'MEMBER', ip: meta.ip ?? null, userAgent: meta.userAgent ?? null }, tx);
    });
    return this.whatsappPreferences(userId);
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

    const users = this.prisma.orm.public.Users;
    const user = await (contact.kind === 'phone'
      ? users.where((row) => row.phoneNormalized.eq(asVarchar<20>(contact.value)))
      : users.where((row) => row.emailNormalized.eq(asVarchar<254>(contact.value)))
    )
      .include('credentials')
      .first();

    if (!user?.credentials) {
      await verifyPassword(
        '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHR2YWx1ZQ$0000000000000000000000000000000000000000000',
        input.password,
      );
      throw errors.invalidCredentials();
    }

    const ok = await verifyPassword(user.credentials.passwordHash, input.password);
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
    if (needsRehash(user.credentials.passwordHash, this.argonParams())) {
      const rehashed = await hashPassword(input.password, this.argonParams());
      await this.prisma.orm.public.Credentials.where((row) => row.userId.eq(user.id)).update({
        passwordHash: asVarchar<255>(rehashed.hash),
        params: rehashed.params as unknown as JsonValue,
        updatedAt: asTimestamp(new Date()),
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
   * Admin sign-in. Email and password only.
   * The admin account has no signup endpoint and is created by the seed.
   */
  async adminSignIn(email: string, password: string, meta: RequestMeta): Promise<AuthedUser> {
    const emailNormalized = normalizeEmail(email);
    const user = await this.prisma.orm.public.Users
      .where((row) => row.emailNormalized.eq(asVarchar<254>(emailNormalized)))
      .include('credentials')
      .first();

    if (!user?.credentials || user.role !== 'ADMIN') {
      await verifyPassword(
        '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHR2YWx1ZQ$0000000000000000000000000000000000000000000',
        password,
      );
      throw errors.invalidCredentials();
    }

    const ok = await verifyPassword(user.credentials.passwordHash, password);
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
    await this.prisma.orm.public.Sessions
      .where((row) => row.id.eq(sessionId))
      .where((row) => row.revokedAt.isNull())
      .updateAll({
        revokedAt: asTimestamp(new Date()),
        revokedReason: asVarchar<64>('SIGNOUT'),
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

    const users = this.prisma.orm.public.Users;
    const user = await (contact.kind === 'phone'
      ? users.where((row) => row.phoneNormalized.eq(asVarchar<20>(contact.value)))
      : users.where((row) => row.emailNormalized.eq(asVarchar<254>(contact.value)))
    )
      .select('id', 'email', 'status')
      .first();

    if (!user || user.status !== 'ACTIVE' || !user.email) return;

    const code = Array.from({ length: RESET_CODE_DIGITS }, () => randomInt(0, 10)).join('');

    await this.prisma.runInTransaction(async (tx) => {
      // One live code at a time: any previous unconsumed code is invalidated.
      await tx.orm.public.PasswordResetCodes
        .where((row) => row.userId.eq(user.id))
        .where((row) => row.consumedAt.isNull())
        .updateAll({ consumedAt: asTimestamp(new Date()) });

      await tx.orm.public.PasswordResetCodes.create({
        userId: user.id,
        codeHash: asVarchar<64>(hashResetCode(code)),
        expiresAt: asTimestamp(new Date(Date.now() + this.config.reset.codeTtlMs)),
        requestedIp: meta.ip === undefined ? null : asVarchar<45>(meta.ip),
      });
    });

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

    const users = this.prisma.orm.public.Users;
    const user = await (contact.kind === 'phone'
      ? users.where((row) => row.phoneNormalized.eq(asVarchar<20>(contact.value)))
      : users.where((row) => row.emailNormalized.eq(asVarchar<254>(contact.value)))
    )
      .select('id')
      .first();
    if (!user) throw new AppError(ErrorCode.RESET_CODE_INVALID);

    const record = await this.prisma.orm.public.PasswordResetCodes
      .where((row) => row.userId.eq(user.id))
      .where((row) => row.consumedAt.isNull())
      .orderBy((row) => row.createdAt.desc())
      .first();
    if (!record) throw new AppError(ErrorCode.RESET_CODE_INVALID);
    if (new Date(record.expiresAt) <= new Date()) throw new AppError(ErrorCode.RESET_CODE_INVALID);

    if (record.attempts >= this.config.reset.maxAttempts) {
      throw new AppError(ErrorCode.RESET_CODE_INVALID);
    }

    const provided = Buffer.from(hashResetCode(input.code), 'hex');
    const expected = Buffer.from(record.codeHash, 'hex');
    const matches =
      provided.length === expected.length && timingSafeEqual(provided, expected);

    if (!matches) {
      // Atomic increment: the ORM's update input has no increment operator.
      await this.prisma.runtime().execute(
        this.prisma.raw.sql`
          UPDATE password_reset_codes SET attempts = attempts + 1 WHERE id = ${record.id}::uuid
        `
          .affectedCount()
          .build(),
      );
      throw new AppError(ErrorCode.RESET_CODE_INVALID);
    }

    const { hash, params } = await hashPassword(input.newPassword, this.argonParams());

    await this.prisma.runInTransaction(async (tx) => {
      await tx.orm.public.Credentials.where((row) => row.userId.eq(user.id)).update({
        passwordHash: asVarchar<255>(hash),
        params: params as unknown as JsonValue,
        passwordChangedAt: asTimestamp(new Date()),
        mustChangePassword: false,
        updatedAt: asTimestamp(new Date()),
      });
      await tx.orm.public.PasswordResetCodes.where((row) => row.id.eq(record.id)).update({
        consumedAt: asTimestamp(new Date()),
      });
      // Every existing session is invalid after a reset.
      await tx.orm.public.Sessions
        .where((row) => row.userId.eq(user.id))
        .where((row) => row.revokedAt.isNull())
        .updateAll({ revokedAt: asTimestamp(new Date()), revokedReason: asVarchar<64>('PASSWORD_RESET') });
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
    const credential = await this.prisma.orm.public.Credentials
      .where((row) => row.userId.eq(userId))
      .first();
    if (!credential) throw errors.notFound('credential');

    const ok = await verifyPassword(credential.passwordHash, currentPassword);
    if (!ok) throw errors.invalidCredentials();

    const { hash, params } = await hashPassword(newPassword, this.argonParams());

    await this.prisma.runInTransaction(async (tx) => {
      await tx.orm.public.Credentials.where((row) => row.userId.eq(userId)).update({
        passwordHash: asVarchar<255>(hash),
        params: params as unknown as JsonValue,
        passwordChangedAt: asTimestamp(new Date()),
        updatedAt: asTimestamp(new Date()),
      });
      // Keep the current device signed in; every other session is dropped.
      await tx.orm.public.Sessions
        .where((row) => row.userId.eq(userId))
        .where((row) => row.revokedAt.isNull())
        .where((row) => row.id.neq(sessionId))
        .updateAll({
          revokedAt: asTimestamp(new Date()),
          revokedReason: asVarchar<64>('PASSWORD_CHANGED'),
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
    const user = await this.prisma.orm.public.Users
      .where((row) => row.id.eq(userId))
      .include('sessions', (branch) =>
        branch.orderBy((session) => session.issuedAt.desc()).limit(1).select('issuedAt'),
      )
      .first();
    if (!user) throw errors.notFound('user');
    if (user.role !== 'ADMIN') throw new AppError(ErrorCode.FORBIDDEN);

    return {
      id: user.id,
      role: user.role,
      name: user.displayName ?? [user.firstName, user.fatherName, user.familyName].filter(Boolean).join(' '),
      email: user.email,
      phone: user.phone,
      createdAt: toIso(user.createdAt),
      lastLoginAt: user.sessions[0] ? toIso(user.sessions[0].issuedAt) : null,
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
    const data: Partial<
      Pick<User, 'displayName' | 'email' | 'emailNormalized' | 'phone' | 'phoneNormalized'>
    > = {};

    if (input.name !== undefined) data.displayName = asVarchar<160>(input.name);

    if (input.email !== undefined) {
      const emailNormalized = normalizeEmail(input.email);
      const clash = await this.prisma.orm.public.Users
        .where((row) => row.emailNormalized.eq(asVarchar<254>(emailNormalized)))
        .where((row) => row.id.neq(userId))
        .select('id')
        .first();
      if (clash) throw new AppError(ErrorCode.EMAIL_ALREADY_USED);
      data.email = asVarchar<254>(input.email.trim());
      data.emailNormalized = asVarchar<254>(emailNormalized);
    }

    if (input.phone !== undefined) {
      const phoneNormalized = normalizePhone(input.phone);
      if (phoneNormalized === null) throw errors.validation({ phone: ['isPhone'] });

      const clash = await this.prisma.orm.public.Users
        .where((row) => row.phoneNormalized.eq(asVarchar<20>(phoneNormalized)))
        .where((row) => row.id.neq(userId))
        .select('id')
        .first();
      if (clash) throw new AppError(ErrorCode.PHONE_ALREADY_USED);

      data.phone = asVarchar<32>(input.phone.trim());
      data.phoneNormalized = asVarchar<20>(phoneNormalized);
    }

    if (Object.keys(data).length > 0) {
      await this.prisma.runInTransaction(async (tx) => {
        await tx.orm.public.Users.where((row) => row.id.eq(userId)).update({
          ...data,
          updatedAt: asTimestamp(new Date()),
        });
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
    const user = await this.prisma.orm.public.Users
      .where((row) => row.id.eq(userId))
      .include('members')
      .first();
    if (!user) throw errors.notFound('user');
    return this.toProfileView(user);
  }

  async updateProfile(userId: string, input: UpdateProfileDto, meta: RequestMeta): Promise<MemberProfileView> {
    const data: Partial<Pick<User, 'firstName' | 'fatherName' | 'familyName' | 'displayName' | 'phone' | 'phoneNormalized' | 'email' | 'emailNormalized'>> = {};

    if (input.email !== undefined) {
      const email = input.email?.trim() || '';
      const emailNormalized = normalizeEmail(email);
      const clash = emailNormalized ? await this.prisma.orm.public.Users
        .where((row) => row.emailNormalized.eq(asVarchar<254>(emailNormalized)))
        .where((row) => row.id.neq(userId))
        .select('id')
        .first() : null;
      if (clash) throw new AppError(ErrorCode.EMAIL_ALREADY_USED);
      data.email = email ? asVarchar<254>(email) : null;
      data.emailNormalized = emailNormalized ? asVarchar<254>(emailNormalized) : null;
    }

    const memberData: Partial<Pick<Member, 'birthDate' | 'birthYear' | 'goalWeightKg'>> = {};
    if (input.birthDate !== undefined) { memberData.birthDate = input.birthDate; memberData.birthYear = null; }
    if (input.goalWeightKg !== undefined) memberData.goalWeightKg = asNumeric<5, 2>(String(input.goalWeightKg));

    await this.prisma.runInTransaction(async (tx) => {
      Object.assign(data, await this.accounts.edit(tx, userId, input));
      if (Object.keys(data).length > 0) {
        await tx.orm.public.Users.where((row) => row.id.eq(userId)).update({
          ...data,
          updatedAt: asTimestamp(new Date()),
        });
      }
      if (Object.keys(memberData).length > 0) {
        await tx.orm.public.Members.where((row) => row.userId.eq(userId)).updateAll({
          ...memberData,
          updatedAt: asTimestamp(new Date()),
        });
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
    const sessions = await this.prisma.orm.public.Sessions
      .where((row) => row.userId.eq(userId))
      .where((row) => row.revokedAt.isNull())
      .where((row) => row.expiresAt.gt(asTimestamp(new Date())))
      .orderBy((row) => row.lastSeenAt.desc())
      .limit(50)
      .all();

    return sessions.map((session) => ({
      id: session.id,
      issuedAt: toIso(session.issuedAt),
      lastSeenAt: toIso(session.lastSeenAt),
      expiresAt: toIso(session.expiresAt),
      ip: session.ip,
      userAgent: session.userAgent,
      current: session.id === currentSessionId,
    }));
  }

  /** Revoking a session that is not yours is a 404, not a 403. */
  async revokeSession(userId: string, sessionId: string, meta: RequestMeta): Promise<void> {
    const session = await this.prisma.orm.public.Sessions
      .where((row) => row.id.eq(sessionId))
      .where((row) => row.userId.eq(userId))
      .where((row) => row.revokedAt.isNull())
      .select('id')
      .first();
    if (!session) throw errors.notFound('session');

    await this.prisma.orm.public.Sessions.where((row) => row.id.eq(sessionId)).update({
      revokedAt: asTimestamp(new Date()),
      revokedReason: asVarchar<64>('REVOKED_BY_USER'),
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
      members: {
        id: string;
        memberSince: string;
        birthDate: string | null;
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
      member: user.members
        ? {
            id: user.members.id,
            memberSince: toIso(user.members.memberSince),
            // The column is a bare `YYYY-MM-DD` string, as the API has always emitted.
            birthDate: user.members.birthDate,
            birthYear: user.members.birthYear,
            goalWeightKg:
              user.members.goalWeightKg === null || user.members.goalWeightKg === undefined
                ? null
                : String(user.members.goalWeightKg),
          }
        : null,
    };
  }
}
