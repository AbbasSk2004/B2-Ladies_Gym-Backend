import { Injectable } from '@nestjs/common';
import type { Member, User } from '../../core/prisma/types';
import { asNumeric, asTimestamp, asVarchar } from '../../core/prisma/types';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { PrismaService } from '../../core/prisma/prisma.service';
import { normalizePhone } from '../../core/util/normalize';
import { escapeLikePattern } from '../../core/util/sql';
import { toIso } from '../../core/util/dates';
import type { Page } from '../../core/http/pagination';

/** The scalar columns a member view reads. */
type MemberRow = Pick<
  Member,
  | 'id'
  | 'userId'
  | 'memberSince'
  | 'createdAt'
  | 'updatedAt'
  | 'birthDate'
  | 'birthYear'
  | 'goalWeightKg'
  | 'emergencyContact'
  | 'note'
>;

/** The user columns a member view reads, plus the credential-presence probe. */
type MemberUserRow = Pick<
  User,
  'id' | 'firstName' | 'fatherName' | 'familyName' | 'displayName' | 'phone' | 'email' | 'status'
> & { credentials?: { userId: string } | null };

/** A desk edit's pending user and member patches, kept audit-visible. */
type UserPatch = Partial<
  Pick<
    User,
    | 'firstName'
    | 'fatherName'
    | 'familyName'
    | 'displayName'
    | 'phone'
    | 'phoneNormalized'
    | 'email'
    | 'emailNormalized'
  >
>;
type MemberPatch = Partial<
  Pick<Member, 'emergencyContact' | 'note' | 'goalWeightKg' | 'birthYear' | 'birthDate' | 'archivedAt'>
>;

/**
 * Prisma 6's `@updatedAt` stamped `updated_at` on every write; the inferred
 * contract cannot express that attribute, so the column has to be set here.
 */
const touchNow = (): Member['updatedAt'] => asTimestamp<Member['updatedAt']>(new Date());

export interface MemberView {
  id: string;
  userId: string;
  firstName: string;
  fatherName: string;
  familyName: string;
  displayName: string | null;
  phone: string;
  email: string | null;
  status: string;
  memberSince: string;
  createdAt: string;
  updatedAt: string;
  birthDate: string | null;
  birthYear: number | null;
  goalWeightKg: string | null;
  emergencyContact: string | null;
  note: string | null;
  hasLogin: boolean;
}

export interface MemberDetailView extends MemberView {
  subscriptions: unknown[];
  outstandingCount: number;
}

/** The minimum needed to label a member on a board or a visit. */
export interface MemberSummary {
  id: string;
  displayName: string;
  phone: string;
}

export interface CreateMemberInput {
  /** The desk's exact name string, when it was not split into parts. */
  displayName?: string;
  firstName: string;
  fatherName?: string;
  familyName: string;
  phone: string;
  email?: string;
  emergencyContact?: string;
  note?: string;
  goalWeightKg?: number;
  birthDate?: string;
}

/** A desk correction. Omitted fields are left exactly as they are. */
export interface UpdateMemberInput {
  /** The desk's exact name string, when it was not split into parts. */
  displayName?: string;
  firstName?: string;
  fatherName?: string;
  familyName?: string;
  phone?: string;
  email?: string;
  emergencyContact?: string;
  note?: string;
  goalWeightKg?: number;
  birthYear?: number;
}

