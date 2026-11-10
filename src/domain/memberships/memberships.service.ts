import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { and } from '@prisma/orm-postgres/orm-client';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { classifyDbError } from '../../core/errors/db-constraints';
import type { Page } from '../../core/http/pagination';
import type { TxContext } from '../../core/prisma/db';
import { PrismaService } from '../../core/prisma/prisma.service';
import type { InputJsonValue, MembershipStatus, PaymentMethod } from '../../core/prisma/types';
import { asTimestamp, asVarchar } from '../../core/prisma/types';
import { toIso } from '../../core/util/dates';
import { CatalogService } from '../catalog/catalog.service';
import { matchingMemberIds } from '../members/member-search';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentEvents, type PaymentSettledEvent } from '../payments/payment-events';
import { PaymentsService } from '../payments/payments.service';
import { activationPeriod, effectiveSubscriptionEnd, isSubscriptionUsable, subscriptionEndAfter, type MembershipStartTiming } from './subscription-period';
import { AutomationService } from '../automation/automation.service';
import { expirationDate } from '../automation/automation-time';

const EXPIRY_WARNING_DAYS = 5;
const MS_PER_DAY = 86_400_000;

/**
 * Which subscription the UI should talk about when a member has several.
 *
 * Declared once, outside the service, because both the single and batched
 * lookups below select by it and the two answers must not disagree.
 */
const CURRENT_PRIORITY: MembershipStatus[] = [
  'ACTIVE',
  'PENDING_APPROVAL',
  'PENDING_PAYMENT',
  'EXPIRED',
  'CANCELLED',
];

export interface SubscriptionView {
  id: string;
  planId: string;
  planNameSnapshot: unknown;
  status: MembershipStatus;
  priceAtPurchaseMinor: string;
  currencyAtPurchase: string;
  /** 2 for USD, 0 for LBP. What the screen divides by to print the amount. */
  currencyExponent: number;
  durationDaysAtPurchase: number;
  entitlementSnapshot: unknown;
  requestedAt: string;
  startsAt: string | null;
  endsAt: string | null;
  expiresOn: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  isRenewal: boolean;
  paymentId: string | null;

  /**
   * Derived at read time, NOT stored.
   *
   * The expiry job runs every ten minutes, so between two runs a row can still
   * say ACTIVE after its period has ended. Reporting the stored status alone
   * would let the UI show an active membership to someone whose access has
   * already lapsed. The predicate is computed on every read so a late — or
   * entirely missed — job can never mislead a member or the desk.
   */
  isLapsed: boolean;
  isExpiringSoon: boolean;
  daysRemaining: number | null;
}

/** A subscription as the memberships screen reads it: with whose it is. */
export interface AdminSubscriptionView extends SubscriptionView {
  memberId: string;
  /** The member's display name, resolved server-side to avoid a row lookup each. */
  memberName: string;
}

export interface Actor {
  userId: string;
  role: 'ADMIN' | 'MEMBER';
  ip?: string;
  userAgent?: string;
}

@Injectable()
export class MembershipsService implements OnModuleInit {
  private readonly logger = new Logger(MembershipsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: CatalogService,
    private readonly payments: PaymentsService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly paymentEvents: PaymentEvents,
    private readonly automation: AutomationService,
  ) {}

  /* ------------------------------------------------------------------ */
  /* Reacting to settled payments                                        */
  /* ------------------------------------------------------------------ */

  /**
   * Activates a membership once its payment settles.
   *
   * This is the other half of the seam described in `payment-events.ts`:
   * `payments` announces, this module listens, and neither imports the other.
   *
   * The handler is deliberately thin. All the rules — the one-ACTIVE-per-plan
   * index, the snapshotted duration, carrying forward paid access — already
   * live in `activate`, and it is idempotent, so a replayed or duplicate
   * announcement is a no-op rather than a second period.
   *
    * Activation shares the settlement transaction. A failure rolls both changes
    * back and leaves the provider callback available to retry.
   */
  onModuleInit(): void {
    this.paymentEvents.onSettled((event, tx) => this.onPaymentSettled(event, tx));
    this.paymentEvents.onRefunded(async (event, tx) => {
      if (event.subscriptionId) await this.cancelInTransaction(tx, event.subscriptionId, event.actor);
    });
  }

