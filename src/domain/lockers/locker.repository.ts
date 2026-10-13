import { Injectable } from '@nestjs/common';
import type { LockerAssignment, LockerKey, LockerState } from '../../core/prisma/types';
import type { TxContext } from '../../core/prisma/db';
import { PrismaService } from '../../core/prisma/prisma.service';

/**
 * The queries that make a locker key safe to hand out.
 *
 * A repository exists here rather than in the service because the operation that
 * matters — "take this key if it is free" — is the one place where a read and a
 * write must not be separated, and it is reached from two directions: the board
 * (`POST /admin/lockers/:id/assign`) and the check-in transaction. Both go
 * through `lockForAssignment` so they cannot disagree about what "free" means.
 *
 * The lock is not the guarantee; the partial unique index
 * `locker_assignments_one_open_per_key` is (§21). The lock exists so the common
 * case fails as a clear 409 with a reason instead of as a constraint violation,
 * and so `state` is read at a moment when it cannot change underneath.
 */

export interface LockedKey {
  id: string;
  label: string;
  state: LockerState;
  note: string | null;
}

/** An assignment's scalar columns — what the ORM returns without its relations. */
type AssignmentRow = Omit<
  LockerAssignment,
  'assignedBy' | 'attendance' | 'lockerKey' | 'member' | 'releasedBy'
>;

/** A locker key's scalar columns. */
type KeyRow = Omit<LockerKey, 'lockerAssignments'>;

/** A `timestamptz` write value; the codec encodes it to PostgreSQL text. */
type Timestamp = NonNullable<LockerAssignment['releasedAt']>;

@Injectable()
export class LockerRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Takes the key row and holds it for the rest of the transaction.
   *
   * `SELECT … FOR UPDATE` on `locker_keys` serialises two receptionists reaching
   * for the same key: the second blocks here until the first commits, then reads
   * the state that the first left behind. Without it both would read AVAILABLE
   * and both would try to insert — one of them losing to the unique index, which
   * is correct but arrives as a constraint violation rather than a plain answer.
   */
  async lockForAssignment(
    tx: TxContext,
    lockerKeyId: string,
  ): Promise<LockedKey | null> {
    const rows = await tx.query(
      this.prisma.raw.sql`
        SELECT id, label, state, note
        FROM locker_keys
        WHERE id = CAST(${lockerKeyId} AS uuid)
        FOR UPDATE
      `
        .returnsRow({
          id: 'pg/uuid@1',
          label: 'pg/text@1',
          state: 'pg/text@1',
          note: 'pg/text@1',
        })
        .build(),
    );
    const row = rows[0];
    return row
      ? { id: row.id, label: row.label, state: row.state as LockerState, note: row.note }
      : null;
  }

  /** The open assignment on a key, if it is out with someone. */
  findOpenForKey(
    tx: TxContext,
    lockerKeyId: string,
  ): Promise<AssignmentRow | null> {
    return tx.orm.public.LockerAssignments
      .where((assignment) => assignment.lockerKeyId.eq(lockerKeyId))
      .where((assignment) => assignment.releasedAt.isNull())
      .first();
  }

  /** The key a visit is holding, if any. At most one by construction. */
  findOpenForVisit(
    tx: TxContext,
    attendanceId: string,
  ): Promise<(AssignmentRow & { lockerKey: KeyRow | null }) | null> {
    return tx.orm.public.LockerAssignments
      .where((assignment) => assignment.attendanceId.eq(attendanceId))
      .where((assignment) => assignment.releasedAt.isNull())
      .include('lockerKey')
      .first();
  }

  /**
   * Takes the visit row and holds it, if the visit is still open.
   *
   * The predicate is part of the lock: a visit closed a moment ago matches no
   * row, so the caller learns it is not open rather than attaching a key to a
   * finished visit. Holding the row is what serialises two assign actions
   * against one visit.
   */
  async lockOpenVisit(
    tx: TxContext,
    attendanceId: string,
  ): Promise<{ id: string; memberId: string } | null> {
    const rows = await tx.query(
      this.prisma.raw.sql`
        SELECT id, member_id FROM attendance
        WHERE id = CAST(${attendanceId} AS uuid)
          AND checked_out_at IS NULL
        FOR UPDATE
      `
        .returnsRow({ id: 'pg/uuid@1', member_id: 'pg/uuid@1' })
        .build(),
    );
    const row = rows[0];
    return row ? { id: row.id, memberId: row.member_id } : null;
  }

  /**
   * Closes every open assignment on a visit and reports what was released.
   *
   * A conditional update rather than a load-then-save: a double check-out
   * matches zero rows on the second attempt, so a key can never be released
   * twice with two different timestamps (§"Check-out").
   */
  async releaseForVisit(
    tx: TxContext,
    input: { attendanceId: string; releasedAt: Timestamp; releasedById: string | null },
  ): Promise<{ id: string; lockerKeyId: string }[]> {
    const open = await tx.orm.public.LockerAssignments
      .where((assignment) => assignment.attendanceId.eq(input.attendanceId))
      .where((assignment) => assignment.releasedAt.isNull())
      .select('id', 'lockerKeyId')
      .all();
    if (open.length === 0) return [];

    const count = await tx.orm.public.LockerAssignments
      .where((assignment) => assignment.id.in(open.map((row) => row.id)))
      .where((assignment) => assignment.releasedAt.isNull())
      .updateAndCount({ releasedAt: input.releasedAt, releasedById: input.releasedById });

    return count === open.length ? open : [];
  }

  /**
   * Closes the open assignment on a key, whoever holds it.
   *
   * Used by the explicit release action, where the desk hands back a key without
   * closing the visit — a member who has finished with her locker but is still
   * in the building.
   */
  async releaseForKey(
    tx: TxContext,
    input: { lockerKeyId: string; releasedAt: Timestamp; releasedById: string | null },
  ): Promise<AssignmentRow | null> {
    const open = await this.findOpenForKey(tx, input.lockerKeyId);
    if (!open) return null;

    const count = await tx.orm.public.LockerAssignments
      .where((assignment) => assignment.id.eq(open.id))
      .where((assignment) => assignment.releasedAt.isNull())
      .updateAndCount({ releasedAt: input.releasedAt, releasedById: input.releasedById });
    if (count === 0) return null;

    return { ...open, releasedAt: input.releasedAt, releasedById: input.releasedById };
  }
}
