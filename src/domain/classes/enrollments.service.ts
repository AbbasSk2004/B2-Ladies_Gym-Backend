import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import type { ClassSessionStatus, EnrollmentStatus, PaymentMethod, PaymentStatus } from '../../generated/prisma/client';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode, JoinBlockedReason } from '../../core/errors/error-codes';
import type { Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentEvents, type PaymentSettledEvent } from '../payments/payment-events';
import { PaymentsService } from '../payments/payments.service';
import type { PaymentProvider } from '../payments/payment-provider';
import { ClassPricingService, type PriceResolution } from './class-pricing.service';
import type { AdminEnrollmentView, AdminEnrollmentDetailView, ClassEligibilityView, EnrollmentView, MyEnrollmentView } from './views';

const ENROLLMENT_SELECT = {
  id: true,
  sessionId: true,
  memberId: true,
  status: true,
  coveredByPlan: true,
  source: true,
  requestedAt: true,
  approvedAt: true,
  confirmedAt: true,
  cancelledAt: true,
  payments: {
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { id: true, status: true, amountMinor: true, currencyCode: true },
  },
} as const satisfies Prisma.ClassEnrollmentSelect;

type EnrollmentRow = Prisma.ClassEnrollmentGetPayload<{ select: typeof ENROLLMENT_SELECT }>;

export interface EnrollmentActor {
  userId: string;
  role: 'ADMIN' | 'MEMBER';
  ip?: string;
  userAgent?: string;
}

/**
 * Joining, leaving, and paying for a place in a class.
 *
 * ### Reserving is immediate, and the seat is taken at once
 *
 * A member who qualifies has a place when this returns. Nothing waits on a coach
 * approving her individually; the coach's decision is about the *class* — whether
 * it will run — and that is a separate act on a separate row (§3). Capacity is
 * therefore real: the count the coach sees is the count of people who hold seats.
 *
 * ### One accepted state, whatever pays for it
 *
 * A live place is always `ACCEPTED`. It is not `APPROVED` when she will pay and
 * `CONFIRMED` when her plan covers it — that split made the enrollment status a
 * report about the fee, and made a covered place read as though the coach had
 * confirmed the class. `coveredByPlan` says who pays; `status` says she has a
 * place. Neither is derived from the other.
 *
 * ### Capacity is enforced under a row lock, never by a count
 *
 * Every path that inserts a place first takes `FOR UPDATE` on the session row.
 * Counting places and then inserting is the classic oversell: two requests both
 * read "11 of 12", both decide there is room, and both insert. The row lock
 * serialises them, so the second sees the first's row and is told the class is
 * full. There is a test that runs two simultaneous requests for the last place.
 *
 * ### Enrollment state, payment state, class state and attendance stay apart
 *
 * §32. The enrollment records whether she has a place. The session records
 * whether the class will run. The payment records whether the fee exists and
 * whether it is settled, and the fee only exists once the class is confirmed.
 * Attendance records whether she actually turned up, and belongs to reception at
 * the door.
 *
 * ### Nothing is owed before the class is confirmed
 *
 * §5. `ACCEPTED + no payment row` is a normal, expected state: she holds a seat
 * and owes nothing yet, because nobody has decided the class will run. The
 * obligation is raised for every uncovered place at the moment of confirmation,
 * and `paymentStatus` on the view is derived from that, never stored.
 */
@Injectable()
export class EnrollmentsService implements OnModuleInit {
  private readonly logger = new Logger(EnrollmentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: ClassPricingService,
    private readonly payments: PaymentsService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly paymentEvents: PaymentEvents,
  ) {}

  /* ------------------------------------------------------------------ */
  /* Reacting to settled payments                                        */
  /* ------------------------------------------------------------------ */

  /**
   * Tells the member her class fee is settled.
   *
   * The other half of the seam in `payment-events.ts`. `payments` announces,
   * this subscribes, and neither module imports the other — which is what lets
   * one settlement serve a membership and a class place without a shared parent.
   *
   * It writes no enrollment state, and that is the correction: the place was
   * hers from the moment she reserved it, so a settled fee has nothing to grant
   * her. Whether she has paid is the payment row's answer, and it stays there
   * (§32 — payment state is not enrollment state).
   *
   * Idempotent on the notification's own UNIQUE(memberId, type, dedupeKey),
   * keyed on the payment, so a replayed announcement delivers one notice.
   */
  onModuleInit(): void {
    this.paymentEvents.onSettled((event) => this.onPaymentSettled(event));
  }