  private async onPaymentSettled(event: PaymentSettledEvent, tx?: TxContext): Promise<void> {
    if (event.purpose !== 'MEMBERSHIP' || !event.subscriptionId) return;

    if (tx) await this.activate(tx, event.subscriptionId, null);
    else await this.prisma.runInTransaction((transaction) =>
      this.activate(transaction, event.subscriptionId as string, null),
    );
  }

  /* ------------------------------------------------------------------ */
  /* Requesting                                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Opens a membership request.
   *
   * The plan is snapshotted NOW. Editing the catalogue later cannot change what
   * this member bought — which is the audit's central finding about the
   * frontend re-reading the live plan's duration at activation.
   *
   * Cash waits for the desk; an online payment waits for verification. The
   * subscription status mirrors that, and is never derived from payment state
   * at read time.
   */
  async request(
    memberId: string,
    planId: string,
    method: PaymentMethod,
    actor: Actor,
    idempotencyKey?: string | null,
    startTiming: MembershipStartTiming = 'IMMEDIATE',
  ): Promise<SubscriptionView> {
    try {
      return await this.createRequest(memberId, planId, method, actor, idempotencyKey ?? null, startTiming);
    } catch (error) {
      /**
       * A repeated `Idempotency-Key` returns the ORIGINAL result.
       *
       * The database decides this, not a read-then-write check — two concurrent
       * retries would both pass a check and both create an obligation. The
       * losing transaction is rolled back by a unique index, and the key is then
       * resolved to whatever the winner created.
       *
       * Which index fires depends on how far the loser got: the payment key's
       * own index, or the one-live-pending-subscription index it hits first. It
       * does not matter — the lookup below asks the question that does: did this
       * key already produce a payment? If it did, this is a replay. If it did
       * not, the error was a genuine conflict and is rethrown untouched.
       */
      if (idempotencyKey) {
        const replay = await this.replayIdempotentRequest(error, idempotencyKey);
        if (replay) return replay;
      }
      throw error;
    }
  }

  private async createRequest(
    memberId: string,
    planId: string,
    method: PaymentMethod,
    actor: Actor,
    idempotencyKey: string | null,
    startTiming: MembershipStartTiming,
  ): Promise<SubscriptionView> {
    const plan = await this.catalog.requireSellable(planId);

    return this.prisma.runInTransaction(async (tx) => {
      const now = new Date();
      const active = await tx.orm.public.Subscriptions
        .where((subscription) =>
          and(subscription.memberId.eq(memberId), subscription.status.eq('ACTIVE'),
            subscriptionEndAfter(this.prisma.raw, subscription.endsAt, now, subscription.paidPeriodStartsAt)),
        )
        .orderBy((subscription) => subscription.endsAt.desc())
        .all();
      const currentActive = active.find((subscription) => subscription.planId === planId);
      const latestCurrent = active.find((subscription) => isSubscriptionUsable(subscription, now));
      // On a pending request, startsAt records the selected boundary. Activation
      // rechecks the member's periods, since payment may settle days later.
      const requestedStart = !currentActive && startTiming === 'AFTER_CURRENT' && latestCurrent?.endsAt
        ? asTimestamp<TimestamptzString<6>>(effectiveSubscriptionEnd(latestCurrent.endsAt, latestCurrent.paidPeriodStartsAt)) : null;

      const subscription = await tx.orm.public.Subscriptions.select('id').create({
        memberId,
        planId: plan.id,
        // ---- the snapshot ----
        planNameSnapshot: plan.name as InputJsonValue,
        priceAtPurchaseMinor: plan.priceMinor,
        currencyAtPurchaseCode: asVarchar<3>(plan.currencyCode),
        durationDaysAtPurchase: plan.durationDays,
        entitlementSnapshot: {
          mode: plan.entitlementMode,
          includedPerCycle: plan.includedPerCycle,
          perClassPriceMinor: plan.perClassPriceMinor?.toString() ?? null,
        } as InputJsonValue,
        // ---- state ----
        status: method === 'CASH' ? 'PENDING_APPROVAL' : 'PENDING_PAYMENT',
        requestedAt: asTimestamp<TimestamptzString<6>>(now),
        isRenewal: currentActive !== undefined,
        ...(requestedStart ? { startsAt: asTimestamp<TimestamptzString<6>>(new Date(requestedStart)) } : {}),
        updatedAt: asTimestamp<TimestamptzString<6>>(now),
      });

      const payment = await this.payments.createObligation(tx, {
        memberId,
        purpose: 'MEMBERSHIP',
        amountMinor: plan.priceMinor,
        currencyCode: plan.currencyCode,
        method,
        subscriptionId: subscription.id,
        idempotencyKey,
      });

      await this.audit.record(
        {
          action: 'MEMBERSHIP_CREATED',
          entity: 'MEMBERSHIP',
          entityId: subscription.id,
          subject: typeof plan.name === 'object' && plan.name !== null
            ? String((plan.name as Record<string, string>)['en'] ?? '')
            : null,
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          metadata: {
            planId: plan.id,
            method,
            amountMinor: plan.priceMinor.toString(),
            currency: plan.currencyCode,
            startTiming: requestedStart ? 'AFTER_CURRENT' : currentActive ? 'RENEWAL' : 'IMMEDIATE',
          },
        },
        tx,
      );

      const created = await tx.orm.public.Subscriptions
        .where({ id: subscription.id })
        .include('currencies', (currency) => currency.select('exponent'))
        .include('payments', (payments) =>
          payments.select('id').orderBy((payment) => payment.createdAt.desc()).limit(1),
        )
        .first();
      if (!created) throw errors.notFound('subscription');

      return this.toView(created, created.payments[0]?.id ?? payment.id);
    });
  }

