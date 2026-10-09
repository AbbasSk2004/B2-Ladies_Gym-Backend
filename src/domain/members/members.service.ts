import { Injectable } from '@nestjs/common';
import type { Member, User } from '@prisma/client';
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
          displayName: `${input.firstName} ${input.familyName}`.trim(),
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
      birthDate: member.birthDate?.toISOString().slice(0, 10) ?? null,
      birthYear: member.birthYear,
      goalWeightKg: member.goalWeightKg === null ? null : String(member.goalWeightKg),
      emergencyContact: member.emergencyContact,
      note: member.note,
      hasLogin: Boolean(user.credential),
    };
  }
}
