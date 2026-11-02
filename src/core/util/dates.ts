/**
 * Timestamp presentation for API responses.
 *
 * WHY THIS EXISTS
 * ---------------
 * Prisma 6 decoded `timestamp` / `timestamptz` columns into JavaScript `Date`
 * objects, and every view in this application called `.toISOString()` on them,
 * so the wire format has always been ISO 8601 with a `Z` suffix —
 * `2026-10-09T12:55:43.895Z`.
 *
 * Prisma 8's contract carries those columns through the `*String` codecs (the
 * `*Temporal` ones need a global `Temporal`, which Node 24 does not ship, and
 * PSL exposes no `Date`-returning timestamptz codec at all). So the runtime now
 * hands back PostgreSQL's own text — `2026-10-09 12:55:43.895+00` — which is a
 * different string on the wire.
 *
 * `new Date(pgText)` parses that form exactly, offsets included, and
 * `.toISOString()` reproduces the Prisma 6 output byte for byte. This helper is
 * therefore a *presentation* step applied where a view is built, not a decode
 * step applied on read: the database value stays what it is, and the API keeps
 * the shape its clients already depend on.
 */

/** A timestamp column as the runtime returns it. */
export type PgTimestampString = string;

/** The gym's business calendar, shared by attendance and scheduled messages. */
export const GYM_TIME_ZONE = 'Asia/Beirut';

/**
 * A `Temporal.Instant`, as the contract's `temporal.updatedAt()` columns return.
 *
 * Named structurally rather than imported from the polyfill so this module
 * stays free of a runtime dependency on it — `db.ts` is what installs the
 * global, and only the columns that use a Temporal codec ever need it.
 */
interface InstantLike {
  readonly epochMilliseconds: number;
  toString(): string;
}

function isInstant(value: object): value is InstantLike {
  return typeof (value as InstantLike).epochMilliseconds === 'number';
}

/**
 * PostgreSQL timestamp text — or the `Temporal.Instant` an `updatedAt` column
 * decodes to — turned into the ISO-8601 string the API has always emitted.
 *
 * `null` and `undefined` pass through, so a nullable column stays nullable and
 * callers can use this directly in a view mapper.
 */
export function toIso(value: PgTimestampString): string;
export function toIso(value: PgTimestampString | null): string | null;
export function toIso(value: PgTimestampString | undefined): string | undefined;
export function toIso(value: string | object | null | undefined): string | null | undefined {
  if (value === null || value === undefined) return value as null | undefined;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  if (value instanceof Date) return value.toISOString();
  // `Temporal.Instant.toString()` is already the ISO-8601 form with a `Z`.
  if (isInstant(value)) return value.toString();
  return String(value);
}

/**
 * PostgreSQL `date` text (`1990-05-14`) to the ISO instant Prisma 6 produced
 * for the same column.
 *
 * The Prisma 6 client read a `date` as midnight UTC, so this must not apply the
 * server's local offset — `Date.UTC` is the whole point of the separate helper.
 */
export function dateToIso(value: string): string;
export function dateToIso(value: string | null): string | null;
export function dateToIso(value: string | undefined): string | undefined;
export function dateToIso(value: string | null | undefined): string | null | undefined {
  if (value === null || value === undefined) return value;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return toIso(value);
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).toISOString();
}
