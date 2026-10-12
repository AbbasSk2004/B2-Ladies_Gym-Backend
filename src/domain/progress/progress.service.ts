import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { AuditService } from '../../core/audit/audit.service';
import { errors } from '../../core/errors/app-error';
import type { Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';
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

const ENTRY_SELECT = {
  id: true,
  memberId: true,
  date: true,
  weightKg: true,
  note: true,
  createdAt: true,
} as const satisfies Prisma.WeightEntrySelect;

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
    const where: Prisma.WeightEntryWhereInput = { memberId };

    // Newest day first, with `id` as the tiebreaker so a page boundary cannot
    // repeat or skip a row when order is otherwise equal.
    const [rows, total] = await Promise.all([
      this.prisma.weightEntry.findMany({
        where,
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: query.pageSize,
        select: ENTRY_SELECT,
      }),
      this.prisma.weightEntry.count({ where }),
    ]);

    return {
      items: rows.map(toView),
      page: query.page,
      pageSize: query.pageSize,
      total,
      hasMore: query.skip + rows.length < total,
    };
  }

  /**
   * Logs today's reading, or corrects it.
   *
   * Returns the entry either way, so a client that retries a request it never
   * saw the answer to gets the same row rather than a duplicate.
   */
  async log(memberId: string, input: LogWeightEntryDto, actor: ProgressActor): Promise<WeightEntryView> {
    const date = new Date(input.date);

    const entry = await this.prisma.weightEntry.upsert({
      where: { memberId_date: { memberId, date } },
      create: {
        memberId,
        date,
        weightKg: input.weightKg.toFixed(2),
        note: input.note ?? null,
      },
      update: {
        weightKg: input.weightKg.toFixed(2),
        note: input.note ?? null,
      },
      select: ENTRY_SELECT,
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
      metadata: { memberId, date: input.date, weightKg: entry.weightKg.toFixed(2) },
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
    const entry = await this.prisma.weightEntry.findFirst({
      where: { id: entryId, memberId },
      select: { id: true, date: true, weightKg: true },
    });
    if (!entry) throw errors.notFound('weight entry');

    await this.prisma.weightEntry.delete({ where: { id: entry.id } });

    await this.audit.record({
      action: 'WEIGHT_ENTRY_REMOVED',
      entity: 'WEIGHT_ENTRY',
      entityId: entry.id,
      subject: entry.date.toISOString().slice(0, 10),
      actorId: actor.userId,
      actorRole: 'MEMBER',
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      metadata: { memberId, weightKg: entry.weightKg.toFixed(2) },
    });
  }
}

function toView(entry: {
  id: string;
  memberId: string;
  date: Date;
  weightKg: Prisma.Decimal;
  note: string | null;
  createdAt: Date;
}): WeightEntryView {
  return {
    id: entry.id,
    memberId: entry.memberId,
    // `DATE` has no time, so slicing the ISO string is the day and not a
    // truncated instant.
    date: entry.date.toISOString().slice(0, 10),
    weightKg: entry.weightKg.toFixed(2),
    note: entry.note,
    createdAt: entry.createdAt.toISOString(),
  };
}
