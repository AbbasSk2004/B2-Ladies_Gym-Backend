import { Injectable } from '@nestjs/common';
import type { AuditAction, AuditEntity, InputJsonValue, UserRole } from '../prisma/types';
import { asVarchar } from '../prisma/types';
import type { TxContext } from '../prisma/db';
import { PrismaService } from '../prisma/prisma.service';
import { toIso } from '../util/dates';

/** One line of the audit trail, as the admin screen reads it. */
export interface AuditLogView {
  id: string;
  adminId: string | null;
  /** The account's own label when there is no actor row — a failed sign-in. */
  actorLabel: string | null;
  action: AuditAction;
  entity: AuditEntity;
  entityId: string | null;
  subject: string | null;
  at: string;
}

export interface AuditEntry {
  action: AuditAction;
  entity: AuditEntity;
  entityId?: string | null;
  subject?: string | null;
  actorId?: string | null;
  actorRole?: UserRole | null;
  /** Set when there is no actor — a failed sign-in records the attempted id. */
  actorLabel?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  metadata?: InputJsonValue;
}

/**
 * Append-only audit writer.
 *
 * UPDATE and DELETE are rejected by a trigger on the table, so this service
 * deliberately offers no update or delete method. Pass `tx` to write the entry
 * inside the same transaction as the change it records, so a rolled-back
 * mutation cannot leave a phantom audit line.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(entry: AuditEntry, tx?: TxContext): Promise<void> {
    const client = tx ?? this.prisma.client;
    await client.orm.public.AuditLog.create({
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId ?? null,
      subject: entry.subject ? asVarchar<255>(entry.subject.slice(0, 255)) : null,
      actorId: entry.actorId ?? null,
      actorRole: entry.actorRole ?? null,
      actorLabel: entry.actorLabel ? asVarchar<254>(entry.actorLabel.slice(0, 254)) : null,
      ip: entry.ip ? asVarchar<45>(entry.ip.slice(0, 45)) : null,
      userAgent: entry.userAgent ? asVarchar<512>(entry.userAgent.slice(0, 512)) : null,
      ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }),
    });
  }

  /** Convenience for the common case: an authenticated user did something. */
  async recordByUser(
    actor: { userId: string; role: UserRole },
    entry: Omit<AuditEntry, 'actorId' | 'actorRole'>,
    tx?: TxContext,
  ): Promise<void> {
    await this.record({ ...entry, actorId: actor.userId, actorRole: actor.role }, tx);
  }

  /**
   * The audit trail, newest first.
   *
   * Read only through this method so the shape the admin screen receives is
   * decided in one place. `ip`, `userAgent` and `metadata` are deliberately not
   * part of the view: the screen shows what happened and by whom, and the rest
   * is forensic detail that belongs in the log rather than on a dashboard.
   *
   * Its own index covers the order: `(at DESC, id DESC)` was created in the init
   * migration, so this is an index scan rather than a sort of the whole table.
   */
  async list(query: {
    page: number;
    pageSize: number;
    skip: number;
    action?: AuditAction;
  }): Promise<{ items: AuditLogView[]; total: number; page: number; pageSize: number }> {
    const action = query.action;
    const filtered = action === undefined
      ? this.prisma.orm.public.AuditLog
      : this.prisma.orm.public.AuditLog.where((log) => log.action.eq(action));

    const rows = await filtered
      .select('id', 'actorId', 'actorLabel', 'action', 'entity', 'entityId', 'subject', 'at')
      .orderBy([(log) => log.at.desc(), (log) => log.id.desc()])
      .offset(query.skip)
      .limit(query.pageSize)
      .all();

    const counted = await filtered.aggregate((aggregate) => ({ total: aggregate.count() }));

    return {
      items: rows.map((row) => ({
        id: row.id,
        adminId: row.actorId,
        actorLabel: row.actorLabel,
        action: row.action,
        entity: row.entity,
        entityId: row.entityId,
        subject: row.subject,
        at: toIso(row.at),
      })),
      total: counted.total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }
}
