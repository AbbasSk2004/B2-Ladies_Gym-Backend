import { Temporal } from "temporal-polyfill";
import type { PrismaService } from "../../core/prisma/prisma.service";
import { GYM_TIME_ZONE, toIso } from "../../core/util/dates";
import { normalizePhone } from "../../core/util/normalize";
import {
  effectiveSubscriptionEnd,
  paidPeriodStart,
} from "./subscription-period";

type QueryDatabase = Pick<PrismaService, "raw"> & {
  runtime(): Pick<ReturnType<PrismaService["runtime"]>, "query">;
};

type MessageKind = "birthday" | "membership-expiry";

export interface WhatsAppMemberCandidate {
  memberId: string;
  firstName: string;
  phone: string;
}

export interface WhatsAppExpiryCandidate extends WhatsAppMemberCandidate {
  subscriptionId: string;
  expectedExpiry: string;
  expiryDate: string;
}

/** Calendar arithmetic must survive Lebanon's daylight-saving transitions. */
export function whatsAppBusinessDate(now = new Date()): Temporal.PlainDate {
  return Temporal.Instant.from(now.toISOString())
    .toZonedDateTimeISO(GYM_TIME_ZONE)
    .toPlainDate();
}

/** February 29 birthdays are celebrated on March 1 in non-leap years. */
export function isBirthdayToday(
  birthDate: string | null,
  now = new Date(),
): boolean {
  if (!birthDate) return false;
  try {
    const birth = Temporal.PlainDate.from(birthDate);
    const today = whatsAppBusinessDate(now);
    return (
      (birth.month === today.month && birth.day === today.day) ||
      (!today.inLeapYear &&
        today.month === 3 &&
        today.day === 1 &&
        birth.month === 2 &&
        birth.day === 29)
    );
  } catch {
    return false;
  }
}

/** Opt-in belongs to the actual phone at the time the member chose it. */
export function hasWhatsAppConsent(
  consent: unknown,
  phone: string | null,
  kind: MessageKind,
): boolean {
  const canonical = phone ? normalizePhone(phone) : null;
  if (
    !canonical ||
    !consent ||
    typeof consent !== "object" ||
    Array.isArray(consent)
  )
    return false;
  const preference = consent as Record<string, unknown>;
  return (
    preference.phone === canonical &&
    preference[kind === "birthday" ? "birthday" : "membershipExpiry"] === true
  );
}

export interface RenewalPeriod {
  id: string;
  memberId: string;
  planId: string;
  status: string;
  startsAt: string | null;
  endsAt: string | null;
  approvedAt: string | null;
  isRenewal: boolean;
  durationDaysAtPurchase: number;
  paidPeriodStartsAt?: string | null;
  payments: {
    memberId: string;
    subscriptionId: string | null;
    purpose: string;
    status: string;
    paidAt: string | null;
  }[];
}

/** Mirrors activationPeriod: carried-forward renewal or deliberate AFTER_CURRENT switch. */
export function isConfirmedConsecutiveRenewal(
  current: Pick<
    RenewalPeriod,
    "id" | "memberId" | "planId" | "endsAt" | "paidPeriodStartsAt"
  >,
  next: RenewalPeriod,
): boolean {
  const boundary = current.endsAt
    ? effectiveSubscriptionEnd(
        current.endsAt,
        current.paidPeriodStartsAt,
      ).getTime()
    : NaN;
  const starts = next.startsAt ? Date.parse(next.startsAt) : NaN;
  const ends = next.endsAt ? Date.parse(next.endsAt) : NaN;
  if (
    next.id === current.id ||
    next.memberId !== current.memberId ||
    next.status !== "ACTIVE" ||
    !next.approvedAt ||
    !Number.isFinite(Date.parse(next.approvedAt)) ||
    !Number.isFinite(boundary) ||
    !Number.isFinite(starts) ||
    !Number.isFinite(ends) ||
    ends <= boundary ||
    ends <= starts
  )
    return false;
  if (
    !next.payments.some(
      (payment) =>
        payment.memberId === current.memberId &&
        payment.subscriptionId === next.id &&
        payment.purpose === "MEMBERSHIP" &&
        payment.status === "PAID" &&
        payment.paidAt !== null &&
        Number.isFinite(Date.parse(payment.paidAt)),
    )
  )
    return false;
  const legacyBoundary = current.endsAt ? Date.parse(current.endsAt) : NaN;
  if (
    starts === boundary ||
    (!next.paidPeriodStartsAt && starts === legacyBoundary)
  )
    return true;
  const purchasedStart = paidPeriodStart(next);
  return (
    next.planId === current.planId &&
    next.isRenewal &&
    (purchasedStart?.getTime() === boundary ||
      (!next.paidPeriodStartsAt &&
        purchasedStart?.getTime() === legacyBoundary))
  );
}