  /**
   * Resolves a repeated Idempotency-Key to the result it already produced.
   *
   * Returns null when the failure was something other than the key's unique
   * index, so the caller rethrows the original error rather than masking a real
   * conflict as a successful replay.
   */
  private async replayIdempotentRequest(
    error: unknown,
    idempotencyKey: string,
  ): Promise<SubscriptionView | null> {
    if (classifyDbError(error) !== 'unique') {
      return null;
    }

    const existing = await this.payments.findByIdempotencyKey(idempotencyKey);
    if (!existing?.subscriptionId) return null;

    const subscription = await this.prisma.orm.public.Subscriptions
      .where({ id: existing.subscriptionId })
      .include('currencies', (currency) => currency.select('exponent'))
      .first();
    if (!subscription) return null;

    this.logger.debug(`Idempotent replay of a membership request`);
    return this.toView(subscription, existing.id);
  }

  /* ------------------------------------------------------------------ */
  /* Reading                                                             */
  /* ------------------------------------------------------------------ */

  async listForMember(memberId: string): Promise<SubscriptionView[]> {
    const subscriptions = await this.prisma.orm.public.Subscriptions
      .where({ memberId })
      .include('currencies', (currency) => currency.select('exponent'))
      .include('payments', (payments) =>
        payments.select('id').orderBy((payment) => payment.createdAt.desc()).limit(1),
      )
      .orderBy((subscription) => subscription.requestedAt.desc())
      .all();
    return subscriptions.map((s) => this.toView(s, s.payments[0]?.id ?? null));
  }

