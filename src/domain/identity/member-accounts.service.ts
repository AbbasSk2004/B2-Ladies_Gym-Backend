import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import { AuditService } from '../../core/audit/audit.service';
import { hashPassword } from '../../core/auth/password';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { PrismaService } from '../../core/prisma/prisma.service';
import type { DbClient, TxContext } from '../../core/prisma/db';
import {
  asNumeric,
  asTimestamp,
  asVarchar,
  type JsonValue,
  type User,
} from '../../core/prisma/types';
import {
  MEMBER_NAME,
  normalizeName,
  normalizePhone,
} from '../../core/util/normalize';
import type { SignUpDto } from './dto/auth.dto';
import { AutomationService } from '../automation/automation.service';

type Identity = Pick<
  SignUpDto,
  'firstName' | 'fatherName' | 'familyName' | 'phone'
>;
export type MemberIdentityPatch = Partial<
  Pick<
    User,
    | 'firstName'
    | 'fatherName'
    | 'familyName'
    | 'displayName'
    | 'phone'
    | 'phoneNormalized'
  >
>;

export interface MemberAccountInput extends SignUpDto {
  email?: string;
  birthDate?: string;
  birthYear?: number;
  goalWeightKg?: number;
  emergencyContact?: string;
  note?: string;
}

/** A password hash and validated profile, safe to hold while signup is pending. */
export interface PreparedMemberAccount {
  identity: ReturnType<MemberAccountsService['normalize']>;
  profile: Omit<MemberAccountInput, keyof SignUpDto>;
  hash: string;
  params: Record<string, unknown>;
}

