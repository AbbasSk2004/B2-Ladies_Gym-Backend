export type MembershipStartTiming = 'IMMEDIATE' | 'AFTER_CURRENT';

type Period = { status: string; startsAt: string | null; endsAt: string | null };
const MS_PER_DAY = 86_400_000;

/** The purchased cycle can start after the carried-forward access start. */
export function paidPeriodStart(subscription: Pick<Period, 'startsAt' | 'endsAt'> & { isRenewal: boolean; durationDaysAtPurchase: number }): Date | null {
  if (!subscription.startsAt || !subscription.endsAt) return null;
  const purchasedStart = Date.parse(subscription.endsAt) - subscription.durationDaysAtPurchase * MS_PER_DAY;
  return new Date(subscription.isRenewal ? Math.max(Date.parse(subscription.startsAt), purchasedStart) : subscription.startsAt);
}

/** Access is granted on [startsAt, endsAt), independently of the expiry job. */
export function isSubscriptionUsable(subscription: Period, now: Date = new Date()): boolean {
  return subscription.status === 'ACTIVE' && subscription.startsAt !== null && subscription.endsAt !== null &&
    Date.parse(subscription.startsAt) <= now.getTime() && now.getTime() < Date.parse(subscription.endsAt);
}

/** A replacement renewal carries the remaining paid access into the new row. */
export function activationPeriod(
  now: Date,
  durationDays: number,
  samePlan: Pick<Period, 'startsAt' | 'endsAt'> | null,
  startsAfter: string | null,
): { startsAt: Date; endsAt: Date; paidPeriodStartsAt: Date } {
  const renewing = samePlan?.endsAt != null && Date.parse(samePlan.endsAt) > now.getTime();
  const paidPeriodStartsAt = renewing ? new Date(samePlan!.endsAt!) :
    startsAfter && Date.parse(startsAfter) > now.getTime() ? new Date(startsAfter) : now;
  return {
    startsAt: renewing && samePlan!.startsAt ? new Date(samePlan!.startsAt) : paidPeriodStartsAt,
    endsAt: new Date(paidPeriodStartsAt.getTime() + durationDays * MS_PER_DAY),
    paidPeriodStartsAt,
  };
}
