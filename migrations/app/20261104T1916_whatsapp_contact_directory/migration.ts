#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/59cc31d362d4e14b975667f05539c3f0ecf496d891f57b40941e861a23ffc3c9/contract';
import endContract from '../../snapshots/59cc31d362d4e14b975667f05539c3f0ecf496d891f57b40941e861a23ffc3c9/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/6142bfc0d9d74433756ce45296037c7202f381063d0959877550673bc35a618c/contract';
import startContract from '../../snapshots/6142bfc0d9d74433756ce45296037c7202f381063d0959877550673bc35a618c/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  checkExpression,
  col,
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
        table: 'whatsapp_contacts',
        columns: [
          col('business_account_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('contact_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('display_name', 'character varying(160)', {
            codecRef: { codecId: 'sql/varchar@1', typeParams: { length: 160 } },
          }),
          col('event_timestamp', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('last_event_key', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('phone_number_id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('removed', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
        ],
        constraints: [
          primaryKey(['business_account_id', 'phone_number_id', 'contact_id'], {
            name: 'whatsapp_contacts_pkey',
          }),
          checkExpression('whatsapp_contacts_timestamp_non_negative', '(event_timestamp >= 0)'),
        ],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