  /**
   * Every subscription, for the memberships screen.
   *
   * Paginated, because this is the collection that grows fastest: one row per
   * period a member ever bought, for every member. The admin screen reads a page
   * at a time rather than the whole history of the gym.
   *
   * The member's name travels with the row so the list does not need a second
   * request per line to say whose membership it is — the N+1 the frontend's
   * local store never had to think about.
   */
  async listAll(query: {
    page: number;
    pageSize: number;
    skip: number;
    status?: MembershipStatus;
    memberId?: string;
    planId?: string;
    q?: string;
  }): Promise<Page<AdminSubscriptionView>> {
    const status = query.status;
    const memberId = query.memberId;

    let scoped = this.prisma.orm.public.Subscriptions;
    if (status) {
      scoped = scoped.where((subscription) => subscription.status.eq(status));
    }
    if (memberId) {
      scoped = scoped.where((subscription) => subscription.memberId.eq(memberId));
    }
    if (query.planId) {
      scoped = scoped.where((subscription) => subscription.planId.eq(query.planId!));
    }
    const matching = matchingMemberIds(this.prisma, query.q);
    if (matching) {
      scoped = scoped.where((subscription) =>
        this.prisma.raw.sql`${subscription.memberId} IN (${matching})`
          .returns('pg/bool@1').buildAst(),
      );
    }

    const [rows, counted] = await Promise.all([
      scoped
        .include('currencies', (currency) => currency.select('exponent'))
        .include('payments', (payments) =>
          payments.select('id').orderBy((payment) => payment.createdAt.desc()).limit(1),
        )
        .include('member', (member) =>
          member.include('user', (user) =>
            user.select('displayName', 'firstName', 'fatherName', 'familyName'),
          ),
        )
        .orderBy([(subscription) => subscription.requestedAt.desc(), (subscription) => subscription.id.asc()])
        .offset(query.skip)
        .limit(query.pageSize)
        .all(),
      scoped.aggregate((aggregate) => ({ total: aggregate.count() })),
    ]);

    return {
      items: rows.map((subscription) => {
        // `subscriptions.member_id` is not null, so the member and user rows are
        // always present.
        const user = subscription.member!.user!;
        return {
          ...this.toView(subscription, subscription.payments[0]?.id ?? null),
          memberId: subscription.memberId,
          memberName:
            user.displayName ??
            [user.firstName, user.fatherName, user.familyName].filter(Boolean).join(' '),
        };
      }),
      page: query.page,
      pageSize: query.pageSize,
      total: counted.total,
      hasMore: query.skip + rows.length < counted.total,
    };
  }

  /**
   * The subscription the UI should talk about: priority first, newest within
   * each status. Mirrors the frontend's `selectCurrentSubscription`.
   */
  async currentForMember(memberId: string): Promise<SubscriptionView | null> {
    const current = await this.currentForMembers([memberId]);
    return current.get(memberId) ?? null;
  }

  /**
   * The same answer for many members, in one query.
   *
   * The floor needs this: a page of visits each wants to say whether the member's
   * membership is running, and asking one member at a time would be a query per
   * row for a badge that is a courtesy. `currentForMember` delegates here so the
   * priority rule below exists once and the single and batched answers cannot
   * drift apart.
   */
  async currentForMembers(memberIds: string[]): Promise<Map<string, SubscriptionView>> {
    const unique = [...new Set(memberIds)];
    if (unique.length === 0) return new Map();

    const subscriptions = await this.prisma.orm.public.Subscriptions
      .where((subscription) => subscription.memberId.in(unique))
      // Newest first, so the first row seen for a (member, status) pair is the
      // one to keep.
      .include('currencies', (currency) => currency.select('exponent'))
      .include('payments', (payments) =>
        payments.select('id').orderBy((payment) => payment.createdAt.desc()).limit(1),
      )
      .orderBy((subscription) => subscription.requestedAt.desc())
      .all();

    const current = new Map<string, SubscriptionView>();
    const now = new Date();
    // A newly approved future plan must not hide the plan usable today.
    for (const subscription of subscriptions) {
      if (isSubscriptionUsable(subscription, now) && !current.has(subscription.memberId)) {
        current.set(subscription.memberId, this.toView(subscription, subscription.payments[0]?.id ?? null));
      }
    }
    for (const status of CURRENT_PRIORITY) {
      for (const subscription of subscriptions) {
        if (subscription.status !== status) continue;
        if (current.has(subscription.memberId)) continue;
        current.set(
          subscription.memberId,
          this.toView(subscription, subscription.payments[0]?.id ?? null),
        );
      }
    }

    return current;
  }

