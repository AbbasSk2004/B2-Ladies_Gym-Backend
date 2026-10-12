import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import type { Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';
import { LockersService } from '../lockers/lockers.service';
import { MembersService } from '../members/members.service';
import { MembershipsService } from '../memberships/memberships.service';
import type { CheckInDto } from './dto/attendance.dto';
import type {
  AdminAttendanceView,
  AttendanceMemberView,
  AttendanceView,
  MembershipBadgeView,
} from './views';

export interface AttendanceActor {
  userId: string;
  role: 'ADMIN' | 'MEMBER';
  ip?: string;
  userAgent?: string;
}

const ATTENDANCE_SELECT = {
  id: true,
  memberId: true,
  checkedInAt: true,
  checkedOutAt: true,
  classSessionId: true,
  forcedCheckout: true,
  recordedById: true,
} as const satisfies Prisma.AttendanceSelect;

const MEMBER_SELECT = {
  id: true,
  user: {
    select: {
      displayName: true,
      firstName: true,
      fatherName: true,
      familyName: true,
      phone: true,
    },
  },
} as const satisfies Prisma.MemberSelect;

/** The joins every attendance view needs, so one shape serves list and detail. */
const VISIT_SELECT = {
  classSession: { select: { title: true } },
  lockerAssignments: {
    // Newest first: at most one is open, and after a release the newest is the
    // key she was handed.
    select: { id: true, releasedAt: true, lockerKey: { select: { id: true, label: true } } },
    orderBy: { assignedAt: 'desc' },
  },
} as const satisfies Prisma.AttendanceSelect;

type VisitSelect = typeof ATTENDANCE_SELECT & typeof VISIT_SELECT;

/** A visit with the joins, but no member — the shape a member may see. */
type VisitRow = Prisma.AttendanceGetPayload<{ select: VisitSelect }>;

/** The desk's shape: the same visit with the member joined in. */
type AdminVisitRow = VisitRow & {
  member: Prisma.MemberGetPayload<{ select: typeof MEMBER_SELECT }>;
};

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly members: MembersService,
    private readonly memberships: MembershipsService,
    private readonly lockers: LockersService,
    private readonly audit: AuditService,
  ) {}

  /* ------------------------------------------------------------------ */
  /* Check out                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * Closes a visit and releases whatever key it held.
   *
   * The update is guarded on `checked_out_at IS NULL`, so a double check-out —
   * two terminals, or an impatient double-click — affects zero rows on the second
   * attempt and is reported as a conflict rather than closing the visit twice
   * with two different timestamps.
   */
  async checkOut(
    attendanceId: string,
    options: { force: boolean },
    actor: AttendanceActor,
  ): Promise<AdminAttendanceView> {
    const now = new Date();

    await this.prisma.runInTransaction(async (tx) => {
      const { count } = await tx.attendance.updateMany({
        where: { id: attendanceId, checkedOutAt: null },
        data: { checkedOutAt: now, ...(options.force ? { forcedCheckout: true } : {}) },
      });

      if (count === 0) {
        const existing = await tx.attendance.findUnique({
          where: { id: attendanceId },
          select: { checkedOutAt: true },
        });
        if (!existing) throw errors.notFound('visit');
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'That visit is already closed',
          context: { attendanceId, checkedOutAt: existing.checkedOutAt?.toISOString() },
        });
      }

      // The key goes back on the board in the same transaction. A released key
      // that still reads as assigned, or an assignment closed twice with two
      // different release times, silently corrupts the history this table exists
      // to keep.
      await this.lockers.releaseForVisit(tx, { attendanceId, actor });

      await this.audit.record(
        {
          action: 'ATTENDANCE_CHECK_OUT',
          entity: 'ATTENDANCE',
          entityId: attendanceId,
          subject: attendanceId,
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          metadata: { forced: options.force },
        },
        tx,
      );
    });

    return this.getForAdmin(attendanceId);
  }

  /* ------------------------------------------------------------------ */
  /* Reading                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * The desk's list: who is inside now, and who has been.
   *
   * The member is joined in rather than left to the client. The frontend resolved
   * names against a member list it held in full; once members are paginated, a
   * client-side join renders blank names for anyone not on the current page.
   */
  async listAdmin(query: {
    page: number;
    pageSize: number;
    skip: number;
    currentlyInside?: boolean;
    memberId?: string;
  }): Promise<Page<AdminAttendanceView>> {
    const where: Prisma.AttendanceWhereInput = {
      ...(query.currentlyInside ? { checkedOutAt: null } : {}),
      ...(query.memberId ? { memberId: query.memberId } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.attendance.findMany({
        where,
        orderBy: [{ checkedInAt: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: query.pageSize,
        select: { ...ATTENDANCE_SELECT, member: { select: MEMBER_SELECT }, ...VISIT_SELECT },
      }),
      this.prisma.attendance.count({ where }),
    ]);

    const badges = await this.memberships.currentForMembers([
      ...new Set(rows.map((row) => row.memberId)),
    ]);

    return {
      items: rows.map((row) => this.toAdminView(row, badges.get(row.memberId) ?? NO_MEMBERSHIP)),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  /** A member's own history. She is resolved from the session, never the body. */
  async listForMember(
    memberId: string,
    query: { page: number; pageSize: number; skip: number },
  ): Promise<Page<AttendanceView>> {
    const where: Prisma.AttendanceWhereInput = { memberId };

    const [rows, total] = await Promise.all([
      this.prisma.attendance.findMany({
        where,
        orderBy: [{ checkedInAt: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: query.pageSize,
        select: { ...ATTENDANCE_SELECT, ...VISIT_SELECT },
      }),
      this.prisma.attendance.count({ where }),
    ]);

    return {
      items: rows.map((row) => this.toView(row)),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  async getForAdmin(attendanceId: string): Promise<AdminAttendanceView> {
    const row = await this.prisma.attendance.findUnique({
      where: { id: attendanceId },
      select: { ...ATTENDANCE_SELECT, member: { select: MEMBER_SELECT }, ...VISIT_SELECT },
    });
    if (!row) throw errors.notFound('visit');

    const badges = await this.memberships.currentForMembers([row.memberId]);
    return this.toAdminView(row, badges.get(row.memberId) ?? NO_MEMBERSHIP);
  }

  /* ------------------------------------------------------------------ */
  /* Check in                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * There is deliberately no method here that writes attendance on behalf of the
   * system.
   *
   * An earlier revision recorded every confirmed place as `ATTENDED` when the
   * session completed, including from the clock-driven sweep. That is wrong in a
   * way that matters: a session ending says the session ended, not that anyone
   * attended, and a member who paid and never came would be recorded as present.
   * Attendance is an observation, and it is made by reception at the door (§7).
   *
   * `ClassEnrollment.status = ATTENDED` is therefore written in exactly one place
   * — the class check-in below.
   */

  /**
   * The check-in transaction, §7.
   *
   * One transaction holds all of it: the member check, the class admission check,
   * the key reservation, the visit insert, the class attendance write and the
   * audit entries. If the key is gone, nothing at all is written — no visit, and
   * no enrollment quietly marked attended.
   *
   * ### A class check-in is an admission decision, not a visit with a label
   *
   * Naming a class means reception is admitting her *to that class*, so three
   * things are verified that open-gym check-in does not care about:
   *
   *   1. she actually holds a place on it — an accepted, non-cancelled enrollment;
   *   2. the class itself is confirmed, because a class nobody has decided will
   *      run is not something to admit anyone to (§3);
   *   3. she owes nothing on it. A plan-covered place is settled by definition,
   *      and this is the case the brief calls out: **a covered member must never be
   *      blocked for the lack of a payment row she was never supposed to have.**
   *      An uncovered place must have been paid — cash at the desk, or a verified
   *      online settlement. Choosing "cash" is not paying.
   *
   * ### One physical visit, however many classes
   *
   * The `attendance` row is the *visit* — she is in the building. Class
   * attendance is recorded on her enrollment. A member who comes for open gym and
   * then takes two classes has one visit and three facts about it, not three
   * visits; her locker stays tied to the visit she is actually on.
   */
  async checkIn(input: CheckInDto, actor: AttendanceActor): Promise<AdminAttendanceView> {
    const now = new Date();

    const attendanceId = await this.prisma.runInTransaction(async (tx) => {
      /**
       * A member whose account is not active is refused inside the transaction,
       * so a suspension landing mid-request cannot slip a visit through. Her
       * *membership* state is read for the response and never consulted for the
       * decision.
       */
      const member = await this.members.requireActiveMember(input.memberId);

      let classSessionId: string | null = null;

      if (input.classSessionId) {
        classSessionId = input.classSessionId;
        await this.admitToClass(tx, input.classSessionId, member.id);
      }

      // Reserved before anything is written: an unavailable key must fail the
      // request without leaving a visit behind. The row stays locked until this
      // transaction ends, so no other check-in can take it in the meantime.
      if (input.lockerKeyId) {
        await this.lockers.lockAssignableKey(tx, input.lockerKeyId);
      }

      /**
       * She may already be inside.
       *
       * Two cases, and they want opposite things. Coming to a *class* while
       * already in the building is ordinary — she has been on the floor since
       * morning — so the open visit is reused and no second visit is invented.
       * Being checked in for open gym a second time is not: the desk needs to be
       * told she is already in rather than shown a screen that silently did
       * nothing, and the partial unique index would refuse it regardless.
       */
      const open = await tx.attendance.findFirst({
        where: { memberId: member.id, checkedOutAt: null },
        select: { id: true, classSessionId: true },
      });

      if (open && classSessionId === null) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'That member is already checked in',
          context: { attendanceId: open.id },
        });
      }

      const attendance = open
        ? await tx.attendance.update({
            where: { id: open.id },
            data: {
              // The first class she came for labels the visit; a later one does
              // not rewrite it, so the visit keeps recording why she arrived.
              ...(open.classSessionId === null ? { classSessionId } : {}),
            },
            select: { id: true },
          })
        : await tx.attendance.create({
            data: {
              memberId: member.id,
              checkedInAt: now,
              classSessionId,
              recordedById: actor.userId,
            },
            select: { id: true },
          });

      if (input.lockerKeyId) {
        await this.lockers.attachKeyToVisit(tx, {
          lockerKeyId: input.lockerKeyId,
          attendanceId: attendance.id,
          memberId: member.id,
          actor,
        });
      }

      await this.audit.record(
        {
          action: 'ATTENDANCE_CHECK_IN',
          entity: 'ATTENDANCE',
          entityId: attendance.id,
          subject: member.displayName,
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          metadata: {
            memberId: member.id,
            classSessionId,
            lockerKeyId: input.lockerKeyId ?? null,
            reusedOpenVisit: open !== null,
          },
        },
        tx,
      );

      return attendance.id;
    });

    return this.getForAdmin(attendanceId);
  }

  /**
   * Admits a member to a class, or says why she cannot be.
   *
   * Marks the place `ATTENDED` — the only write of that status anywhere — with
   * the server's clock and the receptionist who made the call. The guard is on
   * the *status transition*, so a second attempt on the same place changes zero
   * rows and is reported as a conflict rather than recording her twice.
   */
  private async admitToClass(
    tx: Prisma.TransactionClient,
    classSessionId: string,
    memberId: string,
  ): Promise<void> {
    const session = await tx.classSession.findUnique({
      where: { id: classSessionId },
      select: { id: true, status: true },
    });
    if (!session) throw errors.notFound('class');

    if (session.status === 'CANCELLED') {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'That class was cancelled',
        context: { classSessionId },
      });
    }
    if (session.status !== 'CONFIRMED') {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'That class has not been confirmed yet',
        context: { classSessionId, status: session.status },
      });
    }

    const enrollment = await tx.classEnrollment.findFirst({
      where: { sessionId: classSessionId, memberId, status: { not: 'CANCELLED' } },
      select: {
        id: true,
        status: true,
        coveredByPlan: true,
        payments: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { status: true },
        },
      },
    });

    if (!enrollment) {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'That member has no place in this class',
        context: { classSessionId, memberId },
      });
    }

    if (enrollment.status === 'ATTENDED') {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'That member has already been checked in for this class',
        context: { enrollmentId: enrollment.id },
      });
    }

    /**
     * Owing nothing is the normal case for a covered member, and she has no
     * payment row at all — checking for one would lock her out of a class her
     * membership paid for. Only an uncovered place needs settlement evidence.
     */
    if (!enrollment.coveredByPlan) {
      const payment = enrollment.payments[0] ?? null;
      if (!payment || payment.status !== 'PAID') {
        throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
          message: 'That place has not been paid for yet',
          context: { enrollmentId: enrollment.id, paymentStatus: payment?.status ?? null },
        });
      }
    }

    const { count } = await tx.classEnrollment.updateMany({
      // Only a place she still holds can be admitted. `ATTENDED` is excluded by
      // the guard on the read above; `CANCELLED` and `NO_SHOW` are excluded here,
      // so a released place can never be turned into an attendance record.
      where: { id: enrollment.id, status: 'ACCEPTED' },
      data: { status: 'ATTENDED' },
    });

    if (count === 0) {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'That place can no longer be admitted',
        context: { enrollmentId: enrollment.id, status: enrollment.status },
      });
    }
  }

  /* ------------------------------------------------------------------ */

  private toAdminView(row: AdminVisitRow, membership: MembershipBadgeView): AdminAttendanceView {
    return { ...this.toView(row), member: memberView(row.member), membership };
  }

  private toView(row: VisitRow): AttendanceView {
    /**
     * At most one assignment is open; after check-out the newest row is the one
     * she was handed. Newest-first, so the first entry is right either way — and
     * it survives the release, which is what the frontend's nulled fields could
     * not do.
     */
    const assignment = row.lockerAssignments[0] ?? null;

    return {
      id: row.id,
      memberId: row.memberId,
      checkedInAt: row.checkedInAt.toISOString(),
      checkedOutAt: row.checkedOutAt?.toISOString() ?? null,
      isInside: row.checkedOutAt === null,
      classSessionId: row.classSessionId,
      classTitle: row.classSession?.title ?? null,
      locker: assignment
        ? {
            id: assignment.lockerKey.id,
            label: assignment.lockerKey.label,
            releasedAt: assignment.releasedAt?.toISOString() ?? null,
          }
        : null,
      forcedCheckout: row.forcedCheckout,
      recordedById: row.recordedById,
    };
  }
}

const NO_MEMBERSHIP: MembershipBadgeView = {
  status: 'NONE',
  isLapsed: false,
  isExpiringSoon: false,
  endsAt: null,
};

function memberView(member: {
  id: string;
  user: {
    displayName: string | null;
    firstName: string;
    fatherName: string;
    familyName: string;
    phone: string;
  };
}): AttendanceMemberView {
  const { user } = member;
  return {
    id: member.id,
    displayName:
      user.displayName ?? [user.firstName, user.fatherName, user.familyName].filter(Boolean).join(' '),
    phone: user.phone,
  };
}
