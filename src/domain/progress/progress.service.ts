import { Injectable } from '@nestjs/common';
import { AuditService } from '../../core/audit/audit.service';
import { errors } from '../../core/errors/app-error';
import type { Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';
import { asNumeric, asVarchar } from '../../core/prisma/types';
import { toIso } from '../../core/util/dates';
import type { LogWeightEntryDto } from './dto/progress.dto';

export interface WeightEntryView {
  id: string;
  memberId: string;
  /** "YYYY-MM-DD". The day the reading belongs to, never an instant. */
  date: string;
  /** A decimal string, for the same reason every other measurement is. */
  weightKg: string;
  note: string | null;
  createdAt: string;
}

export interface ProgressActor {
  userId: string;
  ip?: string;
  userAgent?: string;
}

const ENTRY_SELECT = ['id', 'memberId', 'date', 'weightKg', 'note', 'createdAt'] as const;

/**
 * The member's weigh-in history.
 *
 * ### One reading per day, and the database decides which
 *
 * `UNIQUE(member_id, date)` is what makes the write safe. Logging a second
 * reading on the same day is a correction, and `upsert` compiles to one
 * `INSERT ... ON CONFLICT DO UPDATE`, so two devices logging the same morning
 * converge on one row instead of racing to create the second.
 *
 * ### Dates are calendar days
 *
 * A weigh-in belongs to a day, so the column is `DATE` and the value crosses the
 * boundary as "YYYY-MM-DD". A timestamp would let a reading at 06:00 and one at
 * 22:00 become two entries for what the member thinks of as one weigh-in.
 *
 * ### Scoped to the member, always
 *
 * The list is the session member's, and a delete resolves the row *through* her
 * own entries — an id belonging to somebody else is a 404, not a deletion.
 */
@Injectable()
export class ProgressService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async listForMember(
    memberId: string,
    query: { page: number; pageSize: number; skip: number },
  ): Promise<Page<WeightEntryView>> {
    const filtered = this.prisma.orm.public.WeightEntries.where({ memberId });

    // Newest day first, with `id` as the tiebreaker so a page boundary cannot
    // repeat or skip a row when order is otherwise equal.
    const [rows, total] = await Promise.all([
      filtered
        .select(...ENTRY_SELECT)
        .orderBy([(entry) => entry.date.desc(), (entry) => entry.id.desc()])
        .offset(query.skip)
        .limit(query.pageSize)
        .all(),
      filtered.aggregate((aggregate) => ({ n: aggregate.count() })),
    ]);

    return {
      items: rows.map(toView),
      page: query.page,
      pageSize: query.pageSize,
      total: total.n,
      hasMore: query.skip + rows.length < total.n,
    };
  }

  /**
   * Logs today's reading, or corrects it.
   *
   * Returns the entry either way, so a client that retries a request it never
   * saw the answer to gets the same row rather than a duplicate.
   */
  async log(memberId: string, input: LogWeightEntryDto, actor: ProgressActor): Promise<WeightEntryView> {
    const weightKg = asNumeric<5, 2>(input.weightKg.toFixed(2));
    const note = input.note == null ? null : asVarchar<500>(input.note);

    const entry = await this.prisma.orm.public.WeightEntries
      .select(...ENTRY_SELECT)
      .upsert({
        create: { memberId, date: input.date, weightKg, note },
        update: { weightKg, note },
        // `UNIQUE(member_id, date)` came through the infer pass as a unique
        // index rather than a unique constraint, so `conflictOn` is typed with
        // only the primary key. The runtime resolves the target from the field
        // names given here, which is what makes this one atomic upsert.
        conflictOn: { memberId, date: input.date } as unknown as { id: string },
      });

    await this.audit.record({
      action: 'WEIGHT_ENTRY_LOGGED',
      entity: 'WEIGHT_ENTRY',
      entityId: entry.id,
      subject: input.date,
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId, date: input.date, weightKg: entry.weightKg },
    });

    return toView(entry);
  }

  /**
   * Removes one reading.
   *
   * A missing entry and one belonging to another member are both NOT_FOUND, so
   * this cannot be used to discover which ids exist.
   */
  async remove(memberId: string, entryId: string, actor: ProgressActor): Promise<void> {
    const entry = await this.prisma.orm.public.WeightEntries
      .where({ id: entryId, memberId })
      .select('id', 'date', 'weightKg')
      .first();
    if (!entry) throw errors.notFound('weight entry');

    await this.prisma.orm.public.WeightEntries.where({ id: entry.id }).delete();

    await this.audit.record({
      action: 'WEIGHT_ENTRY_REMOVED',
      entity: 'WEIGHT_ENTRY',
      entityId: entry.id,
      subject: entry.date,
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId, weightKg: entry.weightKg },
    });
  }
}

function toView(entry: {
  id: string;
  memberId: string;
  date: string;
  weightKg: string;
  note: string | null;
  createdAt: string;
}): WeightEntryView {
  return {
    id: entry.id,
    memberId: entry.memberId,
    // `DATE` crosses the boundary as "YYYY-MM-DD"; there is no instant to slice.
    date: entry.date,
    weightKg: entry.weightKg,
    note: entry.note,
    createdAt: toIso(entry.createdAt),
  };
}