  /* ------------------------------------------------------------------ */
  /* Activation                                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Moves a subscription to ACTIVE.
   *
   * Two properties this must hold, both enforced by the database rather than by
   * care:
   *
   *  1. At most one ACTIVE subscription per member and plan. The current one is expired
   *     BEFORE the new one is activated — the reverse order violates the partial
   *     unique index. The replacement inherits its start date and remaining
   *     paid access; only the additional days chain from the previous end.
   *
   *  2. The period is computed from `durationDaysAtPurchase`, never from the
   *     live plan. A catalogue edit cannot retroactively change the length of a
   *     membership someone already paid for.
   *
   * Idempotent: activating an already-ACTIVE subscription is a no-op, so a
   * duplicate settlement callback cannot apply the period twice.
   */
  async activate(
    tx: TxContext,
    subscriptionId: string,
    actorId: string | null,
  ): Promise<boolean> {
    const target = await tx.orm.public.Subscriptions.where({ id: subscriptionId }).select('memberId').first();
    if (!target) throw errors.notFound('subscription');

    // Serialise concurrent activations for this member. Without this, two
    // simultaneous settlements both read the same old end date and produce
    // overlapping periods.
    const subscriptions = await tx.orm.public.Subscriptions
      .where((row) => row.memberId.eq(target.memberId))
      .orderBy((row) => row.id.asc())
      .forUpdate()
      .all();

    // Read state after locking: a concurrent callback may have activated it
    // while we waited. An expired period was already used and cannot be
    // reactivated by a late callback after a newer renewal superseded it.
    const subscription = subscriptions.find((row) => row.id === subscriptionId);
    if (!subscription) throw errors.notFound('subscription');
    if (subscription.status === 'ACTIVE' || subscription.status === 'EXPIRED') return false;
    if (subscription.status === 'CANCELLED') {
      throw new AppError(ErrorCode.INVALID_STATE, { context: { status: 'CANCELLED' } });
    }

    const now = new Date();
    const active = subscriptions.filter((row) => row.id !== subscriptionId && row.status === 'ACTIVE')
      .sort((a, b) => (b.endsAt ? effectiveSubscriptionEnd(b.endsAt, b.paidPeriodStartsAt).getTime() : 0) - (a.endsAt ? effectiveSubscriptionEnd(a.endsAt, a.paidPeriodStartsAt).getTime() : 0));
    const current = active.find((row) => row.planId === subscription.planId) ?? null;
    const latestCurrent = active.find((row) => isSubscriptionUsable(row, now));
    const { startsAt: start, endsAt, paidPeriodStartsAt } = activationPeriod(
      now, subscription.durationDaysAtPurchase, current,
      subscription.startsAt ? latestCurrent?.endsAt ?? null : null,
      latestCurrent?.paidPeriodStartsAt,
    );

    if (current) {
      await tx.orm.public.Subscriptions.where({ id: current.id }).update({
        status: 'EXPIRED',
        updatedAt: asTimestamp<TimestamptzString<6>>(now),
      });
      await this.automation.cancelMembership(current.id, tx, now);
    }

    await tx.orm.public.Subscriptions.where({ id: subscriptionId }).update({
      status: 'ACTIVE',
      startsAt: asTimestamp<TimestamptzString<6>>(start),
      endsAt: asTimestamp<TimestamptzString<6>>(endsAt),
      paidPeriodStartsAt: asTimestamp<TimestamptzString<6>>(paidPeriodStartsAt),
      approvedAt: asTimestamp<TimestamptzString<6>>(now),
      approvedById: actorId,
      isRenewal: current !== null && current.endsAt !== null && effectiveSubscriptionEnd(current.endsAt, current.paidPeriodStartsAt).getTime() > now.getTime(),
      updatedAt: asTimestamp<TimestamptzString<6>>(now),
    });

    await this.audit.record(
      {
        action: 'MEMBERSHIP_APPROVED',
        entity: 'MEMBERSHIP',
        entityId: subscriptionId,
        actorId,
        actorRole: actorId ? 'ADMIN' : null,
        metadata: {
          startsAt: start.toISOString(),
          endsAt: endsAt.toISOString(),
          paidPeriodStartsAt: paidPeriodStartsAt.toISOString(),
          durationDays: subscription.durationDaysAtPurchase,
          chainedFrom: current?.id ?? (subscription.startsAt ? latestCurrent?.id ?? null : null),
        },
      },
      tx,
    );

    await this.notifications.push(tx, {
      memberId: subscription.memberId,
      type: 'MEMBERSHIP_APPROVED',
      dedupeKey: subscriptionId,
      data: { subscriptionId, subject: subscription.planNameSnapshot as InputJsonValue },
    });

    await this.automation.scheduleMembership(subscriptionId, tx, now);
    return true;
  }

