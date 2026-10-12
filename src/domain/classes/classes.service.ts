import { Injectable, Logger } from '@nestjs/common';
import type { ClassSessionStatus, Prisma } from '../../generated/prisma/client';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import type { Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ClassPricingService } from './class-pricing.service';
import type { CreateClassDto, UpdateClassDto } from './dto/class.dto';
import { EnrollmentsService } from './enrollments.service';
import type { ClassRecommendation, ClassSessionView } from './views';

/** Payment states that mean money is still owed for a place. */
const OUTSTANDING: Prisma.PaymentWhereInput['status'] = {
  in: ['REQUIRED', 'PENDING', 'PENDING_CASH'],
};

export interface ClassActor {
  userId: string;
  role: 'ADMIN' | 'MEMBER';
  ip?: string;
  userAgent?: string;
}

/**
 * Where a session may move to, and from where.
 *
 * Declared rather than inferred so an illegal transition is a clear 409 instead
 * of a silent state change. `COMPLETED` is reachable from `OPEN` as well as
 * `CONFIRMED` because the auto-completion sweep (§76, Q16) closes sessions whose
 * time has passed whether or not anyone confirmed them — a class that ran is
 * completed regardless of whether it was formally confirmed first.
 */
const ALLOWED_TRANSITIONS: Record<ClassSessionStatus, ClassSessionStatus[]> = {
  DRAFT: ['OPEN', 'CANCELLED'],
  OPEN: ['CONFIRMED', 'CANCELLED', 'COMPLETED'],
  CONFIRMED: ['CANCELLED', 'COMPLETED'],
  CANCELLED: [],
  COMPLETED: [],
};

const AUDIT_FOR_STATUS = {
  OPEN: 'CLASS_OPENED',
  CONFIRMED: 'CLASS_CONFIRMED',
  CANCELLED: 'CLASS_CANCELLED',
  COMPLETED: 'CLASS_COMPLETED',
} as const;

const SESSION_SELECT = {
  id: true,
  title: true,
  description: true,
  coachLabel: true,
  location: true,
  startsAt: true,
  durationMinutes: true,
  enrollmentDeadline: true,
  minParticipants: true,
  maxParticipants: true,
  status: true,
  priceMinor: true,
  currencyCode: true,
  currency: { select: { exponent: true } },
  notes: true,
  createdAt: true,
  cancelledAt: true,
  completedAt: true,
} as const satisfies Prisma.ClassSessionSelect;

/**
 * Sessions that are visible outside the admin application.
 *
 * `DRAFT` is excluded everywhere a member can reach. A draft session is an
 * unfinished thought by the desk, and the audit found the frontend leaking
 * exactly this kind of state through list endpoints that filtered in the view
 * layer instead of the query.
 */
const PUBLIC_STATUSES: ClassSessionStatus[] = ['OPEN', 'CONFIRMED', 'COMPLETED'];

type SessionRow = Prisma.ClassSessionGetPayload<{ select: typeof SESSION_SELECT }>;

@Injectable()
export class ClassesService {
  private readonly logger = new Logger(ClassesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: ClassPricingService,
    private readonly enrollments: EnrollmentsService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  /* ------------------------------------------------------------------ */
  /* Creating and editing                                                */
  /* ------------------------------------------------------------------ */

  async create(input: CreateClassDto, actor: ClassActor): Promise<ClassSessionView> {
    await this.assertCurrencyExists(input.currencyCode);
    this.assertSchedule({
      startsAt: new Date(input.startsAt),
      enrollmentDeadline: new Date(input.enrollmentDeadline),
      minParticipants: input.minParticipants,
      maxParticipants: input.maxParticipants,
    });

    const session = await this.prisma.classSession.create({
      data: {
        title: input.title as unknown as Prisma.InputJsonValue,
        description: input.description as unknown as Prisma.InputJsonValue,
        coachLabel: input.coachLabel as unknown as Prisma.InputJsonValue,
        location: (input.location ?? null) as unknown as Prisma.InputJsonValue,
        startsAt: new Date(input.startsAt),
        durationMinutes: input.durationMinutes,
        enrollmentDeadline: new Date(input.enrollmentDeadline),
        minParticipants: input.minParticipants,
        maxParticipants: input.maxParticipants,
        priceMinor: BigInt(input.priceMinor),
        currencyCode: input.currencyCode,
        notes: input.notes ?? null,
        // Every session starts as a draft. Publishing is a separate, audited act.
        status: 'DRAFT',
      },
      select: SESSION_SELECT,
    });

    await this.audit.record({
      action: 'CLASS_CREATED',
      entity: 'CLASS',
      entityId: session.id,
      subject: localized(session.title),
      actorId: actor.userId,
      actorRole: actor.role,
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: {
        startsAt: session.startsAt.toISOString(),
        priceMinor: session.priceMinor.toString(),
        currency: session.currencyCode,
      },
    });

    return this.toView(session, { enrolledCount: 0, outstandingCount: 0 });
  }

  async update(
    id: string,
    patch: UpdateClassDto,
    actor: ClassActor,
  ): Promise<ClassSessionView> {
    const current = await this.requireSession(id);

    if (current.status === 'CANCELLED' || current.status === 'COMPLETED') {
      // A finished session is history. Editing it would rewrite what members
      // were told they were booking.
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'A cancelled or completed class can no longer be edited',
        context: { status: current.status },
      });
    }

