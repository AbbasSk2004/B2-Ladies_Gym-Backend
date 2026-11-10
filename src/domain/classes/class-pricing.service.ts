import { Injectable } from '@nestjs/common';
import type { TimestamptzString } from '@prisma/orm-postgres/target/codec-types';
import { asTimestamp } from '../../core/prisma/types';
import { effectiveSubscriptionEnd, isSubscriptionUsable, paidPeriodStart, subscriptionEndAfter, subscriptionEndExpression } from '../memberships/subscription-period';
import { db } from '../../core/prisma/db';
import type { TxContext } from '../../core/prisma/db';

/**
 * The `orm` surface shared by the process-wide client and an open transaction.
 *
 * The resolver is called both inside the capacity transaction (a booking) and
 * on its own (a preview), so the client it is handed is whichever the caller
 * has — and only `orm` is read from it either way.
 */
type OrmClient = Pick<TxContext, 'orm'>;
const ACCESS_FIELDS = ['id', 'planId', 'status', 'startsAt', 'endsAt', 'paidPeriodStartsAt', 'currencyAtPurchaseCode', 'entitlementSnapshot', 'isRenewal', 'durationDaysAtPurchase'] as const;

/** Why a member may or may not take a class. Mirrors the frontend's reasons. */
export type ClassAccessReason =
  | 'NO_MEMBERSHIP'
  | 'MEMBERSHIP_NOT_ACTIVE'
  | 'PLAN_EXCLUDES'
  | 'PAY_PER_CLASS'
  | 'PLAN_INCLUDES'
  | 'PLAN_ALLOWANCE_USED';

export interface ClassAccess {
  mode: 'INCLUDED' | 'PAY_PER_CLASS' | 'NONE';
  reason: ClassAccessReason;
  /** Classes left this cycle, or null when the plan is unlimited. */
  remaining: number | null;
  perClassPriceMinor: bigint | null;
  currencyCode: string | null;
  subscriptionId: string | null;
}

/** Which rule produced the amount. Recorded for support, never branched on. */
export type PriceSource = 'PLAN_INCLUDED' | 'PLAN_PER_CLASS' | 'SESSION';

export interface PriceResolution {
  access: ClassAccess;
  coveredByPlan: boolean;
  amountMinor: bigint;
  currencyCode: string;
  source: PriceSource;
}

/** The frozen entitlement, as stored on the subscription at purchase. */
interface EntitlementSnapshot {
  mode: 'INCLUDED' | 'PAY_PER_CLASS' | 'NONE';
  includedPerCycle: number | null;
  perClassPriceMinor: bigint | null;
}

/**
 * THE price resolver for a class place.
 *
 * §35 requires exactly one authoritative service, because the failure mode of
 * two is precise and expensive: the same enrollment gets quoted at one price
 * when it is requested and charged at another when it is settled.
 *
 * ### Precedence
 *
 *   1. the plan covers the class        → 0, no payment
 *   2. the plan has a per-class price   → that price
 *   3. otherwise                        → the session's own price
 *
 * ### The snapshot is authoritative, not the live plan
 *
 * The entitlement is read from `subscription.entitlementSnapshot`, frozen when
 * the membership was bought (audit finding; §27). Editing a plan's class
 * allowance or per-class price therefore cannot change what an existing member
 * owes for a class she books inside a period she already paid for. Reading the
 * live plan here — which the frontend did — is the bug this exists to prevent.
 *
 * ### The cycle is bounded
 *
 * Allowance consumed is counted over `[startsAt, endsAt)` of the subscription
 * (Q17), not over the member's whole history. The frontend counted with only a
 * lower bound against `requestedAt`; keeping the dimension and adding the upper
 * bound is what makes a renewal start from a clean allowance.
 */
@Injectable()
export class ClassPricingService {
  /**
   * No injected Prisma client.
   *
   * Every method takes the client it should use as an argument, so the resolver
   * cannot accidentally read outside the caller's transaction — which for the
   * allowance count would mean two simultaneous bookings both seeing the last
   * remaining included class.
   */

