#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/8e723b7bd88a82b5f2bdc86a4d53cc86615342120a30c162818e2f860ac4254f/contract';
import startContract from '../../snapshots/8e723b7bd88a82b5f2bdc86a4d53cc86615342120a30c162818e2f860ac4254f/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/c727b0c7586bef387e5a596d7ce8266d5c2a8a87f21fa11b2718c6c51aae0e5f/contract';
import endContract from '../../snapshots/c727b0c7586bef387e5a596d7ce8266d5c2a8a87f21fa11b2718c6c51aae0e5f/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addNativeEnumValue({
        schema: 'public',
        typeName: 'AuditAction',
        value: 'ATTENDANCE_UPDATED',
      }),
      this.addNativeEnumValue({
        schema: 'public',
        typeName: 'AuditAction',
        value: 'ATTENDANCE_DELETED',
      }),
      this.dropIndex({
        schema: 'public',
        table: 'subscriptions',
        index: 'subscriptions_one_active_per_member',
      }),
      this.addColumn({
        schema: 'public',
        table: 'attendance',
        column: col('locker_key_label_snapshot', 'character varying(32)', {
          codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 32 } },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'attendance',
        column: col('plan_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'attendance',
        column: col('plan_name_snapshot', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'attendance',
        column: col('subscription_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'attendance',
        index: 'attendance_completed_checked_in_at_id_idx',
        columns: ['checked_in_at', 'id'],
        extras: { where: '(checked_out_at IS NOT NULL)' },
      }),
      this.createIndex({
        schema: 'public',
        table: 'attendance',
        index: 'attendance_plan_id_checked_in_at_id_idx',
        columns: ['plan_id', 'checked_in_at', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'attendance',
        index: 'attendance_subscription_id_checked_in_at_idx',
        columns: ['subscription_id', 'checked_in_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'subscriptions',
        index: 'subscriptions_one_active_per_member_plan',
        columns: ['member_id', 'plan_id'],
        extras: { where: `(status = 'ACTIVE'::"MembershipStatus")`, unique: true },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'attendance',
        foreignKey: {
          name: 'attendance_plan_id_fkey',
          columns: ['plan_id'],
          references: { schema: 'public', table: 'membership_plans', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'attendance',
        foreignKey: {
          name: 'attendance_subscription_id_fkey',
          columns: ['subscription_id'],
          references: { schema: 'public', table: 'subscriptions', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