  private async onPaymentSettled(event: PaymentSettledEvent): Promise<void> {
    if (event.purpose !== 'CLASS' || !event.enrollmentId) return;

    await this.prisma.runInTransaction(async (tx) => {
      const enrollment = await tx.classEnrollment.findUnique({
        where: { id: event.enrollmentId as string },
        select: {
          memberId: true,
          sessionId: true,
          status: true,
          session: { select: { title: true } },
        },
      });

      // A place released between the settlement and this announcement is left
      // alone: the money is on the books and the refund is a desk decision, not
      // something to paper over by announcing a booking that no longer exists.
      if (!enrollment || enrollment.status === 'CANCELLED') return;

      await this.notifications.push(tx, {
        memberId: enrollment.memberId,
        type: 'PAYMENT_CONFIRMED',
        dedupeKey: event.paymentId,
        data: {
          paymentId: event.paymentId,
          enrollmentId: event.enrollmentId,
          classSessionId: enrollment.sessionId,
          subject: enrollment.session.title as Prisma.InputJsonValue,
          amountMinor: event.amountMinor.toString(),
          currency: event.currencyCode,
        },
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Previewing                                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Whether this member could take a place, and what it would cost her.
   *
   * A PREVIEW. It is computed without the session row lock, so it can be stale
   * by the time a booking is made — the last place can go between the screen
   * rendering and the button being pressed. The authoritative decision is
   * re-made inside the booking transaction, and `POST /me/enrollments` is what
   * returns the real answer. This exists so the member is not shown "pay
   * $55" and then charged something else.
   */
  async eligibility(sessionId: string, memberId: string): Promise<ClassEligibilityView> {
    const session = await this.prisma.classSession.findFirst({
      where: { id: sessionId, status: { in: ['OPEN', 'CONFIRMED', 'COMPLETED'] } },
      select: {
        id: true,
        status: true,
        startsAt: true,
        enrollmentDeadline: true,
        minParticipants: true,
        maxParticipants: true,
        priceMinor: true,
        currencyCode: true,
      },
    });
    if (!session) throw errors.notFound('class');

    /**
     * `this.prisma` is passed directly rather than `this.prisma.client`.
     *
     * Prisma's client is a Proxy whose target carries its own `client` property,
     * which shadows the getter on `PrismaService` — so `this.prisma.client` is
     * `undefined` here at runtime and reading a model off it throws. Every other
     * service in this codebase reads models off the injected client directly,
     * which is what this does.
     */
    const client = this.prisma;
    const price = await this.pricing.resolveForMember(client, memberId, session);
    const existing = await client.classEnrollment.findFirst({
      where: { sessionId, memberId },
      select: { status: true },
    });
    const enrolledCount = await client.classEnrollment.count({
      where: { sessionId, status: { not: 'CANCELLED' } },
    });

    const blocked = this.blockedReason({
      session,
      existing: existing?.status ?? null,
      price,
      enrolledCount,
      now: new Date(),
    });

    return {
      canJoin: blocked === null,
      reason: blocked,
      coveredByPlan: price.coveredByPlan,
      amountMinor: price.amountMinor.toString(),
      currencyCode: price.currencyCode,
      access: {
        mode: price.access.mode,
        reason: price.access.reason,
        remaining: price.access.remaining,
      },
    };
  }

  /* ------------------------------------------------------------------ */
  /* Joining                                                             */
  /* ------------------------------------------------------------------ */

  /** A member takes a place in a class, for herself. */
  async request(
    sessionId: string,
    memberId: string,
    actor: EnrollmentActor,
  ): Promise<MyEnrollmentView> {
    const enrollmentId = await this.join(sessionId, memberId, 'MEMBER', null, actor);
    return this.getForMember(enrollmentId, memberId);
  }

  /**
   * The desk puts a member in a class.
   *
   * Same transaction, same lock, same eligibility rules — an admin bypass is
   * how a class ends up over capacity while every member-facing path is correct.
   * The only differences are the recorded source and that the desk may state the
   * payment method up front, because the member is standing in front of her.
   */
  async addByAdmin(
    sessionId: string,
    memberId: string,
    method: PaymentMethod | null,
    actor: EnrollmentActor,
  ): Promise<AdminEnrollmentDetailView> {
    const enrollmentId = await this.join(sessionId, memberId, 'ADMIN', method, actor);
    return this.getForAdmin(enrollmentId);
  }

  /**
   * The capacity transaction.
   *
   * Everything that decides whether a place may be taken happens inside one
   * transaction holding a lock on the session row: eligibility, the deadline,
   * the count, the price, the insert, and the obligation.
   */
  private async join(
    sessionId: string,
    memberId: string,
    source: 'MEMBER' | 'ADMIN',
    method: PaymentMethod | null,
    actor: EnrollmentActor,
  ): Promise<string> {
    return this.prisma.runInTransaction(async (tx) => {
      /**
       * The lock that makes capacity correct.
       *
       * Taken before anything is read, so every concurrent join for this session
       * queues behind the first and sees its row. A count without it is a check
       * that is already stale by the time the insert runs.
       */
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM class_sessions
        WHERE id = CAST(${sessionId} AS uuid)
        FOR UPDATE
      `;
      if (locked.length === 0) throw errors.notFound('class');

      const session = await tx.classSession.findUniqueOrThrow({
        where: { id: sessionId },
        select: {
          id: true,
          status: true,
          startsAt: true,
          enrollmentDeadline: true,
          minParticipants: true,
          maxParticipants: true,
          priceMinor: true,
          currencyCode: true,
          title: true,
        },
      });

      const now = new Date();

      const existing = await tx.classEnrollment.findFirst({
        where: { sessionId, memberId },
        select: { id: true, status: true },
      });

      const price = await this.pricing.resolveForMember(tx, memberId, session, {
        lockAllowance: true,
      });
      const enrolledCount = await tx.classEnrollment.count({
        where: { sessionId, status: { not: 'CANCELLED' } },
      });

      const blocked = this.blockedReason({
        session,
        existing: existing?.status ?? null,
        price,
        enrolledCount,
        now,
      });
      if (blocked) throw errors.cannotJoin(blocked);

      /**
       * Accepted, immediately, and identically for everyone.
       *
       * `coveredByPlan` is recorded alongside but never folded into the status:
       * it answers "who pays", not "does she have a place".
       *
       * `confirmedAt` is stamped only for a late booking — one made into a class
       * the coach has already confirmed. It is the moment this place joined a
       * confirmed class, which is exactly what the confirm path stamps for the
       * places that were already there.
       */
      let enrollment: EnrollmentRow;
      try {
        enrollment = await tx.classEnrollment.create({
          data: {
            sessionId,
            memberId,
            status: 'ACCEPTED',
            coveredByPlan: price.coveredByPlan,
            source,
            approvedAt: now,
            confirmedAt: session.status === 'CONFIRMED' ? now : null,
          },
          select: ENROLLMENT_SELECT,
        });
      } catch (error) {
        // The partial unique index is the backstop for two simultaneous joins
        // by the same member, which the row lock already serialises but which
        // must still fail as a conflict rather than a 500 if it ever fires.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          throw errors.cannotJoin(JoinBlockedReason.ALREADY_ENROLLED);
        }
        throw error;
      }

      /**
       * An obligation exists only once the class is confirmed.
       *
       * This is the one place both halves of §5 meet. Booking into a class that
       * has *already* been confirmed is the late case — the obligation is due now.
       * Booking into one that has not creates nothing: `ACCEPTED` with no payment
       * row is the honest state, and the confirm path raises it for this place
       * along with everyone else's.
       *
       * A plan-covered place never gets one, at either moment.
       */
      if (!price.coveredByPlan && session.status === 'CONFIRMED') {
        await this.raiseObligation(
          tx,
          {
            id: enrollment.id,
            memberId,
            sessionId,
            sessionTitle: session.title as Prisma.InputJsonValue,
          },
          price,
          method,
        );
      }

      await this.audit.record(
        {
          action: 'ENROLLMENT_ADDED',
          entity: 'ENROLLMENT',
          entityId: enrollment.id,
          subject: typeof session.title === 'object' && session.title !== null
            ? String((session.title as Record<string, unknown>)['en'] ?? '')
            : null,
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          metadata: {
            classSessionId: sessionId,
            memberId,
            source,
            coveredByPlan: price.coveredByPlan,
            priceSource: price.source,
            amountMinor: price.amountMinor.toString(),
            currency: price.currencyCode,
          },
        },
        tx,
      );

      return enrollment.id;
    });
  }

  /**
   * Creates the "this member owes this" row for a place, and tells her.
   *
   * Public because confirming a session has to raise obligations for the places
   * it grants. Both paths go through here so they cannot produce different rows
   * — or, worse, one of them forget to tell the member she owes money.
   */
  async raiseObligation(
    tx: Prisma.TransactionClient,
    enrollment: {
      id: string;
      memberId: string;
      sessionId: string;
      sessionTitle: Prisma.InputJsonValue;
    },
    price: { amountMinor: bigint; currencyCode: string },
    method: PaymentMethod | null,
  ): Promise<string> {
    const existing = await tx.payment.findFirst({
      where: { enrollmentId: enrollment.id },
      select: { id: true },
    });
    if (existing) return existing.id;

    const payment = await this.payments.createObligation(tx, {
      memberId: enrollment.memberId,
      purpose: 'CLASS',
      amountMinor: price.amountMinor,
      currencyCode: price.currencyCode,
      // Null unless the desk stated one: §33 has the member choose after the
      // place is granted, and until she does the obligation is simply REQUIRED.
      method,
      enrollmentId: enrollment.id,
    });

    await this.notifications.push(tx, {
      memberId: enrollment.memberId,
      type: 'PAYMENT_REQUIRED',
      dedupeKey: payment.id,
      data: {
        paymentId: payment.id,
        enrollmentId: enrollment.id,
        classSessionId: enrollment.sessionId,
        subject: enrollment.sessionTitle,
        amountMinor: price.amountMinor.toString(),
        currency: price.currencyCode,
      },
    });

    return payment.id;
  }

  /**
   * Whether this member may take a place, and why not if she may not.
   *
   * The order is the frontend's, and it matters: "you are already in this class"
   * is a more useful answer than "the class is full", and it is the one the
   * frontend's copy is written for. The capacity condition excludes CANCELLED
   * places, so a cancellation frees its seat.
   */
  private blockedReason(input: {
    session: {
      status: ClassSessionStatus;
      startsAt: Date;
      enrollmentDeadline: Date;
      minParticipants: number;
      maxParticipants: number;
    };
    existing: EnrollmentStatus | null;
    price: PriceResolution;
    enrolledCount: number;
    now: Date;
  }): JoinBlockedReason | null {
    const { session, existing, price, enrolledCount, now } = input;

    if (existing !== null && existing !== 'CANCELLED') {
      return JoinBlockedReason.ALREADY_ENROLLED;
    }
    if (session.status === 'CANCELLED') return JoinBlockedReason.CANCELLED;
    if (session.status !== 'OPEN' && session.status !== 'CONFIRMED') {
      return JoinBlockedReason.NOT_OPEN;
    }
    if (session.startsAt.getTime() <= now.getTime()) return JoinBlockedReason.STARTED;
    if (session.enrollmentDeadline.getTime() <= now.getTime()) {
      return JoinBlockedReason.DEADLINE_PASSED;
    }
    if (enrolledCount >= session.maxParticipants) return JoinBlockedReason.FULL;
    if (price.access.mode === 'NONE') {
      // No membership, a lapsed one, a plan that excludes classes, or an
      // allowance that is spent with no per-class price to fall back on.
      return price.access.reason as JoinBlockedReason;
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* Leaving                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * A member gives up her own place.
   *
   * Someone else's enrollment and a nonexistent one are both NOT_FOUND, so this
   * cannot be used to discover which ids exist.
   */
  async cancel(
    enrollmentId: string,
    memberId: string,
    actor: EnrollmentActor,
  ): Promise<void> {
    const enrollment = await this.prisma.classEnrollment.findUnique({
      where: { id: enrollmentId },
      select: { id: true, memberId: true, sessionId: true },
    });

    if (!enrollment || enrollment.memberId !== memberId) throw errors.notFound('enrollment');

    await this.release(enrollment, actor);
  }

  /** The desk removes a member from a class. */
  async cancelByAdmin(enrollmentId: string, actor: EnrollmentActor): Promise<void> {
    const enrollment = await this.prisma.classEnrollment.findUnique({
      where: { id: enrollmentId },
      select: { id: true, memberId: true, sessionId: true },
    });
    if (!enrollment) throw errors.notFound('enrollment');

    await this.release(enrollment, actor);
  }

  /**
   * Gives up a place.
   *
   * Only an `ACCEPTED` place can be released. An `ATTENDED` one is a record that
   * she was admitted, and a `CANCELLED` one is already gone; neither is something
   * a later request may rewrite, so both fall through to a conflict.
   */
  private async release(
    enrollment: { id: string; memberId: string; sessionId: string },
    actor: EnrollmentActor,
  ): Promise<void> {
    await this.prisma.runInTransaction(async (tx) => {
      const { count } = await tx.classEnrollment.updateMany({
        where: { id: enrollment.id, status: 'ACCEPTED' },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      if (count === 0) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'This place can no longer be cancelled',
        });
      }

      // An unpaid obligation dies with the booking. A paid one is left alone so
      // the money stays on the books until a refund is recorded — the same rule
      // as cancelling a membership.
      await tx.payment.updateMany({
        where: {
          enrollmentId: enrollment.id,
          status: { in: ['REQUIRED', 'PENDING', 'PENDING_CASH'] },
        },
        data: { status: 'CANCELLED' },
      });

      await this.audit.record(
        {
          action: 'ENROLLMENT_CANCELLED',
          entity: 'ENROLLMENT',
          entityId: enrollment.id,
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          metadata: { classSessionId: enrollment.sessionId },
        },
        tx,
      );
    });
  }

  /* ------------------------------------------------------------------ */
  /* Choosing how to pay                                                 */
  /* ------------------------------------------------------------------ */

  /**
   * The member says how she will pay for a granted place.
   *
   * Cash keeps the place reserved: the enrollment stays `ACCEPTED` while the
   * payment sits at `PENDING_CASH` until the coach is handed the money. Online
   * hands off to the payment module, which owns the provider conversation.
   */
  async chooseMethod(input: {
    enrollmentId: string;
    memberId: string;
    method: PaymentMethod;
    returnUrl: string;
    provider: PaymentProvider;
  }): Promise<{ paymentId: string; redirectUrl: string | null }> {
    const enrollment = await this.prisma.classEnrollment.findUnique({
      where: { id: input.enrollmentId },
      select: {
        id: true,
        memberId: true,
        status: true,
        coveredByPlan: true,
        sessionId: true,
        session: {
          select: {
            status: true,
            startsAt: true,
            minParticipants: true,
            maxParticipants: true,
            priceMinor: true,
            currencyCode: true,
          },
        },
      },
    });

    if (!enrollment || enrollment.memberId !== input.memberId) {
      throw errors.notFound('enrollment');
    }

    // A place she no longer holds cannot be paid for. Without this a released
    // place could still be settled, leaving money on the books for a seat that
    // was given back.
    if (enrollment.status === 'CANCELLED') {
      throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
        message: 'This place was cancelled',
        context: { enrollmentId: enrollment.id },
      });
    }

    if (enrollment.coveredByPlan) {
      // Her plan already covers this place. Creating a payment here — which the
      // frontend did, priced off the session — would charge her twice for one
      // class, and asking her to pick a method would ask her to pay for
      // something she has already paid for.
      throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
        message: 'This place is covered by the membership',
      });
    }

    if (enrollment.session.status === 'CANCELLED') {
      throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
        message: 'This class was cancelled',
      });
    }

    if (enrollment.session.status !== 'CONFIRMED') {
      /**
       * Nothing is owed until the class itself is confirmed (§5).
       *
       * The place is already hers — that happened when she reserved it — but the
       * fee is not raised until the coach says the class will run, so there is
       * nothing to choose a method for.
       */
      throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
        message: 'This class has not been confirmed yet',
        context: { sessionStatus: enrollment.session.status },
      });
    }

    const payment = await this.requireObligation(enrollment);

    const { count } = await this.prisma.payment.updateMany({
      where: {
        id: payment.id,
        status: { in: ['REQUIRED', 'PENDING', 'FAILED', 'PENDING_CASH'] },
      },
      data: {
        method: input.method,
        status: input.method === 'CASH' ? 'PENDING_CASH' : 'PENDING',
      },
    });

    if (count === 0) {
      throw new AppError(ErrorCode.PAYMENT_ALREADY_SETTLED, { context: { paymentId: payment.id } });
    }

    if (input.method === 'CASH') {
      // Nothing more happens here. `paidAt` is stamped when the desk is handed
      // the money, never before — §44.
      return { paymentId: payment.id, redirectUrl: null };
    }

    const attempt = await this.payments.initiateOnline({
      paymentId: payment.id,
      memberId: input.memberId,
      returnUrl: input.returnUrl,
      provider: input.provider,
    });

    return { paymentId: payment.id, redirectUrl: attempt.redirectUrl };
  }

  /** The obligation for a place, creating it if the confirm path missed it. */
  private async requireObligation(enrollment: {
    id: string;
    memberId: string;
    sessionId: string;
    session: { priceMinor: bigint; currencyCode: string };
  }): Promise<{ id: string }> {
    const existing = await this.prisma.payment.findFirst({
      where: { enrollmentId: enrollment.id },
      select: { id: true },
    });
    if (existing) return existing;

    /**
     * Repairs a place that is owed for but has no obligation.
     *
     * This should be unreachable: confirming a session raises one for every
     * place it grants. It is here because the alternative — creating the payment
     * from the session price, as the frontend did — silently ignores the
     * member's own entitlement and overcharges anyone whose plan has a per-class
     * price. Failing loudly beats pricing her wrongly.
     */
    this.logger.error(
      `Enrollment ${enrollment.id} is payable but has no obligation. ` +
        'Reconciliation or the confirm path should have created one.',
    );
    throw new AppError(ErrorCode.PAYMENT_NOT_PAYABLE, {
      message: 'This place has no payment obligation yet',
    });
  }

  /* ------------------------------------------------------------------ */
  /* Reading                                                             */
  /* ------------------------------------------------------------------ */

  async listForMember(memberId: string): Promise<MyEnrollmentView[]> {
    const rows = await this.prisma.classEnrollment.findMany({
      where: { memberId },
      orderBy: { requestedAt: 'desc' },
      take: 100,
      select: {
        ...ENROLLMENT_SELECT,
        session: {
          select: {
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
          },
        },
      },
    });

    return rows.map((row) => ({
      ...this.toView(row),
      session: this.toSessionView(row.session),
    }));
  }

  async getForMember(enrollmentId: string, memberId: string): Promise<MyEnrollmentView> {
    const row = await this.prisma.classEnrollment.findUnique({
      where: { id: enrollmentId },
      select: {
        ...ENROLLMENT_SELECT,
        session: {
          select: {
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
          },
        },
      },
    });

    if (!row || row.memberId !== memberId) throw errors.notFound('enrollment');

    return { ...this.toView(row), session: this.toSessionView(row.session) };
  }

  async listForSession(sessionId: string): Promise<AdminEnrollmentView[]> {
    const session = await this.prisma.classSession.findUnique({
      where: { id: sessionId },
      select: { id: true },
    });
    if (!session) throw errors.notFound('class');

    const rows = await this.prisma.classEnrollment.findMany({
      where: { sessionId },
      orderBy: { requestedAt: 'asc' },
      select: { ...ENROLLMENT_SELECT, member: { select: { id: true, user: true } } },
    });

    return rows.map((row) => ({
      ...this.toView(row),
      member: row.member
        ? {
            id: row.member.id,
            displayName: row.member.user.displayName ?? '',
            phone: row.member.user.phone,
          }
        : null,
    }));
  }

  /**
   * Every place, across every class.
   *
   * The admin aggregate needs the whole set: the members screen counts a
   * member's classes, the payments screen links a payment back to its place, and
   * the class screen shows one session's. Asking per session would be a request
   * per class in the list.
   *
   * `sessionId` narrows it to one class when the caller already knows which.
   */
  async listAll(query: {
    page: number;
    pageSize: number;
    skip: number;
    sessionId?: string;
    memberId?: string;
  }): Promise<Page<AdminEnrollmentView>> {
    const where = {
      ...(query.sessionId ? { sessionId: query.sessionId } : {}),
      ...(query.memberId ? { memberId: query.memberId } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.classEnrollment.findMany({
        where,
        orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: query.pageSize,
        select: { ...ENROLLMENT_SELECT, member: { select: { id: true, user: true } } },
      }),
      this.prisma.classEnrollment.count({ where }),
    ]);

    return {
      items: rows.map((row) => ({
        ...this.toView(row),
        member: row.member
          ? {
              id: row.member.id,
              displayName: row.member.user.displayName ?? '',
              phone: row.member.user.phone,
            }
          : null,
      })),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  async getForAdmin(enrollmentId: string): Promise<AdminEnrollmentDetailView> {
    const row = await this.prisma.classEnrollment.findUnique({
      where: { id: enrollmentId },
      select: {
        ...ENROLLMENT_SELECT,
        member: { select: { id: true, user: true } },
        session: {
          select: {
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
          },
        },
      },
    });

    if (!row) throw errors.notFound('enrollment');

    return {
      ...this.toView(row),
      member: row.member
        ? {
            id: row.member.id,
            displayName: row.member.user.displayName ?? '',
            phone: row.member.user.phone,
          }
        : null,
      session: this.toSessionView(row.session),
    };
  }

  /* ------------------------------------------------------------------ */

  private toView(row: EnrollmentRow): EnrollmentView {
    const payment = row.payments[0] ?? null;

    return {
      id: row.id,
      sessionId: row.sessionId,
      memberId: row.memberId,
      status: row.status,
      coveredByPlan: row.coveredByPlan,
      source: row.source,
      requestedAt: row.requestedAt.toISOString(),
      approvedAt: row.approvedAt?.toISOString() ?? null,
      confirmedAt: row.confirmedAt?.toISOString() ?? null,
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      paymentId: payment?.id ?? null,
      paymentStatus: derivePaymentStatus(row, payment),
      amountMinor: payment?.amountMinor.toString() ?? null,
      currencyCode: payment?.currencyCode ?? null,
    };
  }

  private toSessionView(session: {
    id: string;
    title: unknown;
    description: unknown;
    coachLabel: unknown;
    location: unknown;
    startsAt: Date;
    durationMinutes: number;
    enrollmentDeadline: Date;
    minParticipants: number;
    maxParticipants: number;
    status: ClassSessionStatus;
    priceMinor: bigint;
    currencyCode: string;
    currency: { exponent: number };
    notes: string | null;
    createdAt: Date;
    cancelledAt: Date | null;
    completedAt: Date | null;
  }) {
    return {
      id: session.id,
      title: session.title,
      description: session.description,
      coachLabel: session.coachLabel,
      location: session.location,
      startsAt: session.startsAt.toISOString(),
      endsAt: new Date(
        session.startsAt.getTime() + session.durationMinutes * 60_000,
      ).toISOString(),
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
      // Counts are not needed on a member's own enrollment; the session's own
      // detail endpoint carries them.
      enrolledCount: 0,
      outstandingCount: 0,
      recommendation: 'NONE' as const,
      remainingSeats: 0,
      canConfirm: false,
      isOpenForEnrollment: false,
    };
  }
}

/**
 * Money owed for a place, derived — never stored on the enrollment (§32).
 *
 * Three answers, in order:
 *
 *   - a covered place owes nothing, always;
 *   - a place with an obligation reports that obligation's state;
 *   - a place with **no** obligation owes nothing, because an obligation is only
 *     ever raised when the class is confirmed. Absence of a payment row is
 *     therefore not "unpaid" — it is "not yet decided that the class will run".
 *
 * It reads `coveredByPlan` and the payment, and nothing about the enrollment's
 * own status: whether she has a place and whether she owes for it are separate
 * questions, and this function answers only the second.
 */
function derivePaymentStatus(
  enrollment: { coveredByPlan: boolean },
  payment: { status: PaymentStatus } | null,
): PaymentStatus {
  if (enrollment.coveredByPlan) return 'NOT_REQUIRED';
  if (payment) return payment.status;
  return 'NOT_REQUIRED';
}
