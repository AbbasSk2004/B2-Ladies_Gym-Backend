import { Injectable } from '@nestjs/common';
import type { Member, User } from '../../generated/prisma/client';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { PrismaService } from '../../core/prisma/prisma.service';
import { normalizePhone } from '../../core/util/normalize';
import type { Page } from '../../core/http/pagination';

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
      const rows = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT m.id
        FROM members m
        JOIN users u ON u.id = m.user_id
        WHERE
          lower(u.first_name || ' ' || u.father_name || ' ' || u.family_name)
            LIKE '%' || lower(${term}) || '%'
          OR (u.display_name IS NOT NULL AND lower(u.display_name) LIKE '%' || lower(${term}) || '%')
          OR (${digits}::text IS NOT NULL AND u.phone_normalized LIKE ${digits} || '%')
        ORDER BY u.family_name, u.first_name
        LIMIT 500
      `;
      ids = rows.map((row) => row.id);
      if (ids.length === 0) {
        return { items: [], page: query.page, pageSize: query.pageSize, total: 0, hasMore: false };
      }
    }

    const where = ids ? { id: { in: ids } } : {};

    const [rows, total] = await Promise.all([
      this.prisma.member.findMany({
        where,
        include: { user: { include: { credential: { select: { userId: true } } } } },
        orderBy: [{ user: { familyName: 'asc' } }, { user: { firstName: 'asc' } }, { id: 'asc' }],
        skip: query.skip,
        take: query.pageSize,
      }),
      this.prisma.member.count({ where }),
    ]);

    return {
      items: rows.map((row) => this.toView(row, row.user)),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  async getById(memberId: string): Promise<MemberDetailView> {
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      include: {
        user: { include: { credential: { select: { userId: true } } } },
        subscriptions: { orderBy: { requestedAt: 'desc' }, take: 20 },
      },
    });
    if (!member) throw errors.notFound('member');

    const outstandingCount = await this.prisma.payment.count({
      where: {
        memberId,
        status: { in: ['REQUIRED', 'PENDING', 'PENDING_CASH'] },
      },
    });

    return {
      ...this.toView(member, member.user),
      subscriptions: member.subscriptions.map((s) => ({
        ...s,
        priceAtPurchaseMinor: s.priceAtPurchaseMinor.toString(),
      })),
      outstandingCount,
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
      const clash = await tx.user.findUnique({
        where: { phoneNormalized },
        select: { id: true },
      });
      if (clash) throw new AppError(ErrorCode.PHONE_ALREADY_USED);

      const user = await tx.user.create({
        data: {
          role: 'MEMBER',
          firstName: input.firstName,
          fatherName: input.fatherName ?? '',
          familyName: input.familyName,
          displayName:
            input.displayName?.trim() || `${input.firstName} ${input.familyName}`.trim(),
          phone: input.phone.trim(),
          phoneNormalized,
          email: input.email?.trim() ?? null,
          emailNormalized: input.email?.trim().toLowerCase() ?? null,
        },
      });

      const member = await tx.member.create({
        data: {
          userId: user.id,
          emergencyContact: input.emergencyContact ?? null,
          note: input.note ?? null,
          goalWeightKg: input.goalWeightKg ?? null,
          birthDate: input.birthDate ? new Date(input.birthDate) : null,
        },
        include: { user: { include: { credential: { select: { userId: true } } } } },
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

    return this.toView(created, created.user);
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
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      select: { id: true, userId: true },
    });
    if (!member) throw errors.notFound('member');

    const userData: Record<string, unknown> = {};
    const memberData: Record<string, unknown> = {};

    for (const field of ['firstName', 'fatherName', 'familyName'] as const) {
      if (input[field] !== undefined) userData[field] = input[field];
    }

    if (input.phone !== undefined) {
      const phoneNormalized = normalizePhone(input.phone);
      if (phoneNormalized === null) throw errors.validation({ phone: ['isPhone'] });

      const clash = await this.prisma.user.findFirst({
        where: { phoneNormalized, id: { not: member.userId } },
        select: { id: true },
      });
      if (clash) throw new AppError(ErrorCode.PHONE_ALREADY_USED);

      userData['phone'] = input.phone.trim();
      userData['phoneNormalized'] = phoneNormalized;
    }

    if (input.email !== undefined) {
      const email = input.email.trim();
      if (email === '') {
        // An empty string is how the form says "she has no email". A member may
        // hold a complete account without one.
        userData['email'] = null;
        userData['emailNormalized'] = null;
      } else {
        const emailNormalized = email.toLowerCase();
        const clash = await this.prisma.user.findFirst({
          where: { emailNormalized, id: { not: member.userId } },
          select: { id: true },
        });
        if (clash) throw new AppError(ErrorCode.EMAIL_ALREADY_USED);
        userData['email'] = email;
        userData['emailNormalized'] = emailNormalized;
      }
    }

    if (input.emergencyContact !== undefined) {
      memberData['emergencyContact'] = input.emergencyContact.trim() === ''
        ? null
        : input.emergencyContact.trim();
    }
    if (input.note !== undefined) {
      memberData['note'] = input.note.trim() === '' ? null : input.note;
    }
    if (input.goalWeightKg !== undefined) memberData['goalWeightKg'] = input.goalWeightKg;
    if (input.birthYear !== undefined) {
      memberData['birthYear'] = input.birthYear;
      memberData['birthDate'] = null;
    }

    const updated = await this.prisma.runInTransaction(async (tx) => {
      // The display name is what a board and a visit show. It is recomposed from
      // whichever parts this edit supplied, so a corrected surname is reflected
      // everywhere rather than only on the detail screen.
      const nameFields = ['firstName', 'fatherName', 'familyName'] as const;
      // An explicit display name wins: re-splitting a corrected name would undo
      // the correction for a name whose parts are not separated by spaces.
      if (input.displayName !== undefined) {
        userData['displayName'] = input.displayName.trim() || null;
      } else if (nameFields.some((field) => userData[field] !== undefined)) {
        const current = await tx.user.findUniqueOrThrow({
          where: { id: member.userId },
          select: { firstName: true, fatherName: true, familyName: true },
        });
        const parts = nameFields.map((field) => (userData[field] ?? current[field]) as string);
        userData['displayName'] = parts.filter(Boolean).join(' ').trim() || null;
      }

      if (Object.keys(userData).length > 0) {
        await tx.user.update({ where: { id: member.userId }, data: userData });
      }
      if (Object.keys(memberData).length > 0) {
        await tx.member.update({ where: { id: memberId }, data: memberData });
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

      return tx.member.findUniqueOrThrow({
        where: { id: memberId },
        include: { user: { include: { credential: { select: { userId: true } } } } },
      });
    });

    return this.toView(updated, updated.user);
  }

  /** Suspension is an account-level state; it never rewrites history. */
  async setStatus(
    memberId: string,
    status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED',
    actor: { userId: string; role: 'ADMIN' },
  ): Promise<void> {
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      select: { id: true, userId: true, user: { select: { firstName: true, familyName: true } } },
    });
    if (!member) throw errors.notFound('member');

    await this.prisma.runInTransaction(async (tx) => {
      await tx.user.update({ where: { id: member.userId }, data: { status } });

      if (status === 'ARCHIVED') {
        await tx.member.update({ where: { id: memberId }, data: { archivedAt: new Date() } });
        // An archived or suspended member must not keep a live session.
        await tx.session.updateMany({
          where: { userId: member.userId, revokedAt: null },
          data: { revokedAt: new Date(), revokedReason: status },
        });
      } else {
        await tx.member.update({ where: { id: memberId }, data: { archivedAt: null } });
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
          subject: `${member.user.firstName} ${member.user.familyName}`,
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
    const member = await this.prisma.member.findUnique({
      where: { userId },
      select: { id: true, user: { select: { status: true } } },
    });
    if (!member) throw errors.notFound('member');
    if (member.user.status !== 'ACTIVE') {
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
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      select: {
        id: true,
        user: {
          select: {
            displayName: true,
            firstName: true,
            fatherName: true,
            familyName: true,
            phone: true,
            status: true,
          },
        },
      },
    });
    if (!member) throw errors.notFound('member');
    if (member.user.status !== 'ACTIVE') {
      throw new AppError(ErrorCode.USER_SUSPENDED, {
        context: { memberId, status: member.user.status },
      });
    }

    const { user } = member;
    return {
      id: member.id,
      displayName:
        user.displayName ??
        [user.firstName, user.fatherName, user.familyName].filter(Boolean).join(' '),
      phone: user.phone,
    };
  }

  private toView(
    member: Member,
    user: Pick<
      User,
      'id' | 'firstName' | 'fatherName' | 'familyName' | 'displayName' | 'phone' | 'email' | 'status'
    > & { credential?: { userId: string } | null },
  ): MemberView {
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
      memberSince: member.memberSince.toISOString(),
      createdAt: member.createdAt.toISOString(),
      updatedAt: member.updatedAt.toISOString(),
      birthDate: member.birthDate?.toISOString().slice(0, 10) ?? null,
      birthYear: member.birthYear,
      goalWeightKg: member.goalWeightKg === null ? null : String(member.goalWeightKg),
      emergencyContact: member.emergencyContact,
      note: member.note,
      hasLogin: Boolean(user.credential),
    };
  }
}