async function birthdayCandidates(
  prisma: QueryDatabase,
  now: Date,
  memberId: string | null,
): Promise<WhatsAppMemberCandidate[]> {
  const today = whatsAppBusinessDate(now);
  const leapBirthday =
    !today.inLeapYear && today.month === 3 && today.day === 1;
  const rows = await prisma.runtime().query(
    prisma.raw.sql`
    SELECT m.id AS "memberId", u.first_name AS "firstName", u.phone_normalized AS phone
    FROM members m JOIN users u ON u.id = m.user_id
    WHERE m.archived_at IS NULL AND u.status = 'ACTIVE' AND u.role = 'MEMBER'
      AND (${memberId === null} OR m.id = ${memberId ?? "00000000-0000-0000-0000-000000000000"}::uuid)
      AND m.birth_date IS NOT NULL
      AND (m.whatsapp_consent->>'birthday') = 'true'
      AND (m.whatsapp_consent->>'phone') = u.phone_normalized
      AND ((EXTRACT(MONTH FROM m.birth_date) = ${today.month} AND EXTRACT(DAY FROM m.birth_date) = ${today.day})
        OR (${leapBirthday} AND EXTRACT(MONTH FROM m.birth_date) = 2 AND EXTRACT(DAY FROM m.birth_date) = 29))
    ORDER BY m.id
  `
      .returnsRow({
        memberId: "pg/uuid@1",
        firstName: "pg/text@1",
        phone: "pg/text@1",
      })
      .build(),
  );
  return rows.filter((row) => normalizePhone(row.phone) !== null);
}

export function listWhatsAppBirthdayCandidates(
  prisma: QueryDatabase,
  now = new Date(),
): Promise<WhatsAppMemberCandidate[]> {
  return birthdayCandidates(prisma, now, null);
}

/** A delayed delivery must still be on this year's birthday with current consent. */
export async function isWhatsAppBirthdayEligible(
  prisma: QueryDatabase,
  memberId: string,
  year: number,
  now = new Date(),
): Promise<WhatsAppMemberCandidate | null> {
  if (whatsAppBusinessDate(now).year !== year) return null;
  const [candidate] = await birthdayCandidates(prisma, now, memberId);
  return candidate ?? null;
}

/**
 * The original period must still be usable and expire on today + 3 Beirut
 * calendar days. A PAID pending activation is not a confirmed renewal. A
 * same-plan renewal already marks this original EXPIRED; the NOT EXISTS also
 * catches a confirmed, deliberately scheduled next period of a different plan.
 */
