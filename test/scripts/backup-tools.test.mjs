import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackup, hashFile, postgresEnvironment, restoreRehearsal, runTool, validateBackup } from '../../scripts/backup-tools.mjs';

const local = 'postgresql://backup:secret@localhost:5433/ladies_gym_restore_fixture?sslmode=disable';
const archiveBytes = Buffer.from('PGDMP mock archive content');

async function directory(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'b2-backup-script-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function dumpRunner(calls = [], {
  empty = false,
  unreadable = false,
  clientVersion = 'pg_dump (PostgreSQL) 17.11\n',
  serverVersion = '17.11\n',
} = {}) {
  return async (binary, args, env) => {
    calls.push({ binary, args, env });
    if (args[0] === '--version') return clientVersion;
    if (args[0] === '-XAt') {
      assert.deepEqual(args, ['-XAt', '--set=ON_ERROR_STOP=1', '-c', 'SHOW server_version']);
      return serverVersion;
    }
    if (args[0] === '--format=custom') {
      await writeFile(args.find((arg) => arg.startsWith('--file=')).slice(7), empty ? '' : archiveBytes);
      return '';
    }
    if (args[0] === '--list') {
      if (unreadable) throw new Error('invalid archive');
      return '; archive contents\n';
    }
    throw new Error(`Unexpected mock command ${binary}`);
  };
}

test('backup URL preserves percent-encoded credentials and SSL while ignoring Prisma schema', () => {
  const result = postgresEnvironment('postgresql://user%40gym:p%40ss%3Aword@localhost:5433/db%20name?schema=public&sslmode=require&channel_binding=require&options=-c%20statement_timeout%3D90000',
    { DATABASE_URL: 'private-url', BACKUP_DATABASE_URL: 'private-url', RESTORE_DATABASE_URL: 'private-url', PGSERVICE: 'foreign', PGPASSFILE: 'foreign', PGSSLMODE: 'disable', PATH: 'tools' });
  assert.equal(result.PGUSER, 'user@gym');
  assert.equal(result.PGPASSWORD, 'p@ss:word');
  assert.equal(result.PGDATABASE, 'db name');
  assert.equal(result.PGHOST, 'localhost');
  assert.equal(result.PGPORT, '5433');
  assert.equal(result.PGSSLMODE, 'require');
  assert.equal(result.PGCHANNELBINDING, 'require');
  assert.equal(result.PGOPTIONS, '-c statement_timeout=90000');
  assert.equal(result.PGSERVICE, undefined);
  assert.equal(result.PGPASSFILE, undefined);
  for (const key of ['DATABASE_URL', 'BACKUP_DATABASE_URL', 'RESTORE_DATABASE_URL']) assert.equal(result[key], undefined);
  assert.throws(() => postgresEnvironment('https://localhost/database'), /valid PostgreSQL/);
  assert.throws(() => postgresEnvironment(`${local}&unsupported=x`), /Unsupported/);
});

test('unique custom dumps and manifests validate without deleting existing backups or exposing URL in argv', async (t) => {
  const dir = await directory(t);
  await writeFile(path.join(dir, 'preserved.dump'), 'existing backup');
  const calls = [];
  const first = await createBackup({ connection: local, directory: dir, run: dumpRunner(calls), now: new Date('2026-11-10T12:00:00Z') });
  const second = await createBackup({ connection: local, directory: dir, run: dumpRunner(calls), now: new Date('2026-11-10T12:00:00Z') });
  assert.notEqual(first.file, second.file);
  assert.match(first.file, /ladies_gym_20261110T120000000Z_[a-f0-9-]{36}\.dump$/);
  assert.equal(await readFile(path.join(dir, 'preserved.dump'), 'utf8'), 'existing backup');
  assert.equal(first.metadata.sha256, await hashFile(first.file));
  assert.equal(first.metadata.bytes, archiveBytes.length);
  assert.equal(first.metadata.postgresVersion, '17.11');
  assert.equal(first.metadata.pgDumpVersion, 'pg_dump (PostgreSQL) 17.11');
  assert.equal(JSON.parse(await readFile(`${first.file}.manifest.json`)).format, 'postgresql-custom');
  for (const { args, env } of calls) {
    assert.ok(args.every((arg) => !arg.includes('postgresql:') && !arg.includes('secret')));
    assert.equal(env.PGPASSWORD, 'secret');
  }
  assert.ok(!(await readdir(dir)).some((file) => file.endsWith('.partial')));
  // The old shell manifest had metadata below the checksum. Only line one is authoritative.
  await writeFile(`${first.file}.sha256`, `${first.metadata.sha256}  fixture.dump\ncreated_at=old\nsize=42\n`);
  assert.equal((await validateBackup(first.file, { run: dumpRunner() })).sha256, first.metadata.sha256);
});

for (const [name, versions] of [
  ['PostgreSQL 18 server with 17 client', { serverVersion: '18.0\n' }],
  ['PostgreSQL 17 server with 18 client', { clientVersion: 'pg_dump (PostgreSQL) 18.0\n' }],
  ['PostgreSQL 18 server and client', { serverVersion: '18.0\n', clientVersion: 'pg_dump (PostgreSQL) 18.0\n' }],
]) {
  test(`backup refuses ${name} before dumping or creating files`, async (t) => {
    const dir = path.join(await directory(t), 'not-created');
    const calls = [];
    await assert.rejects(createBackup({ connection: local, directory: dir, run: dumpRunner(calls, versions) }), /matching PostgreSQL 17/);
    assert.deepEqual(calls.map(({ args }) => args), [
      ['--version'],
      ['-XAt', '--set=ON_ERROR_STOP=1', '-c', 'SHOW server_version'],
    ]);
    await assert.rejects(readdir(dir), { code: 'ENOENT' });
  });
}

