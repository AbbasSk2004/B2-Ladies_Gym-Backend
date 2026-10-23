/** Local, transactional cleanup. Production is supported for read-only audits only. */
import { Client } from 'pg';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeName, normalizePhone } from '../src/core/util/normalize';

const production = process.argv.includes('--production');
const apply = process.argv.includes('--apply');
if (production && apply)
  throw new Error('Production is read-only in this maintenance tool.');
const env = Object.fromEntries(
  readFileSync(production ? '.env.production.local' : '.env', 'utf8')
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => {
      const at = l.indexOf('=');
      return [
        l.slice(0, at),
        l
          .slice(at + 1)
          .trim()
          .replace(/^(["'])(.*)\1$/, '$2'),
      ];
    }),
);
const connectionString = env['DATABASE_URL'];
if (!connectionString) throw new Error('DATABASE_URL is required.');
if (apply) {
  const url = new URL(connectionString);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/ladies_gym'
  ) {
    throw new Error(
      'Cleanup is restricted to the local ladies_gym development database.',
    );
  }
}
const client = new Client({ connectionString, connectionTimeoutMillis: 10000 });
const quote = (name: string) => '"' + name.replace(/"/g, '""') + '"';
interface IdentityRow {
  id: string;
  member_id: string;
  first_name: string;
  father_name: string;
  family_name: string;
  display_name: string | null;
  phone: string;
  phone_normalized: string;
  created_at: Date;
  has_login: boolean;
  history: number;
}
function parts(row: IdentityRow) {
  let names = [row.first_name, row.father_name, row.family_name].map(
    normalizeName,
  );
  if (names.some((n) => !n) && row.display_name) {
    const words = normalizeName(row.display_name).split(' ');
    if (words.length >= 3)
      names = [words[0]!, words.slice(1, -1).join(' '), words.at(-1)!];
  }
  return names;
}
async function rows(): Promise<IdentityRow[]> {
  return (
    await client.query(`SELECT u.*, m.id AS member_id,
    EXISTS(SELECT 1 FROM credentials c WHERE c.user_id=u.id) AS has_login,
    ((SELECT count(*) FROM subscriptions s WHERE s.member_id=m.id) +
     (SELECT count(*) FROM payments p WHERE p.member_id=m.id) +
     (SELECT count(*) FROM attendance a WHERE a.member_id=m.id))::int AS history
    FROM users u JOIN members m ON m.user_id=u.id WHERE u.role='MEMBER' ORDER BY u.created_at`)
  ).rows;
}
function groups(all: IdentityRow[]) {
  const result: IdentityRow[][] = [];
  for (const row of all) {
    const name = JSON.stringify(parts(row).map((n) => n.toLowerCase()));
    const phone = normalizePhone(row.phone);
    const matching = result.filter((g) =>
      g.some(
        (r) =>
          JSON.stringify(parts(r).map((n) => n.toLowerCase())) === name ||
          (phone && normalizePhone(r.phone) === phone),
      ),
    );
    if (!matching.length) result.push([row]);
    else {
      matching[0]!.push(row, ...matching.slice(1).flat());
      for (const g of matching.slice(1)) result.splice(result.indexOf(g), 1);
    }
  }
  return result.filter((g) => g.length > 1);
}
async function main() {
  await client.connect();
  await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  if (apply)
    await client.query('LOCK TABLE users, members IN ACCESS EXCLUSIVE MODE');
  const all = await rows();
  const duplicates = groups(all);
  console.log(
    JSON.stringify(
      {
        environment: production ? 'production' : 'development',
        members: all.length,
        duplicateGroups: duplicates.map((g) =>
          g.map((r) => ({
            memberId: r.member_id,
            name: parts(r).join(' '),
            history: r.history,
          })),
        ),
        missingNameParts: all
          .filter((r) => parts(r).some((n) => !n))
          .map((r) => r.member_id),
        invalidPhones: all
          .filter((r) => !normalizePhone(r.phone))
          .map((r) => r.member_id),
      },
      null,
      2,
    ),
  );
  if (!apply) {
    await client.query('ROLLBACK');
    return;
  }
  if (all.some((r) => !normalizePhone(r.phone)))
    throw new Error('Invalid legacy phone; fix it before cleanup.');

  const refs: { table_name: string; column_name: string; target: string }[] = (
    await client.query(`
    SELECT c.conrelid::regclass::text AS table_name, a.attname AS column_name, c.confrelid::regclass::text AS target
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
    WHERE c.contype='f' AND c.confrelid IN ('members'::regclass, 'users'::regclass)`)
  ).rows;
  const tables = [
    ...new Set([
      'users',
      'members',
      'audit_log',
      ...refs.map((r) => r.table_name),
    ]),
  ];
  const backup: Record<string, unknown> = {};
  for (const table of tables)
    backup[table] = (await client.query(`SELECT * FROM ${quote(table)}`)).rows;
  const backupDir = resolve('.member-backups');
  mkdirSync(backupDir, { recursive: true });
  const backupPath = resolve(
    backupDir,
    `before-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  writeFileSync(backupPath, JSON.stringify(backup, null, 2), { mode: 0o600 });

  if (duplicates.length)
    await client.query(
      'ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update',
    );
  for (const group of duplicates) {
    group.sort(
      (a, b) =>
        Number(b.has_login) - Number(a.has_login) ||
        b.history - a.history ||
        +a.created_at - +b.created_at,
    );
    const kept = group[0]!;
    for (const redundant of group.slice(1)) {
      // Every history FK is moved; unique conflicts abort the whole transaction.
      for (const ref of refs.filter((r) => r.target === 'members')) {
        await client.query(
          `UPDATE ${quote(ref.table_name)} SET ${quote(ref.column_name)}=$1 WHERE ${quote(ref.column_name)}=$2`,
          [kept.member_id, redundant.member_id],
        );
      }
      for (const ref of refs.filter(
        (r) =>
          r.target === 'users' &&
          ![
            'members',
            'credentials',
            'sessions',
            'password_reset_codes',
            'audit_log',
          ].includes(r.table_name),
      )) {
        await client.query(
          `UPDATE ${quote(ref.table_name)} SET ${quote(ref.column_name)}=$1 WHERE ${quote(ref.column_name)}=$2`,
          [kept.id, redundant.id],
        );
      }
      await client.query(
        `UPDATE audit_log SET actor_id=$1, metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('mergedOriginalActorId', actor_id)
        WHERE actor_id=$2`,
        [kept.id, redundant.id],
      );
      await client.query(
        `UPDATE audit_log SET entity_id=$1, metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('mergedOriginalEntityId', entity_id)
        WHERE entity='MEMBER' AND entity_id IN ($2, $3)`,
        [kept.member_id, redundant.member_id, redundant.id],
      );
      await client.query(
        `UPDATE members k SET note=concat_ws(E'\n', k.note, d.note, $3::text),
        emergency_contact=COALESCE(k.emergency_contact,d.emergency_contact), goal_weight_kg=COALESCE(k.goal_weight_kg,d.goal_weight_kg),
        birth_date=CASE WHEN k.birth_date IS NULL AND k.birth_year IS NULL THEN d.birth_date ELSE k.birth_date END,
        birth_year=CASE WHEN k.birth_date IS NULL AND k.birth_year IS NULL THEN d.birth_year ELSE k.birth_year END,
        updated_at=now() FROM members d WHERE k.id=$1 AND d.id=$2`,
        [
          kept.member_id,
          redundant.member_id,
          `Merged duplicate member ${redundant.member_id}; former phone: ${redundant.phone}`,
        ],
      );
      await client.query('DELETE FROM members WHERE id=$1', [
        redundant.member_id,
      ]);
      // Preserve an optional email when only the redundant record knows it.
      if (
        !(await client.query('SELECT email FROM users WHERE id=$1', [kept.id]))
          .rows[0].email
      ) {
        const email = (
          await client.query(
            'SELECT email, email_normalized FROM users WHERE id=$1',
            [redundant.id],
          )
        ).rows[0];
        await client.query(
          'UPDATE users SET email=NULL, email_normalized=NULL WHERE id=$1',
          [redundant.id],
        );
        await client.query(
          'UPDATE users SET email=$2, email_normalized=$3 WHERE id=$1',
          [kept.id, email.email, email.email_normalized],
        );
      }
      await client.query('DELETE FROM users WHERE id=$1', [redundant.id]);
      console.log(
        JSON.stringify({ merged: redundant.member_id, into: kept.member_id }),
      );
    }
  }
  if (duplicates.length)
    await client.query(
      'ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_update',
    );
  for (const row of await rows()) {
    const names = parts(row);
    await client.query(
      `UPDATE users SET first_name=$2, father_name=$3, family_name=$4, display_name=$5,
      phone=$6, phone_normalized=$6, updated_at=now() WHERE id=$1`,
      [
        row.id,
        ...names,
        names.filter(Boolean).join(' '),
        normalizePhone(row.phone),
      ],
    );
  }
  if (groups(await rows()).length)
    throw new Error('Duplicates remain; rolling back.');
  await client.query('COMMIT');
  console.log(
    JSON.stringify({
      committed: true,
      backupPath,
      remainingMembers: (await rows()).length,
    }),
  );
}
main()
  .catch(async (error) => {
    await client.query('ROLLBACK').catch(() => {});
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => client.end());
