import { Injectable } from '@nestjs/common';
import type {
  Attendance,
  ClassSession,
  LockerAssignment,
  LockerKey,
  Member,
  User,
} from '../../core/prisma/types';
import { asTimestamp, asVarchar } from '../../core/prisma/types';
import type { TxContext } from '../../core/prisma/db';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import type { Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';
import { toIso } from '../../core/util/dates';
import { normalizeSearch } from '../../core/util/normalize';
import { escapeLikePattern } from '../../core/util/sql';
import { LockersService } from '../lockers/lockers.service';
import { MembersService } from '../members/members.service';
import { MembershipsService } from '../memberships/memberships.service';
import { isSubscriptionUsable } from '../memberships/subscription-period';
import type { CheckInDto, CheckOutDto, UpdateAttendanceDto } from './dto/attendance.dto';
import { validateVisitOrder, validateVisitTime, visitDateRange } from './attendance-time';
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

/** Enough of a member to label a visit. */
type MemberHolder = Pick<Member, 'id'> & {
  user: Pick<User, 'displayName' | 'firstName' | 'fatherName' | 'familyName' | 'phone'> | null;
};

/** The assignment branch every visit view carries. */
type VisitAssignment = Pick<LockerAssignment, 'id' | 'releasedAt'> & {
  lockerKey: Pick<LockerKey, 'id' | 'label'> | null;
};

/** A visit with the joins, but no member — the shape a member may see. */
type VisitRow = Pick<
  Attendance,
  | 'id'
  | 'memberId'
  | 'checkedInAt'
  | 'checkedOutAt'
  | 'classSessionId'
  | 'forcedCheckout'
  | 'recordedById'
  | 'subscriptionId'
  | 'planId'
  | 'planNameSnapshot'
  | 'lockerKeyLabelSnapshot'
> & {
  classSession: Pick<ClassSession, 'title'> | null;
  lockerAssignments: VisitAssignment[];
};

/** The desk's shape: the same visit with the member joined in. */
type AdminVisitRow = VisitRow & { member: MemberHolder | null };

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
    options: CheckOutDto,
    actor: AttendanceActor,
  ): Promise<AdminAttendanceView> {
    const now = new Date();
    const checkedOutAt = validateVisitTime(options.checkedOutAt ?? now, 'checkedOutAt', now);

    await this.prisma.runInTransaction(async (tx) => {
      const visit = await this.lockVisit(tx, attendanceId);
      if (visit.checkedOutAt !== null) {
        throw new AppError(ErrorCode.INVALID_STATE, { message: 'That visit is already closed' });
      }
      validateVisitOrder(new Date(visit.checkedInAt), checkedOutAt);
      const assignment = await tx.orm.public.LockerAssignments
        .where({ attendanceId }).where((row) => row.releasedAt.isNull())
        .include('lockerKey', (key) => key.select('label')).first();
      const count = await tx.orm.public.Attendance
        .where((attendance) => attendance.id.eq(attendanceId))
        .where((attendance) => attendance.checkedOutAt.isNull())
        .updateAndCount({
          checkedOutAt: asTimestamp<NonNullable<Attendance['checkedOutAt']>>(checkedOutAt),
          ...(assignment ? { lockerKeyLabelSnapshot: assignment.lockerKey!.label } : {}),
        });

      if (count === 0) {
        const existing = await tx.orm.public.Attendance
          .select('checkedOutAt')
          .first({ id: attendanceId });
        if (!existing) throw errors.notFound('visit');
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'That visit is already closed',
          context: { attendanceId, checkedOutAt: toIso(existing.checkedOutAt) },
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
          metadata: { checkedOutAt: checkedOutAt.toISOString() },
        },
        tx,
      );
    });

    return this.getForAdmin(attendanceId);
  }

  /** Lock the visit first, so all floor mutations use the same lock order. */
  private async lockVisit(tx: TxContext, attendanceId: string) {
    const visit = await tx.orm.public.Attendance.where({ id: attendanceId }).forUpdate().first();
    if (!visit) throw errors.notFound('visit');
    return visit;
  }

  private async requireSubscription(tx: TxContext, subscriptionId: string, memberId: string, active: boolean) {
    const subscription = await tx.orm.public.Subscriptions
      .where({ id: subscriptionId })
      .select('id', 'memberId', 'planId', 'planNameSnapshot', 'status', 'startsAt', 'endsAt', 'paidPeriodStartsAt')
      .forUpdate()
      .first();
    if (!subscription || subscription.memberId !== memberId || (active && !isSubscriptionUsable(subscription))) {
      throw new AppError(ErrorCode.MEMBERSHIP_NOT_ACTIVE, {
        message: 'Choose an active membership belonging to this member',
        details: { subscriptionId: ['activeMembership'] },
      });
    }
    return subscription;
  }

  async update(attendanceId: string, input: UpdateAttendanceDto, actor: AttendanceActor): Promise<AdminAttendanceView> {
    const now = new Date();
    await this.prisma.runInTransaction(async (tx) => {
      const visit = await this.lockVisit(tx, attendanceId);
      const active = visit.checkedOutAt === null;
      if ((active && (input.checkedOutAt !== undefined || input.lockerKeyLabel !== undefined)) ||
          (!active && input.lockerKeyId !== undefined)) {
        throw new AppError(ErrorCode.INVALID_STATE, { message: 'That visit state changed; reopen the edit form' });
      }
      const checkedInAt = validateVisitTime(input.checkedInAt ?? visit.checkedInAt, 'checkedInAt', now);
      const checkedOutAt = active ? null : validateVisitTime(input.checkedOutAt ?? visit.checkedOutAt!, 'checkedOutAt', now);
      if (checkedOutAt) validateVisitOrder(checkedInAt, checkedOutAt);
      const subscription = input.subscriptionId === undefined ? null :
        await this.requireSubscription(tx, input.subscriptionId, visit.memberId, active);

      let keySnapshot: string | undefined;
      if (active && input.lockerKeyId !== undefined) {
        const current = await tx.orm.public.LockerAssignments
          .where({ attendanceId }).where((row) => row.releasedAt.isNull())
          .select('lockerKeyId').first();
        if ((current?.lockerKeyId ?? null) !== input.lockerKeyId) {
          const nextKey = input.lockerKeyId ? await this.lockers.lockAssignableKey(tx, input.lockerKeyId) : null;
          await this.lockers.releaseForVisit(tx, { attendanceId, actor });
          if (nextKey) {
            await this.lockers.attachKeyToVisit(tx, { lockerKeyId: nextKey.id, attendanceId, memberId: visit.memberId, actor });
          }
          keySnapshot = nextKey?.label ?? '';
        }
      } else if (!active && input.lockerKeyLabel !== undefined) {
        keySnapshot = input.lockerKeyLabel?.trim() ?? '';
      }

      await tx.orm.public.Attendance.where({ id: attendanceId }).update({
        checkedInAt: asTimestamp<Attendance['checkedInAt']>(checkedInAt),
        ...(checkedOutAt ? { checkedOutAt: asTimestamp<NonNullable<Attendance['checkedOutAt']>>(checkedOutAt) } : {}),
        ...(subscription ? { subscriptionId: subscription.id, planId: subscription.planId, planNameSnapshot: subscription.planNameSnapshot } : {}),
        ...(keySnapshot === undefined ? {} : { lockerKeyLabelSnapshot: asVarchar<32>(keySnapshot) }),
      });
      await this.audit.record({
        action: 'ATTENDANCE_UPDATED', entity: 'ATTENDANCE', entityId: attendanceId,
        actorId: actor.userId, actorRole: actor.role, ip: actor.ip ?? null, userAgent: actor.userAgent ?? null,
        metadata: { memberId: visit.memberId, checkedInAt: checkedInAt.toISOString(), checkedOutAt: checkedOutAt?.toISOString() ?? null,
          subscriptionId: subscription?.id ?? visit.subscriptionId, lockerKeyLabel: keySnapshot ?? visit.lockerKeyLabelSnapshot },
      }, tx);
    });
    return this.getForAdmin(attendanceId);
  }

  async delete(attendanceId: string, actor: AttendanceActor): Promise<void> {
    await this.prisma.runInTransaction(async (tx) => {
      const visit = await this.lockVisit(tx, attendanceId);
      await this.lockers.releaseForVisit(tx, { attendanceId, actor });
      // Assignment rows depend on this visit. Remove only its rows, leaving
      // every other visit and the physical locker keys untouched.
      await tx.orm.public.LockerAssignments.where({ attendanceId }).deleteAndCount();
      await tx.orm.public.Attendance.where({ id: attendanceId }).deleteAndCount();
      await this.audit.record({
        action: 'ATTENDANCE_DELETED', entity: 'ATTENDANCE', entityId: attendanceId,
        actorId: actor.userId, actorRole: actor.role, ip: actor.ip ?? null, userAgent: actor.userAgent ?? null,
        metadata: { memberId: visit.memberId, checkedInAt: toIso(visit.checkedInAt), checkedOutAt: toIso(visit.checkedOutAt),
          subscriptionId: visit.subscriptionId, planId: visit.planId, planNameSnapshot: visit.planNameSnapshot },
      }, tx);
    });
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
    planId?: string;
    subscriptionId?: string;
    history?: 'recent' | 'record';
    from?: string;
    to?: string;
    q?: string;
  }): Promise<Page<AdminAttendanceView>> {
    const memberId = query.memberId;
    let visits = this.prisma.orm.public.Attendance;
    if (query.currentlyInside) {
      visits = visits.where((attendance) => attendance.checkedOutAt.isNull());
    } else if (query.history || query.currentlyInside === false) {
      visits = visits.where((attendance) => attendance.checkedOutAt.isNotNull());
    }
    if (memberId) {
      visits = visits.where((attendance) => attendance.memberId.eq(memberId));
    }
    if (query.planId) {
      const planId = query.planId;
      visits = visits.where((attendance) => attendance.planId.eq(planId));
    }
    if (query.subscriptionId) {
      const subscriptionId = query.subscriptionId;
      visits = visits.where((attendance) => attendance.subscriptionId.eq(subscriptionId));
    }
    const range = visitDateRange(query);
    if (range) {
      visits = visits.where((attendance) => attendance.checkedInAt.gte(asTimestamp<Attendance['checkedInAt']>(range.from)))
        .where((attendance) => attendance.checkedInAt.lt(asTimestamp<Attendance['checkedInAt']>(range.to)));
    }
    const term = normalizeSearch(query.q);
    if (term) {
      const escaped = escapeLikePattern(term);
      const matchingMembers = this.prisma.raw.sql`
        SELECT m.id FROM members m JOIN users u ON u.id = m.user_id
        WHERE lower(u.first_name || ' ' || u.father_name || ' ' || u.family_name)
          LIKE '%' || lower(${escaped}) || '%' ESCAPE '\\'
        OR lower(u.display_name) LIKE '%' || lower(${escaped}) || '%' ESCAPE '\\'
      `.returnsRow({ id: 'pg/uuid@1' });
      visits = visits.where((attendance) => this.prisma.raw.sql`${attendance.memberId} IN (${matchingMembers})`
        .returns('pg/bool@1').buildAst());
    }

    const [rows, counted] = await Promise.all([
      visits
        .select(
          'id',
          'memberId',
          'checkedInAt',
          'checkedOutAt',
          'classSessionId',
          'forcedCheckout',
          'recordedById',
          'subscriptionId',
          'planId',
          'planNameSnapshot',
          'lockerKeyLabelSnapshot',
        )
        .include('member', (member) =>
          member
            .select('id')
            .include('user', (user) =>
              user.select('displayName', 'firstName', 'fatherName', 'familyName', 'phone'),
            ),
        )
        .include('classSession', (session) => session.select('title'))
        .include('lockerAssignments', (assignment) =>
          // Newest first: at most one is open, and after a release the newest is
          // the key she was handed.
          assignment
            .select('id', 'releasedAt')
            .include('lockerKey', (key) => key.select('id', 'label'))
            .orderBy((row) => row.assignedAt.desc()),
        )
        .orderBy([
          (attendance) => attendance.checkedInAt.desc(),
          (attendance) => attendance.id.desc(),
        ])
        .offset(query.skip)
        .limit(query.pageSize)
        .all(),
      visits.aggregate((aggregate) => ({ total: aggregate.count() })),
    ]);
    const total = counted.total;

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
    const visits = this.prisma.orm.public.Attendance.where((attendance) =>
      attendance.memberId.eq(memberId),
    );

    const [rows, counted] = await Promise.all([
      visits
        .select(
          'id',
          'memberId',
          'checkedInAt',
          'checkedOutAt',
          'classSessionId',
          'forcedCheckout',
          'recordedById',
          'subscriptionId',
          'planId',
          'planNameSnapshot',
          'lockerKeyLabelSnapshot',
        )
        .include('classSession', (session) => session.select('title'))
        .include('lockerAssignments', (assignment) =>
          assignment
            .select('id', 'releasedAt')
            .include('lockerKey', (key) => key.select('id', 'label'))
            .orderBy((row) => row.assignedAt.desc()),
        )
        .orderBy([
          (attendance) => attendance.checkedInAt.desc(),
          (attendance) => attendance.id.desc(),
        ])
        .offset(query.skip)
        .limit(query.pageSize)
        .all(),
      visits.aggregate((aggregate) => ({ total: aggregate.count() })),
    ]);
    const total = counted.total;

    return {
      items: rows.map((row) => this.toView(row)),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  async getForAdmin(attendanceId: string): Promise<AdminAttendanceView> {
    const row = await this.prisma.orm.public.Attendance
      .select(
        'id',
        'memberId',
        'checkedInAt',
        'checkedOutAt',
        'classSessionId',
        'forcedCheckout',
        'recordedById',
        'subscriptionId',
        'planId',
        'planNameSnapshot',
        'lockerKeyLabelSnapshot',
      )
      .include('member', (member) =>
        member
          .select('id')
          .include('user', (user) =>
            user.select('displayName', 'firstName', 'fatherName', 'familyName', 'phone'),
          ),
      )
      .include('classSession', (session) => session.select('title'))
      .include('lockerAssignments', (assignment) =>
        assignment
          .select('id', 'releasedAt')
          .include('lockerKey', (key) => key.select('id', 'label'))
          .orderBy((row) => row.assignedAt.desc()),
      )
      .first({ id: attendanceId });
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
    const checkedInAt = validateVisitTime(input.checkedInAt ?? now, 'checkedInAt', now);

    const attendanceId = await this.prisma.runInTransaction(async (tx) => {
      /**
       * A member whose account is not active is refused inside the transaction,
       * so a suspension landing mid-request cannot slip a visit through. Her
       * selected subscription must also be ACTIVE and belong to her.
       */
      const member = await this.members.requireActiveMember(input.memberId, tx);
      const open = await tx.orm.public.Attendance
        .where((attendance) => attendance.memberId.eq(member.id))
        .where((attendance) => attendance.checkedOutAt.isNull())
        .select('id', 'classSessionId')
        .forUpdate()
        .first();
      if (open && !input.classSessionId) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'That member is already checked in', context: { attendanceId: open.id },
        });
      }
      const subscription = await this.requireSubscription(tx, input.subscriptionId, member.id, true);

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
      const attendance = open
        ? open.classSessionId === null
          ? // The first class she came for labels the visit; a later one does
            // not rewrite it, so the visit keeps recording why she arrived.
            (await tx.orm.public.Attendance
              .where({ id: open.id })
              .select('id')
              .update({ classSessionId }))!
          : // Nothing to write — the visit is already labelled. Issuing the
            // update anyway would return null: ORM 8 treats an empty payload as
            // no row, where Prisma 6 returned the row it matched. The row was
            // read above in this same transaction, so `open` is it.
            open
        : await tx.orm.public.Attendance.select('id').create({
            memberId: member.id,
            checkedInAt: asTimestamp<Attendance['checkedInAt']>(checkedInAt),
            subscriptionId: subscription.id,
            planId: subscription.planId,
            planNameSnapshot: subscription.planNameSnapshot,
            lockerKeyLabelSnapshot: asVarchar<32>(''),
            classSessionId,
            recordedById: actor.userId,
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
            subscriptionId: subscription.id,
            planId: subscription.planId,
            checkedInAt: checkedInAt.toISOString(),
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
    tx: TxContext,
    classSessionId: string,
    memberId: string,
  ): Promise<void> {
    const session = await tx.orm.public.ClassSessions
      .select('id', 'status', 'startsAt', 'durationMinutes')
      .first({ id: classSessionId });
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
    const endsAt = new Date(new Date(session.startsAt).getTime() + session.durationMinutes * 60_000);
    if (endsAt.getTime() <= Date.now()) {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'That class has already ended',
        context: { classSessionId, endsAt: endsAt.toISOString() },
      });
    }

    const enrollment = await tx.orm.public.ClassEnrollments
      .where((row) => row.sessionId.eq(classSessionId))
      .where((row) => row.memberId.eq(memberId))
      .where((row) => row.status.neq('CANCELLED'))
      .select('id', 'status', 'coveredByPlan')
      .include('payments', (payment) =>
        payment.orderBy((row) => row.createdAt.desc()).limit(1).select('status'),
      )
      .first();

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

    const count = await tx.orm.public.ClassEnrollments
      // Only a place she still holds can be admitted. `ATTENDED` is excluded by
      // the guard on the read above; `CANCELLED` and `NO_SHOW` are excluded here,
      // so a released place can never be turned into an attendance record.
      .where((row) => row.id.eq(enrollment.id))
      .where((row) => row.status.eq('ACCEPTED'))
      .updateAndCount({ status: 'ATTENDED' });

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
    const assignment = row.checkedOutAt === null
      ? row.lockerAssignments.find((item) => item.releasedAt === null) ?? null
      : row.lockerAssignments[0] ?? null;
    const label = row.checkedOutAt === null
      ? assignment?.lockerKey?.label ?? null
      : row.lockerKeyLabelSnapshot ?? assignment?.lockerKey?.label ?? null;

    return {
      id: row.id,
      memberId: row.memberId,
      checkedInAt: toIso(row.checkedInAt),
      checkedOutAt: toIso(row.checkedOutAt),
      isInside: row.checkedOutAt === null,
      subscriptionId: row.subscriptionId,
      planId: row.planId,
      planNameSnapshot: row.planNameSnapshot,
      classSessionId: row.classSessionId,
      classTitle: row.classSession?.title ?? null,
      locker: label
        ? {
            id: assignment?.lockerKey?.id ?? null,
            label,
            releasedAt: assignment ? toIso(assignment.releasedAt) : toIso(row.checkedOutAt),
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

function memberView(member: MemberHolder | null): AttendanceMemberView | null {
  if (!member) return null;
  const user = member.user!;
  return {
    id: member.id,
    displayName:
      user.displayName ?? [user.firstName, user.fatherName, user.familyName].filter(Boolean).join(' '),
    phone: user.phone,
  };
}