async function reminderCandidates(
  prisma: QueryDatabase,
  now: Date,
  subscriptionId: string | null,
  expectedExpiry: string | null,
): Promise<WhatsAppExpiryCandidate[]> {
  const expiryDate = whatsAppBusinessDate(now).add({ days: 3 }).toString();
  const rows = await prisma.runtime().query(
    prisma.raw.sql`
    SELECT s.id AS "subscriptionId", s.member_id AS "memberId", u.first_name AS "firstName",
      u.phone_normalized AS phone, s.ends_at::text AS "expectedExpiry",
      (CASE WHEN s.paid_period_starts_at IS NOT NULL
        THEN (s.ends_at AT TIME ZONE ${GYM_TIME_ZONE})::date-1
        ELSE (s.ends_at AT TIME ZONE ${GYM_TIME_ZONE})::date END)::text AS "expiryDate"
    FROM subscriptions s JOIN members m ON m.id = s.member_id JOIN users u ON u.id = m.user_id
    WHERE s.status = 'ACTIVE' AND s.starts_at <= ${now.toISOString()}::timestamptz
      AND (CASE WHEN s.paid_period_starts_at IS NOT NULL THEN s.ends_at
        ELSE (((s.ends_at AT TIME ZONE ${GYM_TIME_ZONE})::date+1)::timestamp AT TIME ZONE ${GYM_TIME_ZONE}) END) > ${now.toISOString()}::timestamptz
      AND (CASE WHEN s.paid_period_starts_at IS NOT NULL
        THEN (s.ends_at AT TIME ZONE ${GYM_TIME_ZONE})::date-1
        ELSE (s.ends_at AT TIME ZONE ${GYM_TIME_ZONE})::date END) = ${expiryDate}::date
      AND (${subscriptionId === null} OR s.id = ${subscriptionId ?? "00000000-0000-0000-0000-000000000000"}::uuid)
      AND (${expectedExpiry === null} OR s.ends_at = ${expectedExpiry ?? now.toISOString()}::timestamptz)
      AND m.archived_at IS NULL AND u.status = 'ACTIVE' AND u.role = 'MEMBER'
      AND (m.whatsapp_consent->>'membershipExpiry') = 'true'
      AND (m.whatsapp_consent->>'phone') = u.phone_normalized
      AND NOT EXISTS (
        SELECT 1 FROM subscriptions renewal
        WHERE renewal.id <> s.id AND renewal.member_id = s.member_id
          AND renewal.status = 'ACTIVE' AND renewal.approved_at IS NOT NULL
          AND renewal.starts_at IS NOT NULL AND renewal.ends_at > renewal.starts_at
          AND renewal.ends_at > (CASE WHEN s.paid_period_starts_at IS NOT NULL THEN s.ends_at
            ELSE (((s.ends_at AT TIME ZONE ${GYM_TIME_ZONE})::date+1)::timestamp AT TIME ZONE ${GYM_TIME_ZONE}) END)
          AND ((renewal.paid_period_starts_at IS NULL AND renewal.starts_at=s.ends_at)
            OR (renewal.paid_period_starts_at IS NULL AND renewal.plan_id=s.plan_id AND renewal.is_renewal
              AND GREATEST(renewal.starts_at,renewal.ends_at-make_interval(secs=>renewal.duration_days_at_purchase*86400))=s.ends_at)
            OR renewal.starts_at = (CASE WHEN s.paid_period_starts_at IS NOT NULL THEN s.ends_at
            ELSE (((s.ends_at AT TIME ZONE ${GYM_TIME_ZONE})::date+1)::timestamp AT TIME ZONE ${GYM_TIME_ZONE}) END) OR (
            renewal.plan_id = s.plan_id AND renewal.is_renewal
            AND COALESCE(renewal.paid_period_starts_at,GREATEST(renewal.starts_at, renewal.ends_at - make_interval(secs => renewal.duration_days_at_purchase * 86400))) =
              (CASE WHEN s.paid_period_starts_at IS NOT NULL THEN s.ends_at
                ELSE (((s.ends_at AT TIME ZONE ${GYM_TIME_ZONE})::date+1)::timestamp AT TIME ZONE ${GYM_TIME_ZONE}) END)
          ))
          AND EXISTS (
            SELECT 1 FROM payments p WHERE p.subscription_id = renewal.id AND p.member_id = s.member_id
              AND p.purpose = 'MEMBERSHIP' AND p.status = 'PAID' AND p.paid_at IS NOT NULL
          )
      )
    ORDER BY s.id
  `
      .returnsRow({
        subscriptionId: "pg/uuid@1",
        memberId: "pg/uuid@1",
        firstName: "pg/text@1",
        phone: "pg/text@1",
        expectedExpiry: "pg/text@1",
        expiryDate: "pg/text@1",
      })
      .build(),
  );
  return rows
    .filter((row) => normalizePhone(row.phone) !== null)
    .map((row) => ({ ...row, expectedExpiry: toIso(row.expectedExpiry) }));
}

export function listWhatsAppReminderCandidates(
  prisma: QueryDatabase,
  now = new Date(),
): Promise<WhatsAppExpiryCandidate[]> {
  return reminderCandidates(prisma, now, null, null);
}

/** Used immediately before delivery, independent of Nest modules or scheduling. */
export async function isWhatsAppReminderEligible(
  prisma: QueryDatabase,
  subscriptionId: string,
  expectedExpiry: string,
  now = new Date(),
): Promise<Pick<
  WhatsAppExpiryCandidate,
  "memberId" | "firstName" | "phone" | "expiryDate"
> | null> {
  const [candidate] = await reminderCandidates(
    prisma,
    now,
    subscriptionId,
    expectedExpiry,
  );
  return candidate
    ? {
        memberId: candidate.memberId,
        firstName: candidate.firstName,
        phone: candidate.phone,
        expiryDate: candidate.expiryDate,
      }
    : null;
}
