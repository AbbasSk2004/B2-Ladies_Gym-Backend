import { Injectable } from '@nestjs/common';
import type { AuditAction, AuditEntity, Prisma, UserRole } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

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
  metadata?: Prisma.InputJsonValue;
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

  async record(entry: AuditEntry, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.auditLog.create({
      data: {
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId ?? null,
        subject: entry.subject?.slice(0, 255) ?? null,
        actorId: entry.actorId ?? null,
        actorRole: entry.actorRole ?? null,
        actorLabel: entry.actorLabel?.slice(0, 254) ?? null,
        ip: entry.ip ?? null,
        userAgent: entry.userAgent?.slice(0, 512) ?? null,
        metadata: entry.metadata,
      },
    });
  }

  /** Convenience for the common case: an authenticated user did something. */
  async recordByUser(
    actor: { userId: string; role: UserRole },
    entry: Omit<AuditEntry, 'actorId' | 'actorRole'>,
    tx?: Prisma.TransactionClient,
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
    const where = query.action ? { action: query.action } : {};

    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: [{ at: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: query.pageSize,
        select: {
          id: true,
          actorId: true,
          actorLabel: true,
          action: true,
          entity: true,
          entityId: true,
          subject: true,
          at: true,
        },
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    return {
      items: rows.map((row) => ({
        id: row.id,
        adminId: row.actorId,
        actorLabel: row.actorLabel,
        action: row.action,
        entity: row.entity,
        entityId: row.entityId,
        subject: row.subject,
        at: row.at.toISOString(),
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }
}
