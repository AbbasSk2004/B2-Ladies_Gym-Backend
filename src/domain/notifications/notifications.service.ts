import { Injectable } from '@nestjs/common';
import { and } from '@prisma/orm-postgres/orm-client';
import type { InputJsonValue, JsonValue, Notification, NotificationType } from '../../core/prisma/types';
import { asTimestamp, asVarchar } from '../../core/prisma/types';
import type { TxContext } from '../../core/prisma/db';
import { errors } from '../../core/errors/app-error';
import type { Page } from '../../core/http/pagination';
import { PrismaService } from '../../core/prisma/prisma.service';
import { toIso } from '../../core/util/dates';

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
    tx: TxContext,
    input: {
      memberId: string;
      type: NotificationType;
      dedupeKey: string;
      data?: InputJsonValue;
    },
  ): Promise<boolean> {
    const count = await tx.orm.public.Notifications.createAndCount(
      [
        {
          memberId: input.memberId,
          _type: input.type,
          dedupeKey: asVarchar<128>(input.dedupeKey),
          data: input.data ?? {},
        },
      ],
      // Compiles to ON CONFLICT DO NOTHING, so the unique index decides in one
      // statement. A read-then-create has a gap in which two writers both
      // decide they are first, which is the whole reason reminders double-sent.
      { onConflict: 'skip' },
    );

    return count > 0;
  }

  /** One page of the member's feed, newest first, with her unread total. */
  async listForMember(
    memberId: string,
    query: { page: number; pageSize: number; skip: number; unreadOnly?: boolean },
  ): Promise<NotificationFeed> {
    const filtered = this.prisma.orm.public.Notifications.where((notification) =>
      query.unreadOnly
        ? and(notification.memberId.eq(memberId), notification.readAt.isNull())
        : notification.memberId.eq(memberId),
    );

    const [rows, total, unreadCount] = await Promise.all([
      filtered
        .select('id', '_type', 'data', 'createdAt', 'readAt')
        // `id` breaks a tie, so a page boundary cannot repeat or skip a row when
        // two notices share a timestamp.
        .orderBy([(notification) => notification.createdAt.desc(), (notification) => notification.id.desc()])
        .offset(query.skip)
        .limit(query.pageSize)
        .all(),
      filtered.aggregate((aggregate) => ({ n: aggregate.count() })),
      // Deliberately not the same filter: the badge means "unread", even when
      // the list is filtered to unread or paginated past the first page.
      this.prisma.orm.public.Notifications
        .where((notification) => and(notification.memberId.eq(memberId), notification.readAt.isNull()))
        .aggregate((aggregate) => ({ n: aggregate.count() })),
    ]);

    return {
      page: {
        items: rows.map(toView),
        page: query.page,
        pageSize: query.pageSize,
        total: total.n,
        hasMore: query.skip + rows.length < total.n,
      },
      unreadCount: unreadCount.n,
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
    const affected = await this.prisma.orm.public.Notifications
      .where({ id: notificationId, memberId })
      .where((notification) => notification.readAt.isNull())
      .updateAndCount({ readAt: asTimestamp<Notification['createdAt']>(new Date()) });
    if (affected > 0) return;

    const existing = await this.prisma.orm.public.Notifications
      .where({ id: notificationId, memberId })
      .select('id')
      .first();
    if (!existing) throw errors.notFound('notification');
  }

  /** Marks everything unread read. Idempotent: a second call matches nothing. */
  async markAllRead(memberId: string): Promise<number> {
    return this.prisma.orm.public.Notifications
      .where({ memberId })
      .where((notification) => notification.readAt.isNull())
      .updateAndCount({ readAt: asTimestamp<Notification['createdAt']>(new Date()) });
  }
}

function toView(notification: {
  id: string;
  _type: NotificationType;
  data: JsonValue;
  createdAt: string;
  readAt: string | null;
}): NotificationView {
  return {
    id: notification.id,
    type: notification._type,
    data: notification.data,
    createdAt: toIso(notification.createdAt),
    readAt: toIso(notification.readAt),
  };
}
