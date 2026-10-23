#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/086e080b8c774514bfa32dc85dbf48b05350fd61418037d77b711887c3d21ca7/contract';
import endContract from '../../snapshots/086e080b8c774514bfa32dc85dbf48b05350fd61418037d77b711887c3d21ca7/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/c727b0c7586bef387e5a596d7ce8266d5c2a8a87f21fa11b2718c6c51aae0e5f/contract';
import startContract from '../../snapshots/c727b0c7586bef387e5a596d7ce8266d5c2a8a87f21fa11b2718c6c51aae0e5f/contract.json' with { type: 'json' };
import { Migration, MigrationCLI } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createIndex({
        schema: 'public',
        table: 'users',
        index: 'users_member_name_key',
        expression:
          "lower(btrim(regexp_replace(first_name::text, '\\s+'::text, ' '::text, 'g'::text))), lower(btrim(regexp_replace(father_name::text, '\\s+'::text, ' '::text, 'g'::text))), lower(btrim(regexp_replace(family_name::text, '\\s+'::text, ' '::text, 'g'::text)))",
        extras: { where: `(role = 'MEMBER'::"UserRole")`, unique: true },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