    if (patch.currencyCode) await this.assertCurrencyExists(patch.currencyCode);

    const startsAt = patch.startsAt ? new Date(patch.startsAt) : current.startsAt;
    const enrollmentDeadline = patch.enrollmentDeadline
      ? new Date(patch.enrollmentDeadline)
      : current.enrollmentDeadline;
    const minParticipants = patch.minParticipants ?? current.minParticipants;
    const maxParticipants = patch.maxParticipants ?? current.maxParticipants;

    this.assertSchedule({ startsAt, enrollmentDeadline, minParticipants, maxParticipants });

    /**
     * Shrinking capacity below the places already taken is refused.
     *
     * Otherwise the session would hold more enrollments than it can seat, and
     * `recommendClassDecision` would start suggesting SPLIT for a class nobody
     * overbooked. Growing capacity is always fine.
     */
    if (patch.maxParticipants !== undefined && patch.maxParticipants < current.maxParticipants) {
      const taken = await this.prisma.classEnrollment.count({
        where: { sessionId: id, status: { not: 'CANCELLED' } },
      });
      if (patch.maxParticipants < taken) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'Capacity cannot be lowered below the places already taken',
          context: { taken, requested: patch.maxParticipants },
        });
      }
    }

    const session = await this.prisma.classSession.update({
      where: { id },
      data: {
        ...(patch.title ? { title: patch.title as unknown as Prisma.InputJsonValue } : {}),
        ...(patch.description
          ? { description: patch.description as unknown as Prisma.InputJsonValue }
          : {}),
        ...(patch.coachLabel
          ? { coachLabel: patch.coachLabel as unknown as Prisma.InputJsonValue }
          : {}),
        ...(patch.location !== undefined
          ? { location: patch.location as unknown as Prisma.InputJsonValue }
          : {}),
        ...(patch.startsAt ? { startsAt } : {}),
        ...(patch.durationMinutes ? { durationMinutes: patch.durationMinutes } : {}),
        ...(patch.enrollmentDeadline ? { enrollmentDeadline } : {}),
        ...(patch.minParticipants !== undefined ? { minParticipants } : {}),
        ...(patch.maxParticipants !== undefined ? { maxParticipants } : {}),
        ...(patch.priceMinor ? { priceMinor: BigInt(patch.priceMinor) } : {}),
        ...(patch.currencyCode ? { currencyCode: patch.currencyCode } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
      },
      select: SESSION_SELECT,
    });

    await this.audit.record({
      action: 'CLASS_UPDATED',
      entity: 'CLASS',
      entityId: id,
      subject: localized(session.title),
      actorId: actor.userId,
      actorRole: actor.role,
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
    });

    return this.withCounts(session);
  }

  /* ------------------------------------------------------------------ */
  /* Status transitions                                                  */
  /* ------------------------------------------------------------------ */

  /**
   * Moves a session through its lifecycle.
   *
   * Only an admin reaches this. §38 is explicit that the system never performs
   * the coach's decision: `recommendClassDecision` suggests, and a person acts.
   * Nothing in this codebase confirms, cancels or completes a session on its own
   * except the completion sweep, which closes sessions whose time has already
   * passed — a fact, not a judgement.
   */
  async setStatus(
    id: string,
    status: Exclude<ClassSessionStatus, 'DRAFT'>,
    actor: ClassActor,
  ): Promise<ClassSessionView> {
    await this.requireSession(id);

    return this.prisma.runInTransaction(async (tx) => {
      // Serialise with concurrent enrollment and other transitions on this
      // session. Without it, a member can take the last place at the same
      // moment the session is cancelled.
      await tx.$queryRaw`
        SELECT id FROM class_sessions
        WHERE id = CAST(${id} AS uuid)
        FOR UPDATE
      `;

      const session = await tx.classSession.findUniqueOrThrow({
        where: { id },
        select: SESSION_SELECT,
      });

      if (!ALLOWED_TRANSITIONS[session.status].includes(status)) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: `A ${session.status} class cannot become ${status}`,
          context: { from: session.status, to: status },
        });
      }

      /**
       * The minimum is a real floor, not a hint.
       *
       * §3: a class below its minimum cannot be confirmed. The count is of
       * *accepted* places — everybody holding a seat, whether or not they have
       * paid, because nobody has been asked to pay yet. Cancelled places are not
       * counted, so a cancellation can drop a class back below the line.
       */
      if (status === 'CONFIRMED') {
        const acceptedCount = await tx.classEnrollment.count({
          where: { sessionId: id, status: { not: 'CANCELLED' } },
        });

        if (acceptedCount < session.minParticipants) {
          throw new AppError(ErrorCode.CONFLICT, {
            message: `This class needs ${session.minParticipants} places taken to be confirmed`,
            context: {
              acceptedCount,
              minParticipants: session.minParticipants,
            },
          });
        }
      }

      const now = new Date();
      const updated = await tx.classSession.update({
        where: { id },
        data: {
          status,
          ...(status === 'CANCELLED' ? { cancelledAt: now } : {}),
          ...(status === 'COMPLETED' ? { completedAt: now } : {}),
        },
        select: SESSION_SELECT,
      });

      if (status === 'CONFIRMED') {
        await this.grantPlaces(tx, updated);
      }

      if (status === 'CANCELLED') {
        await this.releasePlaces(tx, id, now);
      }

      await this.audit.record(
        {
          action: AUDIT_FOR_STATUS[status],
          entity: 'CLASS',
          entityId: id,
          subject: localized(updated.title),
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          metadata: { from: session.status, to: status },
        },
        tx,
      );

      await this.notifyEnrolled(tx, id, status, updated);

      const counts = await this.countsFor(tx, id);
      return this.toView(updated, counts);
    });
  }

  /**
   * Raises the fee for the places a newly confirmed class leaves uncovered.
   *
   * ### The class is confirmed, not the people on it
   *
   * Reserving a place is already the acceptance, so confirming a session decides
   * nothing about anybody's enrollment — every place on it is `ACCEPTED` and
   * stays `ACCEPTED`. The only thing a coach's decision creates is the *fee*.
   *
   * **Uncovered places become owed for.** Every accepted place the plan does not
   * cover gets its obligation here, priced from *her* entitlement — two members
   * in one class can owe different amounts, and one may owe nothing. The place
   * has been hers since she reserved it; this is the moment the fee exists.
   *
   * **Covered places are left alone.** Nothing is owed, so there is nothing to
   * raise, and their status does not change — it was already correct.
   *
   * ### Retry-safe
   *
   * Confirming twice must not double-charge anyone, consume an allowance twice,
   * or notify twice. Three separate mechanisms cover that, and each covers a
   * different failure:
   *
   *  - `payments_one_obligation_per_enrollment` in the database, plus
   *    `raiseObligation` returning the existing row, so a second run creates
   *    nothing;
   *  - the allowance is counted from *enrollments*, not payments, so re-running
   *    cannot advance it, and the `coveredByPlan: false` guard means the flag is
   *    only ever flipped once;
   *  - the notification is keyed on the payment, so a repeat is deduped in the
   *    database rather than in a flag here.
   */
  private async grantPlaces(
    tx: Prisma.TransactionClient,
    session: SessionRow,
  ): Promise<void> {
    const accepted = await tx.classEnrollment.findMany({
      where: { sessionId: session.id, status: 'ACCEPTED' },
      select: { id: true, memberId: true, coveredByPlan: true },
    });

    if (accepted.length === 0) return;

    /**
     * Stamp the places the decision has now reached.
     *
     * `confirmedAt` is the enrollment's record of when it joined a confirmed
     * class. The session has no column of its own for this, and a place booked
     * late is stamped at reservation for the same reason. Conditional on the
     * column being empty, so a re-run cannot move the timestamp forward.
     */
    await tx.classEnrollment.updateMany({
      where: { sessionId: session.id, status: 'ACCEPTED', confirmedAt: null },
      data: { confirmedAt: new Date() },
    });

    for (const enrollment of accepted) {
      // Already covered when she reserved it. The allowance was consumed then
      // and nothing was ever owed.
      if (enrollment.coveredByPlan) continue;

      /**
       * Priced from the snapshot frozen when the subscription was bought, which is
       * what stops a plan edit from repricing a place booked inside a period
       * somebody already paid for.
       *
       * Re-resolving can still differ from request time in exactly one way: she
       * bought a membership between reserving the place and the coach confirming
       * the class. When that membership covers the class she is not charged for
       * it, and the place is marked covered so her allowance accounting stays
       * truthful — the alternative is a zero-value obligation, which §4 forbids
       * and which would leave a "payment" on her record for nothing.
       */
      const price = await this.pricing.resolveForMember(tx, enrollment.memberId, session, {
        lockAllowance: true,
      });

      if (price.coveredByPlan) {
        await tx.classEnrollment.updateMany({
          where: { id: enrollment.id, coveredByPlan: false },
          data: { coveredByPlan: true },
        });
        continue;
      }

      // A plan that names a zero per-class price still owes nothing.
      if (price.amountMinor === 0n) continue;

      await this.enrollments.raiseObligation(
        tx,
        {
          id: enrollment.id,
          memberId: enrollment.memberId,
          sessionId: session.id,
          sessionTitle: session.title as Prisma.InputJsonValue,
        },
        { amountMinor: price.amountMinor, currencyCode: price.currencyCode },
        null,
      );
    }
  }

  /**
   * Cancels the places on a cancelled session.
   *
   * The frontend left them alone, which produced a live place on a cancelled
   * class — a member shown as attending something that is not happening. An
   * unpaid obligation dies with the booking; a paid one is left for the gym to
   * refund out of band, exactly as cancelling a membership does.
   *
   * An `ATTENDED` place is deliberately left as it is. Somebody was admitted to
   * that class, and a cancellation afterwards does not un-admit her; rewriting it
   * would be the same kind of history-editing that this whole correction removes.
   */
  private async releasePlaces(
    tx: Prisma.TransactionClient,
    sessionId: string,
    now: Date,
  ): Promise<void> {
    await tx.classEnrollment.updateMany({
      where: { sessionId, status: 'ACCEPTED' },
      data: { status: 'CANCELLED', cancelledAt: now },
    });

    await tx.payment.updateMany({
      where: {
        enrollmentId: { in: await this.enrollmentIds(tx, sessionId) },
        status: { in: ['REQUIRED', 'PENDING', 'PENDING_CASH'] },
      },
      data: { status: 'CANCELLED' },
    });
  }

  private async enrollmentIds(
    tx: Prisma.TransactionClient,
    sessionId: string,
  ): Promise<string[]> {
    const rows = await tx.classEnrollment.findMany({
      where: { sessionId },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  private async notifyEnrolled(
    tx: Prisma.TransactionClient,
    sessionId: string,
    status: Exclude<ClassSessionStatus, 'DRAFT'>,
    session: SessionRow,
  ): Promise<void> {
    const type =
      status === 'CONFIRMED' ? 'CLASS_CONFIRMED' : status === 'CANCELLED' ? 'CLASS_CANCELLED' : null;
    if (!type) return;

    const enrolled = await tx.classEnrollment.findMany({
      where: { sessionId, status: { not: 'CANCELLED' } },
      select: { memberId: true },
    });

    for (const { memberId } of enrolled) {
      await this.notifications.push(tx, {
        memberId,
        type,
        // Keyed on the session, so a re-run cannot produce a second notice for
        // the same decision.
        dedupeKey: sessionId,
        data: { classSessionId: sessionId, subject: session.title as Prisma.InputJsonValue },
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Completion — a scheduled job, never a side effect of a read         */
  /* ------------------------------------------------------------------ */

  /**
   * Closes sessions whose time has passed.
   *
   * A session is over when `startsAt + durationMinutes` is in the past. That is a
   * computed instant rather than a column, so the candidates are fetched and
   * filtered here — bounded by the sessions currently `OPEN` or `CONFIRMED`,
   * which the sweep itself keeps small.
   *
   * **It records no attendance, and it marks nobody.** Whether a member turned up
   * is something reception observes at the door and writes down; a session ending
   * says only that the session ended. Deriving attendance from it would invent a
   * fact about every absent member, and there is no clock that can tell the
   * difference between a woman who attended and one who did not.
   *
   * Idempotent: the conditional update matches nothing on a second run.
   */
  async completeDue(now: Date = new Date()): Promise<number> {
    const candidates = await this.prisma.classSession.findMany({
      where: { status: { in: ['OPEN', 'CONFIRMED'] } },
      select: { id: true, startsAt: true, durationMinutes: true },
    });

    const finished = candidates.filter(
      (session) =>
        session.startsAt.getTime() + session.durationMinutes * 60_000 <= now.getTime(),
    );
    if (finished.length === 0) return 0;

    const { count } = await this.prisma.classSession.updateMany({
      where: {
        id: { in: finished.map((session) => session.id) },
        status: { in: ['OPEN', 'CONFIRMED'] },
      },
      data: { status: 'COMPLETED', completedAt: now },
    });

    if (count > 0) {
      this.logger.log(`class-completion: ${count} session(s) closed`);
    }
    return count;
  }

  /* ------------------------------------------------------------------ */
  /* Reading                                                             */
  /* ------------------------------------------------------------------ */

  async listPublic(query: {
    page: number;
    pageSize: number;
    skip: number;
  }): Promise<Page<ClassSessionView>> {
    return this.list({ ...query, statuses: PUBLIC_STATUSES });
  }

  async listAdmin(query: {
    page: number;
    pageSize: number;
    skip: number;
    status?: ClassSessionStatus;
  }): Promise<Page<ClassSessionView>> {
    return this.list({
      ...query,
      ...(query.status ? { statuses: [query.status] } : {}),
    });
  }

  private async list(query: {
    page: number;
    pageSize: number;
    skip: number;
    statuses?: ClassSessionStatus[];
  }): Promise<Page<ClassSessionView>> {
    const where: Prisma.ClassSessionWhereInput = query.statuses
      ? { status: { in: query.statuses } }
      : {};

    const [total, rows] = await Promise.all([
      this.prisma.classSession.count({ where }),
      this.prisma.classSession.findMany({
        where,
        orderBy: { startsAt: 'desc' },
        skip: query.skip,
        take: query.pageSize,
        select: {
          ...SESSION_SELECT,
          _count: {
            select: {
              enrollments: { where: { status: { not: 'CANCELLED' } } },
            },
          },
        },
      }),
    ]);

    const outstanding = await this.outstandingCounts(rows.map((row) => row.id));

    return {
      items: rows.map((row) =>
        this.toView(row, {
          enrolledCount: row._count.enrollments,
          outstandingCount: outstanding.get(row.id) ?? 0,
        }),
      ),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  /** Public or member-facing detail. A draft session is a 404, not a hidden row. */
  async getPublic(id: string): Promise<ClassSessionView> {
    const session = await this.prisma.classSession.findFirst({
      where: { id, status: { in: PUBLIC_STATUSES } },
      select: SESSION_SELECT,
    });
    if (!session) throw errors.notFound('class');
    return this.withCounts(session);
  }

  async getAdmin(id: string): Promise<ClassSessionView> {
    return this.withCounts(await this.requireSession(id));
  }

  private async requireSession(id: string): Promise<SessionRow> {
    const session = await this.prisma.classSession.findUnique({
      where: { id },
      select: SESSION_SELECT,
    });
    if (!session) throw errors.notFound('class');
    return session;
  }

  /* ------------------------------------------------------------------ */
  /* Derived values                                                      */
  /* ------------------------------------------------------------------ */

  private async withCounts(session: SessionRow): Promise<ClassSessionView> {
    // The injected client, not `this.prisma.client` — see the note in
    // `EnrollmentsService.eligibility` for why that getter is unusable.
    const counts = await this.countsFor(this.prisma, session.id);
    return this.toView(session, counts);
  }

  private async countsFor(
    client: Prisma.TransactionClient,
    sessionId: string,
  ): Promise<{ enrolledCount: number; outstandingCount: number }> {
    const enrolledCount = await client.classEnrollment.count({
      where: { sessionId, status: { not: 'CANCELLED' } },
    });
    const outstandingCount = await client.classEnrollment.count({
      where: { sessionId, status: { not: 'CANCELLED' }, payments: { some: { status: OUTSTANDING } } },
    });
    return { enrolledCount, outstandingCount };
  }

  /** One grouped query for a page of sessions, rather than one per row. */
  private async outstandingCounts(sessionIds: string[]): Promise<Map<string, number>> {
    if (sessionIds.length === 0) return new Map();

    const rows = await this.prisma.classEnrollment.groupBy({
      by: ['sessionId'],
      where: {
        sessionId: { in: sessionIds },
        status: { not: 'CANCELLED' },
        payments: { some: { status: OUTSTANDING } },
      },
      _count: { _all: true },
    });

    return new Map(rows.map((row) => [row.sessionId, row._count._all]));
  }

  private toView(
    session: SessionRow,
    counts: { enrolledCount: number; outstandingCount: number },
  ): ClassSessionView {
    const endsAt = new Date(session.startsAt.getTime() + session.durationMinutes * 60_000);
    const now = Date.now();

    return {
      id: session.id,
      title: session.title,
      description: session.description,
      coachLabel: session.coachLabel,
      location: session.location,
      startsAt: session.startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
      durationMinutes: session.durationMinutes,
      enrollmentDeadline: session.enrollmentDeadline.toISOString(),
      minParticipants: session.minParticipants,
      maxParticipants: session.maxParticipants,
      status: session.status,
      priceMinor: session.priceMinor.toString(),
      currencyCode: session.currencyCode,
      currencyExponent: session.currency.exponent,
      notes: session.notes,
      createdAt: session.createdAt.toISOString(),
      cancelledAt: session.cancelledAt?.toISOString() ?? null,
      completedAt: session.completedAt?.toISOString() ?? null,
      enrolledCount: counts.enrolledCount,
      outstandingCount: counts.outstandingCount,
      recommendation: recommendClassDecision(session, counts.enrolledCount),
      /**
       * Seats left. Clamped at zero because a session's capacity can be edited
       * downwards after places are taken, and a negative number on a screen the
       * coach reads under time pressure helps nobody.
       */
      remainingSeats: Math.max(0, session.maxParticipants - counts.enrolledCount),
      /**
       * Whether the session is at or past its minimum and may be confirmed.
       *
       * The same condition the confirmation endpoint enforces, exposed so the
       * coach screen can enable the button rather than let her press it and get a
       * conflict back. The server is still the authority — this is a courtesy for
       * the UI, and the check that matters happens under the row lock.
       */
      canConfirm:
        session.status === 'OPEN' && counts.enrolledCount >= session.minParticipants,
      isOpenForEnrollment:
        (session.status === 'OPEN' || session.status === 'CONFIRMED') &&
        session.startsAt.getTime() > now &&
        session.enrollmentDeadline.getTime() > now &&
        counts.enrolledCount < session.maxParticipants,
    };
  }

  /* ------------------------------------------------------------------ */

  private assertSchedule(input: {
    startsAt: Date;
    enrollmentDeadline: Date;
    minParticipants: number;
    maxParticipants: number;
  }): void {
    const details: Record<string, string[]> = {};

    if (Number.isNaN(input.startsAt.getTime())) details['startsAt'] = ['isDate'];
    if (Number.isNaN(input.enrollmentDeadline.getTime())) {
      details['enrollmentDeadline'] = ['isDate'];
    }
    if (input.maxParticipants < input.minParticipants) {
      details['maxParticipants'] = ['isMinGreaterThanMax'];
    }
    if (
      !Number.isNaN(input.startsAt.getTime()) &&
      !Number.isNaN(input.enrollmentDeadline.getTime()) &&
      input.enrollmentDeadline.getTime() > input.startsAt.getTime()
    ) {
      details['enrollmentDeadline'] = ['isBeforeStart'];
    }

    // The CHECK constraints enforce all of this too. Checking here as well turns
    // a constraint violation into a field-level 422 with a usable message
    // instead of a generic conflict.
    if (Object.keys(details).length > 0) throw errors.validation(details);
  }

  private async assertCurrencyExists(code: string): Promise<void> {
    const currency = await this.prisma.currency.findUnique({
      where: { code },
      select: { code: true },
    });
    if (!currency) throw errors.validation({ currencyCode: ['isIn'] });
  }
}

/**
 * Suggest what the coach should do with an open session.
 *
 * A suggestion and nothing more. `SPLIT` is surfaced because the frontend
 * suggests it, but split groups are not implemented — §38 defers them, and a
 * recommendation that quietly created a second session would be the system
 * making the coach's decision.
 */
export function recommendClassDecision(
  session: { status: ClassSessionStatus; minParticipants: number; maxParticipants: number },
  enrolledCount: number,
): ClassRecommendation {
  if (session.status !== 'OPEN') return 'NONE';
  if (enrolledCount > session.maxParticipants) return 'SPLIT';
  if (enrolledCount >= session.minParticipants) return 'CONFIRM';
  return 'CANCEL';
}

function localized(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null;
  const en = (value as Record<string, unknown>)['en'];
  return typeof en === 'string' ? en.slice(0, 255) : null;
}
