#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/086e080b8c774514bfa32dc85dbf48b05350fd61418037d77b711887c3d21ca7/contract';
import startContract from '../../snapshots/086e080b8c774514bfa32dc85dbf48b05350fd61418037d77b711887c3d21ca7/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/6142bfc0d9d74433756ce45296037c7202f381063d0959877550673bc35a618c/contract';
import endContract from '../../snapshots/6142bfc0d9d74433756ce45296037c7202f381063d0959877550673bc35a618c/contract.json' with { type: 'json' };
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
        table: 'pending_signups',
        columns: [
          col('claimed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('consumed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('expires_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('phone_normalized', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('poll_hash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('prepared', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('reference_hash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('user_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'pending_signups_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'whatsapp_connections',
        columns: [
          col('automations_enabled', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('business_account_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('coexistence', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('connected_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('display_phone', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('expires_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('phone_number_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('sync', 'jsonb', {
            notNull: true,
            default: lit({}),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('token_encrypted', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [
          primaryKey(['id'], { name: 'whatsapp_connections_pkey' }),
          checkExpression('whatsapp_connections_singleton', "(id = 'primary'::text)"),
        ],
      }),
      this.createTable({
        schema: 'public',
        table: 'whatsapp_inbox',
        columns: [
          col('attempts', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('business_account_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('claim_token', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('event_key', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('event_type', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('kind', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('last_error', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('locked_until', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('next_attempt_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('occurred_at', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('payload', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('phone_number_id', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('processed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('received_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('status', 'text', {
            notNull: true,
            default: lit('PENDING'),
            codecRef: { codecId: 'pg/text@1' },
          }),
        ],
        constraints: [primaryKey(['id'], { name: 'whatsapp_inbox_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'whatsapp_outbox',
        columns: [
          col('attempts', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('claim_token', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('created_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('dedupe_key', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('delivered_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('delivery_status', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('expected_expiry', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('kind', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('last_error', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('locked_until', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('member_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('message_id', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('next_attempt_at', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('parameters', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('read_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('recipient', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('sent_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('status', 'text', {
            notNull: true,
            default: lit('PENDING'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('subscription_id', 'uuid', { codecRef: { codecId: 'pg/uuid@1' } }),
          col('template_name', 'text', { codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'whatsapp_outbox_pkey' })],
      }),
      this.createTable({
        schema: 'public',
        table: 'whatsapp_signup_attempts',
        columns: [
          col('admin_id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
          col('claimed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('code_hash', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('completed_at', 'timestamptz(6)', {
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('expires_at', 'timestamptz(6)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1', typeParams: { precision: 6 } },
          }),
          col('id', 'uuid', { notNull: true, codecRef: { codecId: 'pg/uuid@1' } }),
        ],
        constraints: [primaryKey(['id'], { name: 'whatsapp_signup_attempts_pkey' })],
      }),
      this.addColumn({
        schema: 'public',
        table: 'members',
        column: col('whatsapp_consent', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
      }),
      this.addUnique({
        schema: 'public',
        table: 'pending_signups',
        constraint: 'pending_signups_poll_hash_key',
        columns: ['poll_hash'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'pending_signups',
        constraint: 'pending_signups_reference_hash_key',
        columns: ['reference_hash'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'whatsapp_inbox',
        constraint: 'whatsapp_inbox_event_key_key',
        columns: ['event_key'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'whatsapp_outbox',
        constraint: 'whatsapp_outbox_dedupe_key_key',
        columns: ['dedupe_key'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'pending_signups',
        index: 'pending_signups_expiry_idx',
        columns: ['expires_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'whatsapp_inbox',
        index: 'whatsapp_inbox_account_idx',
        columns: ['business_account_id', 'phone_number_id', 'received_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'whatsapp_inbox',
        index: 'whatsapp_inbox_pending_idx',
        columns: ['status', 'next_attempt_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'whatsapp_outbox',
        index: 'whatsapp_outbox_message_idx',
        columns: ['message_id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'whatsapp_outbox',
        index: 'whatsapp_outbox_pending_idx',
        columns: ['status', 'next_attempt_at'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'whatsapp_signup_attempts',
        index: 'whatsapp_signup_attempts_expiry_idx',
        columns: ['expires_at'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'pending_signups',
        foreignKey: {
          name: 'pending_signups_user_id_fkey',
          columns: ['user_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'whatsapp_outbox',
        foreignKey: {
          name: 'whatsapp_outbox_member_id_fkey',
          columns: ['member_id'],
          references: { schema: 'public', table: 'members', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'whatsapp_outbox',
        foreignKey: {
          name: 'whatsapp_outbox_subscription_id_fkey',
          columns: ['subscription_id'],
          references: { schema: 'public', table: 'subscriptions', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'whatsapp_signup_attempts',
        foreignKey: {
          name: 'whatsapp_signup_attempts_admin_id_fkey',
          columns: ['admin_id'],
          references: { schema: 'public', table: 'users', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
