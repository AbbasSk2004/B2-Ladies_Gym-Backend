import { Injectable } from '@nestjs/common';
import type { NotificationType, Prisma } from '../../generated/prisma/client';
import { errors } from '../../core/errors/app-error';
import type { Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';

export interface NotificationView {
  id: string;
  type: NotificationType;
  /** The structured facts the copy template interpolates. Never a rendered string. */
  data: unknown;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationFeed {
  page: Page<NotificationView>;
  /**
   * How many are still unread, across the whole feed and not just this page.
   *
   * The badge counts every unread notice, so deriving it from the page would
   * show "3" on page one and "0" on page two for the same member.
   */
  unreadCount: number;
}

const NOTIFICATION_SELECT = {
  id: true,
  type: true,
  data: true,
  createdAt: true,
  readAt: true,
} as const satisfies Prisma.NotificationSelect;

/**
 * Member notifications.
 *
 * Structured data only — the wording lives in the frontend's copy dictionary and
 * is resolved at render time, so the backend never ships UI strings and both
 * languages stay in sync.
 *
 * `dedupeKey` plus UNIQUE(memberId, type, dedupeKey) is what makes the
 * scheduled jobs safely re-runnable: running the expiry sweep twice cannot
 * produce two "your membership expired" notices. The frontend did this with a
 * read-then-write check, which races itself.
 *
 * ### Reading and marking are the member's, and only hers
 *
 * Every query here is scoped by `memberId`, which the controller resolves from
 * the session. A mark-read on somebody else's notice affects zero rows and is
 * reported as NOT_FOUND rather than as a silent success — the same rule the rest
 * of `/me` follows.
 */
@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Adds a notice, once.
   *
   * Returns whether it was written. Callers use the answer as "did anything
   * change"; the uniqueness is decided by the unique index rather than by a
   * read, so the two cannot disagree.
   */
  async push(
    tx: Prisma.TransactionClient,
    input: {
      memberId: string;
      type: NotificationType;
      dedupeKey: string;
      data?: Prisma.InputJsonValue;
    },
  ): Promise<boolean> {
    const { count } = await tx.notification.createMany({
      data: [
        {
          memberId: input.memberId,
          type: input.type,
          dedupeKey: input.dedupeKey,
          data: input.data ?? {},
        },
      ],
      // Compiles to ON CONFLICT DO NOTHING, so the unique index decides in one
      // statement. A read-then-create has a gap in which two writers both
      // decide they are first, which is the whole reason reminders double-sent.
      skipDuplicates: true,
    });

    return count > 0;
  }

  /** One page of the member's feed, newest first, with her unread total. */
  async listForMember(
    memberId: string,
    query: { page: number; pageSize: number; skip: number; unreadOnly?: boolean },
  ): Promise<NotificationFeed> {
    const where: Prisma.NotificationWhereInput = {
      memberId,
      ...(query.unreadOnly ? { readAt: null } : {}),
    };

    const [rows, total, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        // `id` breaks a tie, so a page boundary cannot repeat or skip a row when
        // two notices share a timestamp.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: query.pageSize,
        select: NOTIFICATION_SELECT,
      }),
      this.prisma.notification.count({ where }),
      // Deliberately not the same `where`: the badge means "unread", even when
      // the list is filtered to unread or paginated past the first page.
      this.prisma.notification.count({ where: { memberId, readAt: null } }),
    ]);

    return {
      page: {
        items: rows.map(toView),
        page: query.page,
        pageSize: query.pageSize,
        total,
        hasMore: query.skip + rows.length < total,
      },
      unreadCount,
    };
  }

  /**
   * Marks one notice read.
   *
   * Guarded on `readAt IS NULL` so the first read is what stamps the time. The
   * second press changes zero rows and keeps the original timestamp rather than
   * moving it, which matters the moment "when did she see it" is asked.
   *
   * Zero rows is therefore two different things, and they are separated here: an
   * already-read notice of hers is a success, and anything else — including a
   * notice belonging to another member — is NOT_FOUND. The id in the path must
   * not become a way to learn which ids exist.
   */
  async markRead(memberId: string, notificationId: string): Promise<void> {
    const { count } = await this.prisma.notification.updateMany({
      where: { id: notificationId, memberId, readAt: null },
      data: { readAt: new Date() },
    });
    if (count > 0) return;

    const existing = await this.prisma.notification.findFirst({
      where: { id: notificationId, memberId },
      select: { id: true },
    });
    if (!existing) throw errors.notFound('notification');
  }

  /** Marks everything unread read. Idempotent: a second call matches nothing. */
  async markAllRead(memberId: string): Promise<number> {
    const { count } = await this.prisma.notification.updateMany({
      where: { memberId, readAt: null },
      data: { readAt: new Date() },
    });
    return count;
  }
}

function toView(notification: {
  id: string;
  type: NotificationType;
  data: Prisma.JsonValue;
  createdAt: Date;
  readAt: Date | null;
}): NotificationView {
  return {
    id: notification.id,
    type: notification.type,
    data: notification.data,
    createdAt: notification.createdAt.toISOString(),
    readAt: notification.readAt?.toISOString() ?? null,
  };
}