test('empty or unreadable dump fails and removes partial files', async (t) => {
  for (const mode of [{ empty: true }, { unreadable: true }]) {
    const dir = await directory(t);
    await assert.rejects(createBackup({ connection: local, directory: dir, run: dumpRunner([], mode) }), /empty|invalid archive/);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('a modified archive is rejected before any restore tool is called', async (t) => {
  const backup = await createBackup({ connection: local, directory: await directory(t), run: dumpRunner() });
  await writeFile(backup.file, 'corrupted');
  let calls = 0;
  await assert.rejects(validateBackup(backup.file, { run: async () => { calls += 1; } }), /SHA-256/);
  assert.equal(calls, 0);
});

test('restore refuses remote, IP, and ordinary database targets before invoking tools', async () => {
  for (const connection of [local.replace('localhost', 'remote.example'), local.replace('localhost', '127.0.0.1'), local.replace('ladies_gym_restore_fixture', 'ladies_gym')]) {
    let calls = 0;
    await assert.rejects(restoreRehearsal('unused.dump', connection, { run: async () => { calls += 1; } }), /localhost and a disposable/);
    assert.equal(calls, 0);
  }
});

test('restore refuses nonempty target and restores an empty target in one transaction with explicit dbname', async (t) => {
  const backup = await createBackup({ connection: local, directory: await directory(t), run: dumpRunner() });
  let restoreCalls = 0;
  const nonempty = async (_binary, args) => {
    if (args[0] === '--list') return 'readable';
    if (args[0] === '-XAt') return '1\n';
    restoreCalls += 1;
  };
  await assert.rejects(restoreRehearsal(backup.file, local, { run: nonempty }), /empty disposable/);
  assert.equal(restoreCalls, 0);
  const calls = [];
  let counts = 0;
  const run = async (binary, args, env) => {
    calls.push({ binary, args, env });
    if (args[0] === '--list') return 'readable';
    if (args[0] === '-XAt') return counts++ === 0 ? '0\n' : '3\n';
    assert.deepEqual(args, ['--dbname', 'ladies_gym_restore_fixture', '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', backup.file]);
    assert.equal(env.PGHOST, 'localhost');
    restoreCalls += 1;
    return '';
  };
  assert.deepEqual(await restoreRehearsal(backup.file, local, { run }), { tables: 3, excludedEntries: [] });
  assert.equal(restoreCalls, 1);
  assert.ok(calls.every(({ args }) => args.every((arg) => !arg.includes('postgresql:') && !arg.includes('secret'))));
});

test('portable restore opt-in excludes only exact Prisma platform extension entries and removes its temporary TOC on success or failure', async (t) => {
  const dir = await directory(t);
  const backup = await createBackup({ connection: local, directory: dir, run: dumpRunner() });
  const toc = [
    '; archive contents',
    '3; 3079 123 EXTENSION - prisma_postgres ',
    '4; 0 0 COMMENT - EXTENSION prisma_postgres ',
    '5; 3079 456 EXTENSION - pg_trgm ',
    '6; 3079 789 EXTENSION - prisma_postgres_extra ',
    '7; 1259 790 TABLE public prisma_postgres gym',
    '8; 0 791 TABLE DATA public members gym',
    '9; 0 0 COMMENT public COLUMN members.prisma_postgres gym',
    '',
  ];
  const originalHash = await hashFile(backup.file);
  for (const fail of [false, true]) {
    let count = 0;
    let listFile;
    const run = async (_binary, args) => {
      if (args[0] === '--list') return toc.join('\n');
      if (args[0] === '-XAt') return count++ === 0 ? '0\n' : '3\n';
      listFile = args.find((arg) => arg.startsWith('--use-list=')).slice('--use-list='.length);
      assert.equal(await readFile(listFile, 'utf8'), toc.filter((_line, index) => index !== 1 && index !== 2).join('\n'));
      assert.ok(args.includes('--single-transaction'));
      assert.ok(args.includes('--exit-on-error'));
      if (fail) throw new Error('portable restore failed');
      return '';
    };
    const restore = restoreRehearsal(backup.file, local, { run, excludePrismaPlatformExtension: true });
    if (fail) await assert.rejects(restore, /portable restore failed/);
    else assert.deepEqual(await restore, { tables: 3, excludedEntries: toc.slice(1, 3) });
    await assert.rejects(readFile(listFile), { code: 'ENOENT' });
    assert.equal(await hashFile(backup.file), originalHash);
    assert.ok(!(await readdir(dir)).some((name) => name.startsWith('.restore-toc-')));
  }
});

test('restore errors propagate and an archive with no tables cannot pass', async (t) => {
  const backup = await createBackup({ connection: local, directory: await directory(t), run: dumpRunner() });
  for (const fail of [true, false]) {
    const run = async (_binary, args) => {
      if (args[0] === '--list') return 'readable';
      if (args[0] === '-XAt') return '0\n';
      if (fail) throw new Error('restore transaction failed');
      return '';
    };
    await assert.rejects(restoreRehearsal(backup.file, local, { run }), /restore transaction failed|no application tables/);
  }
});

test('tool failures suppress stderr that can contain credentials', async () => {
  await assert.rejects(runTool(process.execPath, ['-e', "process.stderr.write('private-password');process.exit(2)"]), (error) => {
    assert.match(error.message, /failed \(exit 2\)/);
    assert.ok(!error.message.includes('private-password'));
    return true;
  });
});
