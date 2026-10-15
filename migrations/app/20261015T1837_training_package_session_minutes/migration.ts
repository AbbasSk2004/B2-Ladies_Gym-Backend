#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/8e723b7bd88a82b5f2bdc86a4d53cc86615342120a30c162818e2f860ac4254f/contract';
import endContract from '../../snapshots/8e723b7bd88a82b5f2bdc86a4d53cc86615342120a30c162818e2f860ac4254f/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/d95088171fc21cc8196dae70d2057c12e67bd24554d0de5b1bb5e9a12eebfbdc/contract';
import startContract from '../../snapshots/d95088171fc21cc8196dae70d2057c12e67bd24554d0de5b1bb5e9a12eebfbdc/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'training_packages',
        column: col('session_minutes', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
      }),
      this.addCheckConstraint({
        schema: 'public',
        table: 'training_packages',
        constraint: 'training_packages_session_minutes_positive',
        expression: '((session_minutes IS NULL) OR (session_minutes > 0))',
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