/** Creates identities and validates edits; session issuance stays in auth controllers. */
@Injectable()
export class MemberAccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly automation: AutomationService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  normalize(input: Identity) {
    const names = {
      firstName:
        typeof input.firstName === 'string'
          ? normalizeName(input.firstName)
          : '',
      fatherName:
        typeof input.fatherName === 'string'
          ? normalizeName(input.fatherName)
          : '',
      familyName:
        typeof input.familyName === 'string'
          ? normalizeName(input.familyName)
          : '',
    };
    for (const [field, value] of Object.entries(names)) {
      if (!value || value.length > 80 || !MEMBER_NAME.test(value)) {
        throw errors.validation({ [field]: ['isName'] });
      }
    }
    const phone =
      typeof input.phone === 'string' ? normalizePhone(input.phone) : null;
    if (!phone) throw errors.validation({ phone: ['isPhone'] });
    const displayName = Object.values(names).join(' ');
    if (displayName.length > 160)
      throw errors.validation({ familyName: ['maxLength'] });
    return {
      firstName: asVarchar<80>(names.firstName),
      fatherName: asVarchar<80>(names.fatherName),
      familyName: asVarchar<80>(names.familyName),
      displayName: asVarchar<160>(displayName),
      phone: asVarchar<32>(phone),
      phoneNormalized: asVarchar<20>(phone),
    };
  }

  async assertUnique(
    client: DbClient,
    input: Identity,
    excludeUserId?: string,
  ): Promise<void> {
    const normalized = this.normalize(input);
    let phones = client.orm.public.Users.where((u) =>
      u.phoneNormalized.eq(normalized.phoneNormalized),
    );
    if (excludeUserId) phones = phones.where((u) => u.id.neq(excludeUserId));
    if (await phones.select('id').first())
      throw new AppError(ErrorCode.PHONE_ALREADY_USED);

    let names = client.orm.public.Users.where({ role: 'MEMBER' }).where((u) =>
      this.prisma.raw.sql`
      lower(btrim(regexp_replace(${u.firstName}, '\\s+', ' ', 'g'))) = lower(${normalized.firstName})
      AND lower(btrim(regexp_replace(${u.fatherName}, '\\s+', ' ', 'g'))) = lower(${normalized.fatherName})
      AND lower(btrim(regexp_replace(${u.familyName}, '\\s+', ' ', 'g'))) = lower(${normalized.familyName})
    `
        .returns('pg/bool@1')
        .buildAst(),
    );
    if (excludeUserId) names = names.where((u) => u.id.neq(excludeUserId));
    if (await names.select('id').first())
      throw new AppError(ErrorCode.MEMBER_NAME_ALREADY_USED);
  }

  async edit(
    client: DbClient,
    userId: string,
    input: Partial<Identity>,
  ): Promise<MemberIdentityPatch> {
    if (
      !['firstName', 'fatherName', 'familyName', 'phone'].some(
        (f) => input[f as keyof Identity] !== undefined,
      )
    )
      return {};
    const current = await client.orm.public.Users.select(
      'firstName',
      'fatherName',
      'familyName',
      'phone',
    ).first({ id: userId });
    if (!current) throw errors.notFound('member');
    const patch = Object.fromEntries(
      Object.entries(input).filter(([, value]) => value !== undefined),
    );
    const normalized = this.normalize({ ...current, ...patch });
    await this.assertUnique(client, normalized, userId);
    return normalized;
  }

  async create(
    input: MemberAccountInput,
    actor?: { userId: string; role: 'ADMIN'; ip?: string; userAgent?: string },
    meta?: { ip?: string; userAgent?: string },
  ) {
    const prepared = await this.prepare(input);
    return this.prisma.runInTransaction((tx) => this.createPrepared(prepared, tx, actor, meta));
  }

  async prepare(input: MemberAccountInput): Promise<PreparedMemberAccount> {
    if (input.password !== input.confirmPassword)
      throw errors.validation({ confirmPassword: ['passwordMismatch'] });
    if (input.password.length < 8 || input.password.length > 128)
      throw errors.validation({ password: ['minLength'] });
    const identity = this.normalize(input);
    const { hash, params } = await hashPassword(
      input.password,
      this.config.argon2,
    );
    const { password: _password, confirmPassword: _confirmation, firstName: _first, fatherName: _father, familyName: _family, phone: _phone, ...profile } = input;
    return { identity, profile, hash, params: params as unknown as Record<string, unknown> };
  }

  /** Caller-owned transaction keeps one-time verification and account creation atomic. */
  async createPrepared(
    prepared: PreparedMemberAccount,
    tx: TxContext,
    actor?: { userId: string; role: 'ADMIN'; ip?: string; userAgent?: string },
    meta?: { ip?: string; userAgent?: string },
  ) {
      const { identity, profile: input, hash, params } = prepared;
      await this.assertUnique(tx, identity);
      const email = input.email?.trim() || null;
      const user = await tx.orm.public.Users.create({
        role: 'MEMBER',
        ...identity,
        email: email ? asVarchar<254>(email) : null,
        emailNormalized: email ? asVarchar<254>(email.toLowerCase()) : null,
        updatedAt: asTimestamp<User['updatedAt']>(new Date()),
      });
      const member = await tx.orm.public.Members.create({
        userId: user.id,
        birthDate: input.birthDate ?? null,
        birthYear: input.birthDate ? null : (input.birthYear ?? null),
        goalWeightKg:
          input.goalWeightKg === undefined
            ? null
            : asNumeric<5, 2>(String(input.goalWeightKg)),
        emergencyContact: input.emergencyContact
          ? asVarchar<32>(input.emergencyContact.trim())
          : null,
        note: input.note?.trim() || null,
        updatedAt: asTimestamp<User['updatedAt']>(new Date()),
      });
      await tx.orm.public.Credentials.create({
        userId: user.id,
        passwordHash: asVarchar<255>(hash),
        params: params as unknown as JsonValue,
        passwordChangedAt: asTimestamp<User['updatedAt']>(new Date()),
        updatedAt: asTimestamp<User['updatedAt']>(new Date()),
      });
      await this.audit.record(
        {
          action: 'MEMBER_CREATED',
          entity: 'MEMBER',
          entityId: member.id,
          subject: identity.displayName,
          actorId: actor?.userId ?? user.id,
          actorRole: actor?.role ?? 'MEMBER',
          ip: actor?.ip ?? meta?.ip ?? null,
          userAgent: actor?.userAgent ?? meta?.userAgent ?? null,
        },
        tx,
      );
      await this.automation.refreshMember(member.id, tx);
      return { user, member };
  }
}