  /** Confirms pending cash, or activates an already-paid subscription. */
  async approve(subscriptionId: string, actor: Actor): Promise<void> {
    await this.prisma.runInTransaction(async (tx) => {
      const subscription = await tx.orm.public.Subscriptions
        .where({ id: subscriptionId })
        .select('id', 'memberId')
        .first();
      if (!subscription) throw errors.notFound('subscription');

      // Match cash settlement's lock order: payment first, then the member's
      // subscriptions. Validate the target only after acquiring those locks.
      const payment = await tx.orm.public.Payments
        .where({ subscriptionId })
        .orderBy((row) => row.createdAt.desc())
        .select('id', 'status')
        .forUpdate()
        .first();
      const subscriptions = await tx.orm.public.Subscriptions
        .where({ memberId: subscription.memberId })
        .select('id', 'status')
        .orderBy((row) => row.id.asc())
        .forUpdate()
        .all();
      const current = subscriptions.find((row) => row.id === subscriptionId);
      if (!current) throw errors.notFound('subscription');
      if (current.status !== 'PENDING_APPROVAL') {
        throw new AppError(ErrorCode.INVALID_STATE, { context: { status: current.status } });
      }

      if (payment?.status === 'PENDING_CASH') {
        await this.confirmCashInTransaction(tx, payment.id, actor);
      } else if (payment?.status === 'PAID') {
        await this.activate(tx, subscriptionId, actor.userId);
      } else {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'Membership cannot be approved before its payment is settled',
          context: { paymentStatus: payment?.status ?? null },
        });
      }
    });
  }

  /**
   * Cash handed over at the desk: settle the payment and activate, atomically.
   *
   * Both halves must commit together. A payment recorded as PAID whose
   * membership never activated is the worst state in this system — the money is
   * on the books and the member is locked out.
   */
  async confirmCash(paymentId: string, actor: Actor): Promise<{ subscriptionId: string } | null> {
    const settled = await this.prisma.runInTransaction((tx) =>
      this.confirmCashInTransaction(tx, paymentId, actor),
    );

    return settled.subscriptionId ? { subscriptionId: settled.subscriptionId } : null;
  }

  private async confirmCashInTransaction(tx: TxContext, paymentId: string, actor: Actor) {
    const result = await this.payments.settleCash(tx, paymentId, actor.userId);

    if (result.subscriptionId) {
      await this.activate(tx, result.subscriptionId, actor.userId);
    }
    if (result.enrollmentId) {
      await this.paymentEvents.emitSettled({
        paymentId: result.id,
        purpose: result.purpose,
        memberId: result.memberId,
        subscriptionId: result.subscriptionId,
        enrollmentId: result.enrollmentId,
        provider: result.provider,
        amountMinor: result.amountMinor,
        currencyCode: result.currencyCode,
        settledAt: new Date(),
      }, tx);
    }

    await this.audit.record(
      {
        action: 'PAYMENT_CASH_MARKED_PAID',
        entity: 'PAYMENT',
        entityId: paymentId,
        actorId: actor.userId,
        actorRole: actor.role,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      },
      tx,
    );

    return result;
  }

  /* ------------------------------------------------------------------ */
  /* Cancelling                                                          */
  /* ------------------------------------------------------------------ */

  async cancel(subscriptionId: string, actor: Actor): Promise<void> {
    await this.prisma.runInTransaction((tx) => this.cancelInTransaction(tx, subscriptionId, actor));
  }

  private async cancelInTransaction(tx: TxContext, subscriptionId: string, actor: Actor): Promise<void> {
    const now = new Date();
    const subscription = await tx.orm.public.Subscriptions
      .where({ id: subscriptionId })
      .include('payments')
      .first();
    if (!subscription) throw errors.notFound('subscription');
    if (subscription.status === 'CANCELLED') return;

    // Settlement and refund lock the payment before touching its subscription.
    // Use that same order so cancellation cannot hold the subscription while
    // waiting for a callback that is already activating it.
    await tx.orm.public.Payments
      .where((payment) => payment.subscriptionId.eq(subscriptionId))
      .select('id')
      .orderBy((payment) => payment.id.asc())
      .forUpdate()
      .all();

    await tx.orm.public.Subscriptions.where({ id: subscriptionId }).update({
      status: 'CANCELLED',
      updatedAt: asTimestamp<TimestamptzString<6>>(now),
    });
    await this.automation.cancelMembership(subscriptionId, tx, now);

    // An unpaid obligation dies with the membership; a settled one is left
    // alone so the money stays on the books until a refund is recorded.
    await tx.orm.public.Payments
      .where((payment) =>
        and(
          payment.subscriptionId.eq(subscriptionId),
          payment.status.in(['REQUIRED', 'PENDING', 'PENDING_CASH']),
        ),
      )
      .updateAll({ status: 'CANCELLED', updatedAt: asTimestamp<TimestamptzString<6>>(now) });

    await this.audit.record(
      {
        action: 'MEMBERSHIP_CANCELLED',
        entity: 'MEMBERSHIP',
        entityId: subscriptionId,
        actorId: actor.userId,
        actorRole: actor.role,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
      },
      tx,
    );
  }

  private toView(
    subscription: {
      id: string;
      planId: string;
      planNameSnapshot: unknown;
      status: MembershipStatus;
      priceAtPurchaseMinor: bigint;
      currencyAtPurchaseCode: string;
      /** The FK to `currencies` is not null, so the row is always present. */
      currencies: { exponent: number } | null;
      durationDaysAtPurchase: number;
      entitlementSnapshot: unknown;
      requestedAt: string;
      startsAt: string | null;
      endsAt: string | null;
      paidPeriodStartsAt?: string | null;
      approvedAt: string | null;
      approvedById: string | null;
      isRenewal: boolean;
    },
    paymentId: string | null,
  ): SubscriptionView {
    const now = Date.now();
    const endsAt = subscription.endsAt ? effectiveSubscriptionEnd(subscription.endsAt, subscription.paidPeriodStartsAt).toISOString() : null;
    const isActive = subscription.status === 'ACTIVE';

    const daysRemaining =
      endsAt === null ? null : Math.ceil((new Date(endsAt).getTime() - now) / MS_PER_DAY);

    return {
      id: subscription.id,
      planId: subscription.planId,
      planNameSnapshot: subscription.planNameSnapshot,
      status: subscription.status,
      priceAtPurchaseMinor: subscription.priceAtPurchaseMinor.toString(),
      currencyAtPurchase: subscription.currencyAtPurchaseCode,
      currencyExponent: subscription.currencies!.exponent,
      durationDaysAtPurchase: subscription.durationDaysAtPurchase,
      entitlementSnapshot: subscription.entitlementSnapshot,
      requestedAt: toIso(subscription.requestedAt),
      startsAt: toIso(subscription.startsAt),
      endsAt: toIso(endsAt),
      expiresOn: subscription.endsAt ? expirationDate(subscription.endsAt, Boolean(subscription.paidPeriodStartsAt)) : null,
      approvedAt: toIso(subscription.approvedAt),
      approvedBy: subscription.approvedById,
      isRenewal: subscription.isRenewal,
      paymentId,
      isLapsed: isActive && endsAt !== null && new Date(endsAt).getTime() <= now,
      isExpiringSoon:
        isSubscriptionUsable(subscription) &&
        daysRemaining !== null &&
        daysRemaining >= 0 &&
        daysRemaining <= EXPIRY_WARNING_DAYS,
      daysRemaining,
    };
  }
}
