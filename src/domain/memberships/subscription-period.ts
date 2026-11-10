import { Temporal } from "temporal-polyfill";
import {
  businessDate,
  expirationBoundary,
  expirationDate,
} from "../automation/automation-time";
import { GYM_TIME_ZONE } from "../../core/util/dates";
import type { PrismaService } from "../../core/prisma/prisma.service";

export type MembershipStartTiming = "IMMEDIATE" | "AFTER_CURRENT";

type Period = {
  status: string;
  startsAt: string | null;
  endsAt: string | null;
  paidPeriodStartsAt?: string | null;
};
const MS_PER_DAY = 86_400_000;

/** The purchased cycle can start after the carried-forward access start. */
export function paidPeriodStart(
  subscription: Pick<Period, "startsAt" | "endsAt"> & {
    isRenewal: boolean;
    durationDaysAtPurchase: number;
    paidPeriodStartsAt?: string | null;
  },
): Date | null {
  if (!subscription.startsAt || !subscription.endsAt) return null;
  if (subscription.paidPeriodStartsAt)
    return new Date(subscription.paidPeriodStartsAt);
  const purchasedStart =
    Date.parse(subscription.endsAt) -
    subscription.durationDaysAtPurchase * MS_PER_DAY;
  return new Date(
    subscription.isRenewal
      ? Math.max(Date.parse(subscription.startsAt), purchasedStart)
      : subscription.startsAt,
  );
}

/** Legacy time-of-day ends become the same calendar date's exclusive next Beirut midnight. */
export function effectiveSubscriptionEnd(
  endsAt: string,
  paidPeriodStartsAt?: string | null,
): Date {
  return new Date(
    expirationBoundary(expirationDate(endsAt, Boolean(paidPeriodStartsAt))),
  );
}

export function subscriptionEndExpression(
  raw: PrismaService["raw"],
  column: Parameters<PrismaService["raw"]["sql"]>[1],
  paidPeriodStartsAt: Parameters<PrismaService["raw"]["sql"]>[1],
) {
  return raw.sql`(CASE WHEN ${paidPeriodStartsAt} IS NOT NULL THEN ${column}
    ELSE (((${column} AT TIME ZONE ${GYM_TIME_ZONE})::date+1)::timestamp AT TIME ZONE ${GYM_TIME_ZONE}) END)`.returns(
    "pg/timestamptz-string@1",
  );
}

export function subscriptionEndAfter(
  raw: PrismaService["raw"],
  column: Parameters<PrismaService["raw"]["sql"]>[1],
  now: Date,
  paidPeriodStartsAt: Parameters<PrismaService["raw"]["sql"]>[1],
) {
  return raw.sql`${subscriptionEndExpression(raw, column, paidPeriodStartsAt)} > ${now.toISOString()}::timestamptz`
    .returns("pg/bool@1")
    .buildAst();
}

export function subscriptionEndDue(
  raw: PrismaService["raw"],
  column: Parameters<PrismaService["raw"]["sql"]>[1],
  now: Date,
  paidPeriodStartsAt: Parameters<PrismaService["raw"]["sql"]>[1],
) {
  return raw.sql`${subscriptionEndExpression(raw, column, paidPeriodStartsAt)} <= ${now.toISOString()}::timestamptz`
    .returns("pg/bool@1")
    .buildAst();
}

/** Access is granted on [startsAt, endsAt), independently of the expiry job. */
export function isSubscriptionUsable(
  subscription: Period,
  now: Date = new Date(),
): boolean {
  return (
    subscription.status === "ACTIVE" &&
    subscription.startsAt !== null &&
    subscription.endsAt !== null &&
    Date.parse(subscription.startsAt) <= now.getTime() &&
    now.getTime() <
      effectiveSubscriptionEnd(
        subscription.endsAt,
        subscription.paidPeriodStartsAt,
      ).getTime()
  );
}

/** A replacement renewal carries the remaining paid access into the new row. */
export function activationPeriod(
  now: Date,
  durationDays: number,
  samePlan: Pick<Period, "startsAt" | "endsAt" | "paidPeriodStartsAt"> | null,
  startsAfter: string | null,
  startsAfterPaidPeriod?: string | null,
): { startsAt: Date; endsAt: Date; paidPeriodStartsAt: Date } {
  const renewing =
    samePlan?.endsAt != null &&
    effectiveSubscriptionEnd(
      samePlan.endsAt,
      samePlan.paidPeriodStartsAt,
    ).getTime() > now.getTime();
  const deferred =
    !renewing &&
    startsAfter !== null &&
    effectiveSubscriptionEnd(startsAfter, startsAfterPaidPeriod).getTime() >
      now.getTime();
  const paidPeriodStartsAt = renewing
    ? effectiveSubscriptionEnd(samePlan!.endsAt!, samePlan!.paidPeriodStartsAt)
    : deferred
      ? effectiveSubscriptionEnd(startsAfter!, startsAfterPaidPeriod)
      : now;
  // Preserve the snapshotted number of purchased days. Calendar dates, rather than elapsed
  // milliseconds, prevent DST or the purchase hour from shortening the final paid date.
  // Carried access starts at the previous expiration date's next midnight.
  // Add purchased days to that previous date, avoiding an extra day on renewal.
  const expiresOn = businessDate(paidPeriodStartsAt).add({
    days: durationDays - (renewing || deferred ? 1 : 0),
  });
  return {
    startsAt:
      renewing && samePlan!.startsAt
        ? new Date(samePlan!.startsAt)
        : paidPeriodStartsAt,
    endsAt: new Date(
      expirationBoundary(Temporal.PlainDate.from(expiresOn).toString()),
    ),
    paidPeriodStartsAt,
  };
}