  /**
   * Resolves what this member owes for a place in this session.
   *
   * Takes a transaction client because the allowance check counts enrollments
   * that a concurrent request is about to change. Reading the count outside the
   * transaction that inserts the new enrollment would let two simultaneous
   * bookings both see the last remaining included class.
   */
  async resolveForMember(
    client: OrmClient,
    memberId: string,
    session: { priceMinor: bigint; currencyCode: string },
    options: { lockAllowance?: boolean } = {},
  ): Promise<PriceResolution> {
    const selectionTime = asTimestamp<TimestamptzString<6>>(new Date());
    const eligible = client.orm.public.Subscriptions
      .where((s) => s.memberId.eq(memberId))
      .where((s) => s.status.eq('ACTIVE'))
      .where((s) => s.startsAt.lte(selectionTime))
      .where((s) => subscriptionEndAfter(db.raw, s.endsAt, new Date(selectionTime), s.paidPeriodStartsAt))
      .select(...ACCESS_FIELDS)
      // Several plans may now be active; keep the newest plan's pricing rule
      // deterministic, matching the current-membership presentation.
      .orderBy((subscription) => subscription.requestedAt.desc());
    // Lock the eligible read itself: a separate lock can return a cancelled or
    // superseded row while leaving the earlier entitlement snapshot in use.
    let subscription = await (options.lockAllowance ? eligible.forUpdate() : eligible).first();
    const accessTime = new Date();
    const now = asTimestamp<TimestamptzString<6>>(accessTime);

    const sessionPrice = (
      access: ClassAccess,
      source: PriceSource = 'SESSION',
    ): PriceResolution => ({
      access,
      coveredByPlan: false,
      amountMinor: session.priceMinor,
      currencyCode: session.currencyCode,
      source,
    });

    if (!subscription || !isSubscriptionUsable(subscription, accessTime)) {
      return sessionPrice({
        mode: 'NONE',
        reason: 'NO_MEMBERSHIP',
        remaining: 0,
        perClassPriceMinor: null,
        currencyCode: null,
        subscriptionId: null,
      });
    }

    /**
     * The count below is only safe if nothing else can spend the same allowance.
     *
     * The caller's session-row lock serialises bookings for *one class*, which is
     * what capacity needs — but it does nothing for a member booking two
     * different classes at the same moment, which is exactly how an included
     * allowance of one becomes two free places. Taking her subscription row
     * serialises every allowance decision she can make, whichever class it is for.
     *
     * Only the booking path asks for this. A preview has no business holding a
     * lock, and an `eligibility` read that took one would block real bookings.
     */
    const activeSubscriptionId = subscription.id;
    const selectedPlanId = subscription.planId;
    // Early renewals carry gym access forward, but must preserve the old cycle's
    // entitlement and allowance until its end. Follow the exact renewal chain;
    // after that boundary only the newly purchased cycle counts.
    let cycleStart = paidPeriodStart(subscription);
    while (cycleStart && cycleStart.getTime() > Date.parse(now) && subscription.isRenewal) {
      const boundary = asTimestamp<TimestamptzString<6>>(cycleStart);
      const previous = await client.orm.public.Subscriptions
        .where({ memberId })
        .where((s) => s.planId.eq(selectedPlanId))
        .where((s) => s.status.eq('EXPIRED'))
        .where((s) => db.raw.sql`${subscriptionEndExpression(db.raw, s.endsAt, s.paidPeriodStartsAt)}=${boundary}::timestamptz`.returns('pg/bool@1').buildAst())
        .select(...ACCESS_FIELDS)
        .first();
      if (!previous) break;
      subscription = previous;
      cycleStart = paidPeriodStart(subscription);
    }

    const base = {
      currencyCode: subscription.currencyAtPurchaseCode,
      subscriptionId: activeSubscriptionId,
    };

    // An ACTIVE subscription always has a period; without one the entitlement
    // cannot be bounded, so it is treated as not granting anything. Held in
    // locals so the narrowing reaches the allowance count's predicate closures.
    const periodStart = cycleStart && cycleStart.getTime() <= Date.parse(now)
      ? asTimestamp<TimestamptzString<6>>(cycleStart) : subscription.startsAt;
    const periodEnd = subscription.endsAt ? asTimestamp<TimestamptzString<6>>(effectiveSubscriptionEnd(subscription.endsAt, subscription.paidPeriodStartsAt)) : null;
    if (!periodStart || !periodEnd) {
      return sessionPrice({
        mode: 'NONE',
        reason: 'MEMBERSHIP_NOT_ACTIVE',
        remaining: 0,
        perClassPriceMinor: null,
        ...base,
      });
    }

    const entitlement = parseEntitlement(subscription.entitlementSnapshot);

    if (entitlement.mode === 'NONE') {
      return sessionPrice({
        mode: 'NONE',
        reason: 'PLAN_EXCLUDES',
        remaining: 0,
        perClassPriceMinor: null,
        ...base,
      });
    }

    if (entitlement.mode === 'PAY_PER_CLASS') {
      return this.perClassPrice(session, entitlement.perClassPriceMinor, base);
    }

    if (entitlement.includedPerCycle === null) {
      // Unlimited within the period.
      return {
        access: {
          mode: 'INCLUDED',
          reason: 'PLAN_INCLUDES',
          remaining: null,
          perClassPriceMinor: null,
          ...base,
        },
        coveredByPlan: true,
        amountMinor: 0n,
        currencyCode: subscription.currencyAtPurchaseCode,
        source: 'PLAN_INCLUDED',
      };
    }

    const used = await client.orm.public.ClassEnrollments
      .where((e) => e.memberId.eq(memberId))
      .where((e) => e.coveredByPlan.eq(true))
      .where((e) => e.status.neq('CANCELLED'))
      .where((e) => e.requestedAt.gte(periodStart))
      .where((e) => e.requestedAt.lt(periodEnd))
      .aggregate((a) => ({ n: a.count() }));

    const usedThisCycle = used.n;

    const remaining = Math.max(0, entitlement.includedPerCycle - usedThisCycle);

    if (remaining > 0) {
      return {
        access: {
          mode: 'INCLUDED',
          reason: 'PLAN_INCLUDES',
          remaining,
          perClassPriceMinor: null,
          ...base,
        },
        coveredByPlan: true,
        amountMinor: 0n,
        currencyCode: subscription.currencyAtPurchaseCode,
        source: 'PLAN_INCLUDED',
      };
    }

    /**
     * The allowance is spent.
     *
     * There is deliberately no path from here back to "covered": a member whose
     * included classes are used up pays the plan's per-class price if it has one
     * and the session price otherwise. Booking a class never silently consumes
     * an allowance that is not there.
     */
    if (entitlement.perClassPriceMinor !== null) {
      return this.perClassPrice(session, entitlement.perClassPriceMinor, base, {
        reason: 'PLAN_ALLOWANCE_USED',
        remaining: 0,
      });
    }

    return sessionPrice({
      mode: 'NONE',
      reason: 'PLAN_ALLOWANCE_USED',
      remaining: 0,
      perClassPriceMinor: null,
      ...base,
    });
  }

