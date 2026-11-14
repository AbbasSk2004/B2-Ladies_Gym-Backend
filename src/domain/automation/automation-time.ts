import { Temporal } from "temporal-polyfill";
import { GYM_TIME_ZONE } from "../../core/util/dates";

export interface BusinessOccurrence {
  localDate: string;
  scheduledAt: string;
  timeZone: typeof GYM_TIME_ZONE;
}

export function businessDate(now = new Date()): Temporal.PlainDate {
  return Temporal.Instant.from(now.toISOString())
    .toZonedDateTimeISO(GYM_TIME_ZONE)
    .toPlainDate();
}

export function occurrenceOn(
  date: Parameters<typeof Temporal.PlainDate.from>[0],
  hour = 8,
): BusinessOccurrence {
  const localDate = Temporal.PlainDate.from(date);
  return {
    localDate: localDate.toString(),
    scheduledAt: localDate
      .toZonedDateTime({ timeZone: GYM_TIME_ZONE, plainTime: { hour } })
      .toInstant()
      .toString(),
    timeZone: GYM_TIME_ZONE,
  };
}

/** Preserve the existing approved policy: February 29 becomes March 1 in non-leap years. */
export function birthdayInYear(
  birthDate: string,
  year: number,
): BusinessOccurrence {
  const birth = Temporal.PlainDate.from(birthDate);
  const january = Temporal.PlainDate.from({ year, month: 1, day: 1 });
  return occurrenceOn({
    year,
    month:
      birth.month === 2 && birth.day === 29 && !january.inLeapYear
        ? 3
        : birth.month,
    day:
      birth.month === 2 && birth.day === 29 && !january.inLeapYear
        ? 1
        : birth.day,
  });
}

/** A profile change after today's 08:00 schedules next year; it never creates a late greeting. */
export function nextBirthday(
  birthDate: string,
  now = new Date(),
  afterYear?: number,
): BusinessOccurrence {
  const today = businessDate(now);
  let year = Math.max(
    today.year,
    afterYear === undefined ? today.year : afterYear + 1,
  );
  let occurrence = birthdayInYear(birthDate, year);
  if (Date.parse(occurrence.scheduledAt) < now.getTime())
    occurrence = birthdayInYear(birthDate, ++year);
  return occurrence;
}

/** Prepare the next two calendar occurrences using the same Beirut/leap-day rules. */
export function birthdayHorizon(
  birthDate: string,
  now = new Date(),
  afterYear?: number,
): [BusinessOccurrence, BusinessOccurrence] {
  const upcoming = nextBirthday(birthDate, now, afterYear);
  return [
    upcoming,
    birthdayInYear(birthDate, Number(upcoming.localDate.slice(0, 4)) + 1),
  ];
}

/** A stored paid-period snapshot marks new exclusive boundaries; every legacy end is an inclusive date. */
export function expirationDate(endsAt: string, normalized = false): string {
  const local = Temporal.Instant.from(endsAt).toZonedDateTimeISO(GYM_TIME_ZONE);
  const date = local.toPlainDate();
  return (normalized ? date.subtract({ days: 1 }) : date).toString();
}

export function expirationBoundary(date: string): string {
  return occurrenceOn(Temporal.PlainDate.from(date).add({ days: 1 }), 0)
    .scheduledAt;
}

export function membershipReminder(
  endsAt: string,
  normalized = false,
): BusinessOccurrence {
  return occurrenceOn(
    Temporal.PlainDate.from(expirationDate(endsAt, normalized)).subtract({
      days: 3,
    }),
  );
}