@Injectable()
export class MembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Desk-facing member list.
   *
   * Name search uses the pg_trgm index on the lowercased concatenation of the
   * name parts, so a fragment from anywhere in the name matches ("had" finds
   * "Haddad"). Phone is matched on the normalised column by prefix — never
   * fuzzily, because a partial digit match returns the wrong member.
   */
  async list(query: {
    page: number;
    pageSize: number;
    skip: number;
    q?: string;
  }): Promise<Page<MemberView>> {
    const term = query.q?.trim() ?? '';
    let ids: string[] | null = null;

    if (term !== '') {
      const digits = normalizePhone(term);
      // Raw SQL, deliberately: the phone-prefix `LIKE` and the trigram name
      // match are backed by hand-written indexes the contract cannot express, so
      // the predicates must stay exactly as they are. The raw lane refuses a
      // null interpolation, so the `IS NOT NULL` guard becomes a bound boolean.
      //
      // The term is escaped before interpolation: a literal `%`, `_`, or `\` in
      // the search input must match that character, not act as a wildcard. The
      // phone-normalized digits are numeric only, so they need no escaping.
      const escapedTerm = escapeLikePattern(term);
      const plan = this.prisma.raw.sql`
        SELECT m.id
        FROM members m
        JOIN users u ON u.id = m.user_id
        WHERE
          lower(u.first_name || ' ' || u.father_name || ' ' || u.family_name)
            LIKE '%' || lower(${escapedTerm}) || '%' ESCAPE '\'
          OR (u.display_name IS NOT NULL AND lower(u.display_name) LIKE '%' || lower(${escapedTerm}) || '%' ESCAPE '\')
          OR (${digits !== null} AND u.phone_normalized LIKE ${digits ?? ''} || '%')
        ORDER BY u.family_name, u.first_name
        LIMIT 500
      `.returnsRow({ id: 'pg/uuid@1' }).build();
      const rows = await this.prisma.runtime().query(plan);
      ids = rows.map((row) => row.id);
      if (ids.length === 0) {
        return { items: [], page: query.page, pageSize: query.pageSize, total: 0, hasMore: false };
      }
    }

    const members = ids
      ? this.prisma.orm.public.Members.where((member) => member.id.in(ids))
      : this.prisma.orm.public.Members;

    const [rows, counted] = await Promise.all([
      members
        .include('user', (user) => user.include('credentials', (credential) => credential.select('userId')))
        .orderBy([
          (member) => member.user.familyName.asc(),
          (member) => member.user.firstName.asc(),
          (member) => member.id.asc(),
        ])
        .offset(query.skip)
        .limit(query.pageSize)
        .all(),
      members.aggregate((aggregate) => ({ total: aggregate.count() })),
    ]);
    const total = counted.total;

    return {
      items: rows.map((row) => this.toView(row, row.user!)),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  async getById(memberId: string): Promise<MemberDetailView> {
    const member = await this.prisma.orm.public.Members
      .include('user', (user) => user.include('credentials', (credential) => credential.select('userId')))
      .include('subscriptions', (subscription) =>
        subscription.orderBy((row) => row.requestedAt.desc()).limit(20),
      )
      .first({ id: memberId });
    if (!member) throw errors.notFound('member');

    const counted = await this.prisma.orm.public.Payments
      .where((payment) => payment.memberId.eq(memberId))
      .where((payment) => payment.status.in(['REQUIRED', 'PENDING', 'PENDING_CASH']))
      .aggregate((aggregate) => ({ total: aggregate.count() }));

    return {
      ...this.toView(member, member.user!),
      subscriptions: member.subscriptions.map((s) => ({
        ...s,
        priceAtPurchaseMinor: s.priceAtPurchaseMinor.toString(),
      })),
      outstandingCount: counted.total,
    };
  }

  /**
   * Creates a walk-in member.
   *
   * The users row is created WITHOUT a credential — that absence is exactly
   * what "she has not signed up online yet" means, and it is why `members`
   * needs no nullable userId. When she signs up with this phone, the credential
   * attaches to this same user row rather than creating a second identity.
   */
  async create(input: CreateMemberInput, actor: { userId: string; role: 'ADMIN' }): Promise<MemberView> {
    const phoneNormalized = normalizePhone(input.phone);
    if (phoneNormalized === null) {
      throw errors.validation({ phone: ['isPhone'] });
    }

    const created = await this.prisma.runInTransaction(async (tx) => {
      const clash = await tx.orm.public.Users
        .where((user) => user.phoneNormalized.eq(asVarchar<20>(phoneNormalized)))
        .select('id')
        .first();
      if (clash) throw new AppError(ErrorCode.PHONE_ALREADY_USED);

      const user = await tx.orm.public.Users.create({
        role: 'MEMBER',
        firstName: asVarchar<80>(input.firstName),
        fatherName: asVarchar<80>(input.fatherName ?? ''),
        familyName: asVarchar<80>(input.familyName),
        displayName: asVarchar<160>(
          input.displayName?.trim() || `${input.firstName} ${input.familyName}`.trim(),
        ),
        phone: asVarchar<32>(input.phone.trim()),
        phoneNormalized: asVarchar<20>(phoneNormalized),
        email: input.email === undefined ? null : asVarchar<254>(input.email.trim()),
        emailNormalized:
          input.email === undefined ? null : asVarchar<254>(input.email.trim().toLowerCase()),
        updatedAt: touchNow(),
      });

      const member = await tx.orm.public.Members
        .include('user', (owner) => owner.include('credentials', (credential) => credential.select('userId')))
        .create({
          userId: user.id,
          emergencyContact:
            input.emergencyContact === undefined ? null : asVarchar<32>(input.emergencyContact),
          note: input.note ?? null,
          goalWeightKg:
            input.goalWeightKg === undefined ? null : asNumeric<5, 2>(String(input.goalWeightKg)),
          // Stored as PostgreSQL date text; the desk's `birthDate` is already `YYYY-MM-DD`.
          birthDate: input.birthDate ? input.birthDate : null,
          updatedAt: touchNow(),
        });

      await this.audit.record(
        {
          action: 'MEMBER_CREATED',
          entity: 'MEMBER',
          entityId: member.id,
          subject: `${input.firstName} ${input.familyName}`,
          actorId: actor.userId,
          actorRole: actor.role,
        },
        tx,
      );

      return member;
    });

    return this.toView(created, created.user!);
  }

  /**
   * A correction to a member's record, from the desk.
   *
   * Name parts are stored as three columns, so the desk's single "full name"
   * field is split before it arrives here — this method takes the parts.
   *
   * A phone change is treated as an identity change rather than a text edit: it
   * is re-normalised, refused if another account already holds it, and written
   * to `phone` and `phone_normalized` together. Leaving those two out of step
   * would break sign-in, which resolves an account by the normalised column.
   *
   * `birthYear` clears `birthDate`. The database allows one or the other and
   * not both, and refusing the write would make the desk's form unusable for
   * the members whose birthday was recorded in full.
   */
  async update(
    memberId: string,
    input: UpdateMemberInput,
    actor: { userId: string; role: 'ADMIN'; ip?: string; userAgent?: string },
  ): Promise<MemberView> {
    const member = await this.prisma.orm.public.Members
      .select('id', 'userId')
      .first({ id: memberId });
    if (!member) throw errors.notFound('member');

    const userData: UserPatch = {};
    const memberData: MemberPatch = {};

    for (const field of ['firstName', 'fatherName', 'familyName'] as const) {
      if (input[field] !== undefined) userData[field] = asVarchar<80>(input[field]);
    }

    if (input.phone !== undefined) {
      const phoneNormalized = normalizePhone(input.phone);
      if (phoneNormalized === null) throw errors.validation({ phone: ['isPhone'] });

      const clash = await this.prisma.orm.public.Users
        .where((user) => user.phoneNormalized.eq(asVarchar<20>(phoneNormalized)))
        .where((user) => user.id.neq(member.userId))
        .select('id')
        .first();
      if (clash) throw new AppError(ErrorCode.PHONE_ALREADY_USED);

      userData.phone = asVarchar<32>(input.phone.trim());
      userData.phoneNormalized = asVarchar<20>(phoneNormalized);
    }

    if (input.email !== undefined) {
      const email = input.email.trim();
      if (email === '') {
        // An empty string is how the form says "she has no email". A member may
        // hold a complete account without one.
        userData.email = null;
        userData.emailNormalized = null;
      } else {
        const emailNormalized = email.toLowerCase();
        const clash = await this.prisma.orm.public.Users
          .where((user) => user.emailNormalized.eq(asVarchar<254>(emailNormalized)))
          .where((user) => user.id.neq(member.userId))
          .select('id')
          .first();
        if (clash) throw new AppError(ErrorCode.EMAIL_ALREADY_USED);
        userData.email = asVarchar<254>(email);
        userData.emailNormalized = asVarchar<254>(emailNormalized);
      }
    }

    if (input.emergencyContact !== undefined) {
      memberData.emergencyContact = input.emergencyContact.trim() === ''
        ? null
        : asVarchar<32>(input.emergencyContact.trim());
    }
    if (input.note !== undefined) {
      memberData.note = input.note.trim() === '' ? null : input.note;
    }
    if (input.goalWeightKg !== undefined) {
      memberData.goalWeightKg = asNumeric<5, 2>(String(input.goalWeightKg));
    }
    if (input.birthYear !== undefined) {
      memberData.birthYear = input.birthYear;
      memberData.birthDate = null;
    }

    const updated = await this.prisma.runInTransaction(async (tx) => {
      // The display name is what a board and a visit show. It is recomposed from
      // whichever parts this edit supplied, so a corrected surname is reflected
      // everywhere rather than only on the detail screen.
      const nameFields = ['firstName', 'fatherName', 'familyName'] as const;
      // An explicit display name wins: re-splitting a corrected name would undo
      // the correction for a name whose parts are not separated by spaces.
      if (input.displayName !== undefined) {
        const displayName = input.displayName.trim();
        userData.displayName = displayName ? asVarchar<160>(displayName) : null;
      } else if (nameFields.some((field) => userData[field] !== undefined)) {
        const current = await tx.orm.public.Users
          .select('firstName', 'fatherName', 'familyName')
          .first({ id: member.userId });
        if (!current) throw errors.notFound('member');
        const parts = nameFields.map((field) => (userData[field] ?? current[field]) as string);
        const composed = parts.filter(Boolean).join(' ').trim();
        userData.displayName = composed ? asVarchar<160>(composed) : null;
      }

      // `updatedAt` is set here rather than in the audit-visible patch, so the
      // recorded field list stays exactly what the desk changed.
      if (Object.keys(userData).length > 0) {
        await tx.orm.public.Users
          .where({ id: member.userId })
          .update({ ...userData, updatedAt: touchNow() });
      }
      if (Object.keys(memberData).length > 0) {
        await tx.orm.public.Members
          .where({ id: memberId })
          .update({ ...memberData, updatedAt: touchNow() });
      }

      await this.audit.record(
        {
          action: 'MEMBER_UPDATED',
          entity: 'MEMBER',
          entityId: memberId,
          subject: null,
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          metadata: { fields: Object.keys({ ...userData, ...memberData }) },
        },
        tx,
      );

      const refreshed = await tx.orm.public.Members
        .include('user', (owner) => owner.include('credentials', (credential) => credential.select('userId')))
        .first({ id: memberId });
      if (!refreshed) throw errors.notFound('member');
      return refreshed;
    });

    return this.toView(updated, updated.user!);
  }

  /** Suspension is an account-level state; it never rewrites history. */
  async setStatus(
    memberId: string,
    status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED',
    actor: { userId: string; role: 'ADMIN' },
  ): Promise<void> {
    const member = await this.prisma.orm.public.Members
      .select('id', 'userId')
      .include('user', (user) => user.select('firstName', 'familyName'))
      .first({ id: memberId });
    if (!member) throw errors.notFound('member');

    await this.prisma.runInTransaction(async (tx) => {
      await tx.orm.public.Users
        .where({ id: member.userId })
        .update({ status, updatedAt: touchNow() });

      if (status === 'ARCHIVED') {
        await tx.orm.public.Members
          .where({ id: memberId })
          .update({ archivedAt: touchNow(), updatedAt: touchNow() });
        // An archived or suspended member must not keep a live session.
        await tx.orm.public.Sessions
          .where((session) => session.userId.eq(member.userId))
          .where((session) => session.revokedAt.isNull())
          .updateAll({ revokedAt: touchNow(), revokedReason: asVarchar<64>(status) });
      } else {
        await tx.orm.public.Members
          .where({ id: memberId })
          .update({ archivedAt: null, updatedAt: touchNow() });
      }

      const action =
        status === 'SUSPENDED'
          ? 'MEMBER_SUSPENDED'
          : status === 'ARCHIVED'
            ? 'MEMBER_ARCHIVED'
            : 'MEMBER_REACTIVATED';

      await this.audit.record(
        {
          action,
          entity: 'MEMBER',
          entityId: memberId,
          subject: `${member.user!.firstName} ${member.user!.familyName}`,
          actorId: actor.userId,
          actorRole: actor.role,
          metadata: { status },
        },
        tx,
      );
    });
  }

  /**
   * Resolves the member id for an authenticated user.
   *
   * Member-scoped routes never take a member id from the client. The id always
   * comes from the session, which is what makes cross-account access
   * structurally impossible rather than something an ownership check has to
   * remember to catch. A suspended or archived account is refused here too.
   */
  async requireMemberIdForUser(userId: string): Promise<string> {
    const member = await this.prisma.orm.public.Members
      .select('id')
      .include('user', (user) => user.select('status'))
      .first({ userId });
    if (!member) throw errors.notFound('member');
    if (member.user!.status !== 'ACTIVE') {
      throw new AppError(ErrorCode.USER_SUSPENDED);
    }
    return member.id;
  }

  /**
   * A member the desk may check in, or a refusal.
   *
   * Deliberately not `getById`: that serves the member detail screen and pays
   * for twenty subscriptions plus an outstanding-payment count. A check-in needs
   * her name, her phone, and whether her account is active — and nothing about
   * her money. Whether a lapsed membership should bar the door is Q6, which is
   * still open; the frontend never looked either, and `status` here means the
   * *account* status, not the membership's.
   *
   * The refusal is the same one `requireMemberIdForUser` gives, so a suspended
   * member is turned away at the door exactly as she is at sign-in.
   */
  async requireActiveMember(memberId: string): Promise<MemberSummary> {
    const member = await this.prisma.orm.public.Members
      .select('id')
      .include('user', (user) =>
        user.select('displayName', 'firstName', 'fatherName', 'familyName', 'phone', 'status'),
      )
      .first({ id: memberId });
    if (!member) throw errors.notFound('member');
    if (member.user!.status !== 'ACTIVE') {
      throw new AppError(ErrorCode.USER_SUSPENDED, {
        context: { memberId, status: member.user!.status },
      });
    }

    const { user } = member as { user: NonNullable<typeof member.user> };
    return {
      id: member.id,
      displayName:
        user.displayName ??
        [user.firstName, user.fatherName, user.familyName].filter(Boolean).join(' '),
      phone: user.phone,
    };
  }

  private toView(member: MemberRow, user: MemberUserRow): MemberView {
    return {
      id: member.id,
      userId: user.id,
      firstName: user.firstName,
      fatherName: user.fatherName,
      familyName: user.familyName,
      displayName: user.displayName,
      phone: user.phone,
      email: user.email,
      status: user.status,
      memberSince: toIso(member.memberSince),
      createdAt: toIso(member.createdAt),
      updatedAt: toIso(member.updatedAt),
      birthDate: member.birthDate ?? null,
      birthYear: member.birthYear,
      goalWeightKg: member.goalWeightKg === null ? null : String(member.goalWeightKg),
      emergencyContact: member.emergencyContact,
      note: member.note,
      hasLogin: Boolean(user.credentials),
    };
  }
}
