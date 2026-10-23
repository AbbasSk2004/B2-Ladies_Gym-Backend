import { Injectable } from '@nestjs/common';
import type { LockerAssignment, LockerKey, User } from '../../core/prisma/types';
import { asTimestamp, asVarchar } from '../../core/prisma/types';
import type { TxContext } from '../../core/prisma/db';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { resolvePage, type Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';
import { toIso } from '../../core/util/dates';
import { normalizeSearch } from '../../core/util/normalize';
import { escapeLikePattern } from '../../core/util/sql';
import { LockerRepository } from './locker.repository';
import type { AssignLockerDto, CreateLockerDto, LockersQuery, UpdateLockerDto } from './dto/locker.dto';
import type { LockerAssignmentView, LockerHolderView, LockerStatus, LockerView } from './views';

export interface LockerActor {
  userId: string;
  role: 'ADMIN' | 'MEMBER';
  ip?: string;
  userAgent?: string;
}

/** The member columns a board or history row needs to name a holder. */
type HolderRow = {
  id: string;
  user: Pick<User, 'displayName' | 'firstName' | 'fatherName' | 'familyName' | 'phone'> | null;
};

function holderView(member: HolderRow | null): LockerHolderView | null {
  if (!member) return null;
  const user = member.user!;
  const name =
    user.displayName ??
    [user.firstName, user.fatherName, user.familyName].filter(Boolean).join(' ');
  return { id: member.id, displayName: name, phone: user.phone };
}

/** A locker key's scalar columns, with the assignments the board reads. */
type BoardKey = Pick<LockerKey, 'id' | 'label' | 'state' | 'note' | 'updatedAt'> & {
  lockerAssignments: (Pick<
    LockerAssignment,
    'id' | 'attendanceId' | 'assignedAt'
  > & { member: HolderRow | null })[];
};

/**
 * Prisma 6's `@updatedAt` stamped `updated_at` on every write; the inferred
 * contract cannot express that attribute, so the column has to be set here.
 */
const touchNow = (): LockerKey['updatedAt'] => asTimestamp<LockerKey['updatedAt']>(new Date());

/**
 * The locker board, and the two ways a key leaves it.
 *
 * Everything here is append-only in effect: a key is never deleted and an
 * assignment is never rewritten — releasing stamps `released_at` and leaves the
 * row. That is what makes "who held key 14 last Tuesday" answerable, which the
 * frontend's model destroyed by nulling the assignment fields on release (§21).
 *
 * `IN_USE` is not a column. It is what an open assignment means, computed on
 * every read, so a key cannot be listed as free while a member still holds it.
 */
@Injectable()
export class LockersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: LockerRepository,
    private readonly audit: AuditService,
  ) {}

  /* ------------------------------------------------------------------ */
  /* The board                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * Filtered keys, with whoever is holding them.
   *
   * Sorted numerically on the label, matching the frontend's
   * `localeCompare(…, { numeric: true })` so "2" precedes "10". Done here rather
   * than in SQL because the label is free text and an `::int` cast would raise
   * on a long numeric label, turning a cosmetic concern into a 500. The physical
   * key set is small: sort the matches before slicing so pages stay natural.
   */
  async board(query: LockersQuery = {}): Promise<Page<LockerView>> {
    const { page, pageSize, skip } = resolvePage({ ...query, pageSize: query.pageSize ?? 10 });
    const term = normalizeSearch(query.q) ?? normalizeSearch(query.search);
    let keys = this.prisma.orm.public.LockerKeys;

    if (term) {
      const escaped = escapeLikePattern(term);
      keys = keys.where((key) => this.prisma.raw.sql`
        lower(${key.label}) LIKE '%' || lower(${escaped}) || '%' ESCAPE '\\'
      `.returns('pg/bool@1').buildAst());
    }
    if (query.status) {
      const status = query.status;
      keys = keys.where((key) => this.prisma.raw.sql`
        (CASE WHEN EXISTS (
          SELECT 1 FROM locker_assignments a
          WHERE a.locker_key_id = ${key.id} AND a.released_at IS NULL
        ) THEN 'IN_USE' ELSE CAST(${key.state} AS text) END) = ${status}
      `.returns('pg/bool@1').buildAst());
    }

    const matches = await keys
      .include('lockerAssignments', (assignment) =>
        assignment
          .where((open) => open.releasedAt.isNull())
          .include('member', (member) =>
            member
              .select('id')
              .include('user', (user) =>
                user.select('displayName', 'firstName', 'fatherName', 'familyName', 'phone'),
              ),
          ),
      )
      .all();

    const sorted = matches
      .map((key) => this.toView(key))
      .sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true })
        || a.label.localeCompare(b.label, 'en') || a.id.localeCompare(b.id));
    const total = sorted.length;
    return { items: sorted.slice(skip, skip + pageSize), total, page, pageSize, hasMore: skip + pageSize < total };
  }

  async getBoardKey(lockerKeyId: string): Promise<LockerView> {
    const key = await this.prisma.orm.public.LockerKeys
      .include('lockerAssignments', (assignment) =>
        assignment
          .where((open) => open.releasedAt.isNull())
          .include('member', (member) =>
            member
              .select('id')
              .include('user', (user) =>
                user.select('displayName', 'firstName', 'fatherName', 'familyName', 'phone'),
              ),
          ),
      )
      .first({ id: lockerKeyId });
    if (!key) throw errors.notFound('locker key');
    return this.toView(key);
  }

  /**
   * A key's history, newest first.
   *
   * The read that did not exist before: the frontend could only ever show the
   * current holder, because releasing a key erased the record of the previous
   * one.
   */
  async history(
    lockerKeyId: string,
    query: { page: number; pageSize: number; skip: number },
  ): Promise<Page<LockerAssignmentView>> {
    const key = await this.prisma.orm.public.LockerKeys
      .select('id', 'label')
      .first({ id: lockerKeyId });
    if (!key) throw errors.notFound('locker key');

    const assignments = this.prisma.orm.public.LockerAssignments.where(
      (assignment) => assignment.lockerKeyId.eq(lockerKeyId),
    );

    const [rows, counted] = await Promise.all([
      assignments
        .orderBy([(row) => row.assignedAt.desc(), (row) => row.id.desc()])
        .offset(query.skip)
        .limit(query.pageSize)
        .include('member', (member) =>
          member
            .select('id')
            .include('user', (user) =>
              user.select('displayName', 'firstName', 'fatherName', 'familyName', 'phone'),
            ),
        )
        .include('assignedBy', (user) => user.select('firstName', 'familyName'))
        .include('releasedBy', (user) => user.select('firstName', 'familyName'))
        .all(),
      assignments.aggregate((aggregate) => ({ total: aggregate.count() })),
    ]);
    const total = counted.total;

    return {
      items: rows.map((row) => ({
        id: row.id,
        lockerKeyId: row.lockerKeyId,
        lockerLabel: key.label,
        member: holderView(row.member),
        attendanceId: row.attendanceId,
        assignedAt: toIso(row.assignedAt),
        assignedByLabel: personLabel(row.assignedBy),
        releasedAt: toIso(row.releasedAt),
        releasedByLabel: personLabel(row.releasedBy),
      })),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Adding and editing keys                                             */
  /* ------------------------------------------------------------------ */

  async create(input: CreateLockerDto, actor: LockerActor): Promise<LockerView> {
    /**
     * A duplicate label is caught by `locker_keys_label_key` and mapped to 409
     * by the exception filter, so there is no read-then-write here: two admins
     * adding the same label at once already cannot both succeed.
     */
    const key = await this.prisma.orm.public.LockerKeys.create({
      label: asVarchar<32>(input.label),
      note: input.note === undefined ? null : asVarchar<255>(input.note),
      updatedAt: touchNow(),
    });

    await this.audit.record({
      action: 'LOCKER_UPDATED',
      entity: 'LOCKER',
      entityId: key.id,
      subject: key.label,
      actorId: actor.userId,
      actorRole: actor.role,
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { created: true },
    });

    return this.getBoardKey(key.id);
  }

  async update(
    lockerKeyId: string,
    input: UpdateLockerDto,
    actor: LockerActor,
  ): Promise<LockerView> {
    const key = await this.prisma.orm.public.LockerKeys
      .select('id', 'label')
      .first({ id: lockerKeyId });
    if (!key) throw errors.notFound('locker key');

    await this.prisma.orm.public.LockerKeys.where({ id: lockerKeyId }).update({
      ...(input.label === undefined ? {} : { label: asVarchar<32>(input.label) }),
      // Absent keeps the note; an explicit null clears it.
      ...(input.note === undefined
        ? {}
        : { note: input.note === null ? null : asVarchar<255>(input.note) }),
      updatedAt: touchNow(),
    });

    await this.audit.record({
      action: 'LOCKER_UPDATED',
      entity: 'LOCKER',
      entityId: lockerKeyId,
      subject: input.label ?? key.label,
      actorId: actor.userId,
      actorRole: actor.role,
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { label: input.label ?? null, note: input.note ?? null },
    });

    return this.getBoardKey(lockerKeyId);
  }

  /**
   * Withdraw a key from service, or put it back.
   *
   * A key that is out with a member cannot be withdrawn — the frontend enforced
   * this too (`setLockerStatus` threw `INVALID_STATE`), and it is the one place
   * where the old two-field model could still be made to contradict itself. Here
   * the check is against the open assignment, so there is no second field to
   * disagree with.
   */
  async setState(
    lockerKeyId: string,
    state: 'AVAILABLE' | 'OUT_OF_SERVICE',
    actor: LockerActor,
  ): Promise<LockerView> {
    await this.prisma.runInTransaction(async (tx) => {
      const key = await this.repository.lockForAssignment(tx, lockerKeyId);
      if (!key) throw errors.notFound('locker key');

      const open = await this.repository.findOpenForKey(tx, lockerKeyId);
      if (open) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'A key that is with a member cannot be withdrawn from service',
          context: { lockerKeyId, state, attendanceId: open.attendanceId },
        });
      }

      await tx.orm.public.LockerKeys
        .where({ id: lockerKeyId })
        .update({ state, updatedAt: touchNow() });

      await this.audit.record(
        {
          action: 'LOCKER_UPDATED',
          entity: 'LOCKER',
          entityId: lockerKeyId,
          subject: key.label,
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          metadata: { state },
        },
        tx,
      );
    });

    return this.getBoardKey(lockerKeyId);
  }

  /* ------------------------------------------------------------------ */
  /* Handing a key out                                                   */
  /* ------------------------------------------------------------------ */

  /** The desk's own assign action, from the locker board. */
  async assign(
    lockerKeyId: string,
    input: AssignLockerDto,
    actor: LockerActor,
  ): Promise<LockerView> {
    await this.prisma.runInTransaction(async (tx) => {
      /**
       * The visit has to be open, and it has to be locked.
       *
       * Locking it is what stops two keys being tied to one visit by two
       * concurrent assigns — each would otherwise see no existing assignment.
       * The frontend had no such rule: a second `assignKey` overwrote the visit's
       * `lockerKeyId` and left the first key marked IN_USE for ever, with nothing
       * pointing at it.
       */
      const visit = await this.repository.lockOpenVisit(tx, input.attendanceId);
      if (!visit) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'That visit is not open',
          context: { attendanceId: input.attendanceId },
        });
      }

      // Visit before key, matching attendance edits and check-outs.
      const key = await this.lockAssignableKey(tx, lockerKeyId);

      const already = await tx.orm.public.LockerAssignments
        .where((assignment) => assignment.attendanceId.eq(input.attendanceId))
        .where((assignment) => assignment.releasedAt.isNull())
        .select('lockerKeyId')
        .first();
      if (already) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'That visit already holds a key — release it first',
          context: { attendanceId: input.attendanceId, lockerKeyId: already.lockerKeyId },
        });
      }

      await this.attachKeyToVisit(tx, {
        lockerKeyId: key.id,
        attendanceId: visit.id,
        memberId: visit.memberId,
        actor,
      });
    });

    return this.getBoardKey(lockerKeyId);
  }

  /**
   * Takes a key and confirms it can be handed out, or says why it cannot.
   *
   * Split from creating the assignment so a caller can prove the key is
   * available **before** it writes anything else. Check-in depends on that
   * ordering: if the key is gone, the request must leave no visit behind, and a
   * single "assign" call could only offer that by creating the visit first.
   *
   * The caller must invoke this inside a transaction; the row stays locked until
   * that transaction ends.
   */
  async lockAssignableKey(
    tx: TxContext,
    lockerKeyId: string,
  ): Promise<{ id: string; label: string }> {
    const key = await this.repository.lockForAssignment(tx, lockerKeyId);
    if (!key) throw errors.notFound('locker key');

    if (key.state === 'OUT_OF_SERVICE') {
      throw new AppError(ErrorCode.LOCKER_OUT_OF_SERVICE, {
        message: 'That locker key is out of service',
        context: { lockerKeyId: key.id },
      });
    }

    const open = await this.repository.findOpenForKey(tx, key.id);
    if (open) {
      throw new AppError(ErrorCode.LOCKER_NOT_AVAILABLE, {
        message: 'That locker key is already with a member',
        context: { lockerKeyId: key.id, attendanceId: open.attendanceId },
      });
    }

    return { id: key.id, label: key.label };
  }

  /**
   * Records that a visit is holding a key, and audits it.
   *
   * The key must already have been taken with `lockAssignableKey` in this same
   * transaction. Nothing here re-checks availability: the row is locked, so a
   * second reader cannot have taken it in between, and the partial unique index
   * is the backstop if this is ever called without the lock.
   */
  async attachKeyToVisit(
    tx: TxContext,
    input: {
      lockerKeyId: string;
      attendanceId: string;
      memberId: string;
      actor: LockerActor;
    },
  ): Promise<{ id: string; label: string }> {
    const key = await tx.orm.public.LockerKeys
      .select('id', 'label')
      .first({ id: input.lockerKeyId });
    if (!key) throw errors.notFound('locker key');

    const assignment = await tx.orm.public.LockerAssignments.create({
      lockerKeyId: key.id,
      memberId: input.memberId,
      attendanceId: input.attendanceId,
      assignedById: input.actor.userId,
    });
    await tx.orm.public.Attendance.where({ id: input.attendanceId }).update({
      lockerKeyLabelSnapshot: key.label,
    });

    await this.audit.record(
      {
        action: 'LOCKER_ASSIGNED',
        entity: 'LOCKER',
        entityId: key.id,
        subject: key.label,
        actorId: input.actor.userId,
        actorRole: input.actor.role,
        ip: input.actor.ip ?? null,
        userAgent: input.actor.userAgent ?? null,
        metadata: { attendanceId: input.attendanceId, memberId: input.memberId },
      },
      tx,
    );

    return { id: assignment.id, label: key.label };
  }

  /* ------------------------------------------------------------------ */
  /* Taking it back                                                      */
  /* ------------------------------------------------------------------ */

  /**
   * The desk hands back a key without closing the visit.
   *
   * Refusing a release on a free key rather than silently doing nothing: the
   * board only offers the action for a key that is out, so reaching here means a
   * stale screen or a race, and saying so is more useful than a no-op.
   */
  async release(lockerKeyId: string, actor: LockerActor): Promise<LockerView> {
    await this.prisma.runInTransaction(async (tx) => {
      const key = await this.repository.lockForAssignment(tx, lockerKeyId);
      if (!key) throw errors.notFound('locker key');

      const released = await this.repository.releaseForKey(tx, {
        lockerKeyId,
        releasedAt: touchNow(),
        releasedById: actor.userId,
      });
      if (!released) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'That key is not with a member',
          context: { lockerKeyId },
        });
      }

      await this.audit.record(
        {
          action: 'LOCKER_RELEASED',
          entity: 'LOCKER',
          entityId: lockerKeyId,
          subject: key.label,
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip ?? null,
          userAgent: actor.userAgent ?? null,
          metadata: { attendanceId: released.attendanceId },
        },
        tx,
      );
    });

    return this.getBoardKey(lockerKeyId);
  }

  /**
   * Releases whatever key a visit is holding, inside the caller's transaction.
   *
   * Called by check-out. Returns the released key so the caller can report it,
   * and records its own audit entry so the two events — visit closed, key
   * released — are both visible even though they are one transaction.
   */
  async releaseForVisit(
    tx: TxContext,
    input: { attendanceId: string; actor: LockerActor },
  ): Promise<{ lockerKeyId: string; label: string } | null> {
    const released = await this.repository.releaseForVisit(tx, {
      attendanceId: input.attendanceId,
      releasedAt: touchNow(),
      releasedById: input.actor.userId,
    });
    if (released.length === 0) return null;

    const keys = await tx.orm.public.LockerKeys
      .where((key) => key.id.in(released.map((row) => row.lockerKeyId)))
      .select('id', 'label')
      .all();
    const labelFor = new Map(keys.map((key) => [key.id, key.label]));

    for (const row of released) {
      await this.audit.record(
        {
          action: 'LOCKER_RELEASED',
          entity: 'LOCKER',
          entityId: row.lockerKeyId,
          subject: labelFor.get(row.lockerKeyId) ?? null,
          actorId: input.actor.userId,
          actorRole: input.actor.role,
          ip: input.actor.ip ?? null,
          userAgent: input.actor.userAgent ?? null,
          metadata: { attendanceId: input.attendanceId, releasedByCheckout: true },
        },
        tx,
      );
    }

    const first = released[0]!;
    return { lockerKeyId: first.lockerKeyId, label: labelFor.get(first.lockerKeyId) ?? '' };
  }

  /* ------------------------------------------------------------------ */

  private toView(key: BoardKey): LockerView {
    const open = key.lockerAssignments[0] ?? null;
    const status: LockerStatus = open ? 'IN_USE' : key.state;

    return {
      id: key.id,
      label: key.label,
      status,
      note: key.note,
      holder: holderView(open?.member ?? null),
      assignedAt: open ? toIso(open.assignedAt) : null,
      attendanceId: open?.attendanceId ?? null,
      updatedAt: toIso(key.updatedAt),
    };
  }
}

function personLabel(person: { firstName: string; familyName: string } | null): string | null {
  if (!person) return null;
  return `${person.firstName} ${person.familyName}`.trim();
}
