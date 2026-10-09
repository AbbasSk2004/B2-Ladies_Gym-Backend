import { Injectable } from '@nestjs/common';
import type { AuditAction, AuditEntity, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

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
}
