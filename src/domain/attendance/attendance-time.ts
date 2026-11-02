import { Temporal } from 'temporal-polyfill';
import { AppError } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { GYM_TIME_ZONE } from '../../core/util/dates';

export { GYM_TIME_ZONE } from '../../core/util/dates';
export const CLOCK_SKEW_MS = 60_000;

export function validateVisitTime(value: string | Date, field: string, now = new Date()): Date {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getTime() > now.getTime() + CLOCK_SKEW_MS) {
    throw new AppError(ErrorCode.VALIDATION, {
      message: 'Visit times cannot be in the future',
      details: { [field]: ['notInFuture'] },
    });
  }
  return date;
}

export function validateVisitOrder(checkedInAt: Date, checkedOutAt: Date): void {
  if (checkedOutAt.getTime() < checkedInAt.getTime()) {
    throw new AppError(ErrorCode.VALIDATION, {
      message: 'Check-out time cannot be earlier than check-in',
      details: { checkedOutAt: ['afterCheckIn'] },
    });
  }
}

/** Inclusive Beirut calendar dates become an exclusive UTC upper boundary. */
export function visitDateRange(
  query: { history?: 'recent' | 'record'; from?: string; to?: string },
  now = new Date(),
): { from: Date; to: Date } | null {
  if (!query.history && !query.from && !query.to) return null;
  const today = Temporal.Instant.from(now.toISOString()).toZonedDateTimeISO(GYM_TIME_ZONE).toPlainDate();
  try {
    const from = query.history === 'recent'
      ? today
      : query.from ? Temporal.PlainDate.from(query.from) : today.with({ day: 1 });
    const to = query.history === 'recent'
      ? today
      : query.to ? Temporal.PlainDate.from(query.to) : today;
    if (Temporal.PlainDate.compare(from, to) > 0) throw new Error('date order');
    return {
      from: new Date(from.toZonedDateTime(GYM_TIME_ZONE).epochMilliseconds),
      to: new Date(to.add({ days: 1 }).toZonedDateTime(GYM_TIME_ZONE).epochMilliseconds),
    };
  } catch {
    throw new AppError(ErrorCode.VALIDATION, {
      message: 'Choose a valid date range',
      details: { from: ['validDateRange'] },
    });
  }
}