  private perClassPrice(
    session: { priceMinor: bigint; currencyCode: string },
    perClassPriceMinor: bigint | null,
    base: { currencyCode: string; subscriptionId: string },
    overrides: { reason?: ClassAccessReason; remaining?: number } = {},
  ): PriceResolution {
    /**
     * The mode stays PAY_PER_CLASS whether or not the plan names a figure.
     *
     * This matters more than it looks. A plan that charges per class and names
     * no price is not a plan that excludes classes — it charges the session's
     * price. Degrading the mode to NONE here would make `blockedReason` refuse
     * the booking outright, which is how a member on the gym's own per-class
     * plan ends up unable to book anything at all.
     */
    const access: ClassAccess = {
      mode: 'PAY_PER_CLASS',
      reason: overrides.reason ?? 'PAY_PER_CLASS',
      remaining: overrides.remaining ?? null,
      perClassPriceMinor,
      ...base,
    };

    if (perClassPriceMinor === null) {
      return {
        access,
        coveredByPlan: false,
        amountMinor: session.priceMinor,
        currencyCode: session.currencyCode,
        source: 'SESSION',
      };
    }

    return {
      access,
      coveredByPlan: false,
      amountMinor: perClassPriceMinor,
      // A plan-derived price is charged in the plan's own currency, which is the
      // currency the member's period was bought in.
      currencyCode: base.currencyCode,
      source: 'PLAN_PER_CLASS',
    };
  }
}

/**
 * Parses the snapshot defensively.
 *
 * The column is `Json`, so nothing about its shape is enforced by the database.
 * A malformed value must degrade to "grants nothing" rather than throw inside a
 * booking — an exception here would take out the whole enrollment transaction
 * over a data problem that affects one member.
 */
function parseEntitlement(snapshot: unknown): EntitlementSnapshot {
  if (snapshot === null || typeof snapshot !== 'object') {
    return { mode: 'NONE', includedPerCycle: null, perClassPriceMinor: null };
  }

  const raw = snapshot as Record<string, unknown>;
  const mode =
    raw['mode'] === 'INCLUDED' || raw['mode'] === 'PAY_PER_CLASS' ? raw['mode'] : 'NONE';

  const included = raw['includedPerCycle'];
  const includedPerCycle =
    typeof included === 'number' && Number.isInteger(included) && included >= 0
      ? included
      : null;

  return {
    mode: mode as EntitlementSnapshot['mode'],
    includedPerCycle,
    perClassPriceMinor: parseMinor(raw['perClassPriceMinor']),
  };
}

/** Money arrives from the snapshot as a decimal string, never a float. */
function parseMinor(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}
