#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/59cc31d362d4e14b975667f05539c3f0ecf496d891f57b40941e861a23ffc3c9/contract';
import startContract from '../../snapshots/59cc31d362d4e14b975667f05539c3f0ecf496d891f57b40941e861a23ffc3c9/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/d322833f998b918f22db86b651855b3f414ed76e97ab60a31485e89e04b1edc2/contract';
import endContract from '../../snapshots/d322833f998b918f22db86b651855b3f414ed76e97ab60a31485e89e04b1edc2/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
  fn,
  lit,
  primaryKey,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'automation_tasks',
        columns: [
          col('attempts', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('cancelled_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('claim_token', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('completed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('idempotency_key', 'character varying(192)', {
            notNull: true,
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 192 } },
          }),
          col('last_error', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('local_date', 'date', { notNull: true, codecRef: { codecId: 'pg/date-string@1' } }),
          col('locked_until', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('member_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('next_attempt_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('outbox_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('payload', 'jsonb', {
            notNull: true,
            default: lit({}),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('scheduled_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('status', 'text', {
            notNull: true,
            default: lit('PENDING'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('subscription_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('task_type', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('time_zone', 'text', {
            notNull: true,
            default: lit('Asia/Beirut'),
            codecRef: { codecId: 'pg/text@1' },
          }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'automation_tasks_pkey' }),
          checkExpression(
            'automation_allowed_states_fbe20d92',
            "(status IN ('PENDING','PROCESSING','QUEUED','COMPLETED','CANCELLED','SUPPRESSED','FAILED'))",
          ),
          checkExpression(
            'automation_allowed_task_types_5dde66b3',
            "(task_type IN ('BIRTHDAY','MEMBERSHIP_REMINDER','MEMBERSHIP_EXPIRY'))",
          ),
          checkExpression('automation_business_timezone_e4f97933', "(time_zone = 'Asia/Beirut')"),
          checkExpression('automation_nonnegative_attempts_226ad9bf', '(attempts >= 0)'),
        ],
      }),
      this.addColumn({
        schema: 'public',
        table: 'subscriptions',
        column: col('paid_period_starts_at', 'timestamptz(6)', {
          codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
        }),
      }),
      this.addUnique({
        schema: 'public',
        table: 'automation_tasks',
        constraint: 'automation_tasks_idempotency_key_key',
        columns: ['idempotency_key'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'automation_tasks',
        constraint: 'automation_tasks_outbox_id_key',
        columns: ['outbox_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'automation_tasks',
        index: 'automation_tasks_due_idx_123a1b72',
        columns: ['next_attempt_at', 'scheduled_at', 'id'],
        extras: { where: "(status = 'PENDING'::text)" },
      }),
      this.createIndex({
        schema: 'public',
        table: 'automation_tasks',
        index: 'automation_tasks_lease_idx_87984414',
        columns: ['locked_until', 'id'],
        extras: { where: "(status = 'PROCESSING'::text)" },
      }),
      this.createIndex({
        schema: 'public',
        table: 'automation_tasks',
        index: 'automation_tasks_member_type_idx',
        columns: ['member_id', 'task_type'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'automation_tasks',
        index: 'automation_tasks_subscription_idx',
        columns: ['subscription_id'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'automation_tasks',
        foreignKey: {
          name: 'automation_tasks_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'automation_tasks',
        foreignKey: {
          name: 'automation_tasks_subscription_id_fkey',
          columns: ['subscription_id'],
          references: { schema: 'public', table: 'subscriptions', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'automation_tasks',
        foreignKey: {
          name: 'automation_tasks_outbox_id_fkey',
          columns: ['outbox_id'],
          references: { schema: 'public', table: 'whatsapp_outbox', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
