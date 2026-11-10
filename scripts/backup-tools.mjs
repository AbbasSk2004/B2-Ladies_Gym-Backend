import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function postgresEnvironment(connection, env = process.env) {
  let url;
  try { url = new URL(connection); } catch { throw new Error('A valid PostgreSQL connection URL is required.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
    throw new Error('A valid PostgreSQL connection URL is required.');
  }
  const result = { ...env, PGHOST: url.hostname.replace(/^\[|\]$/g, ''), PGPORT: url.port || '5432',
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGCONNECT_TIMEOUT: '15' };
  const parameters = { sslmode: 'PGSSLMODE', sslrootcert: 'PGSSLROOTCERT', sslcert: 'PGSSLCERT',
    sslkey: 'PGSSLKEY', channel_binding: 'PGCHANNELBINDING', options: 'PGOPTIONS',
    target_session_attrs: 'PGTARGETSESSIONATTRS', application_name: 'PGAPPNAME' };
  // An inherited service/password file must not redirect this explicit URL.
  for (const name of ['PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE', ...Object.values(parameters)]) delete result[name];
  for (const [name, value] of url.searchParams) {
    if (name === 'schema') continue; // Prisma parameter, not a libpq connection parameter.
    if (!(name in parameters)) throw new Error(`Unsupported PostgreSQL backup URL parameter: ${name}.`);
    result[parameters[name]] = value;
  }
  // Connection URLs never enter tool argv or child environments.
  delete result.DATABASE_URL;
  delete result.BACKUP_DATABASE_URL;
  delete result.RESTORE_DATABASE_URL;
  return result;
}

export function runTool(binary, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    // PostgreSQL/AWS errors can contain destinations or credentials. Never forward them.
    child.stderr.on('data', () => {});
    child.on('error', () => reject(new Error(`${path.basename(binary)} could not start; check installed tools.`)));
    child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`${path.basename(binary)} failed (exit ${code}); no credentials were logged.`)));
  });
}

export async function hashFile(file, algorithm = 'sha256') {
  const { createReadStream } = await import('node:fs');
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function createBackup({ connection, directory, env = process.env, run = runTool, now = new Date() }) {
  const pgEnv = postgresEnvironment(connection, env);
  const pgDump = env.PG_DUMP_BIN || 'pg_dump';
  const pgRestore = env.PG_RESTORE_BIN || 'pg_restore';
  const version = (await run(pgDump, ['--version'], pgEnv)).trim();
  const postgresVersion = (await run(env.PSQL_BIN || 'psql', ['-XAt', '--set=ON_ERROR_STOP=1', '-c', 'SHOW server_version'], pgEnv)).trim();
  const clientMajor = version.match(/PostgreSQL\) (\d+)/)?.[1];
  if (clientMajor !== '17' || postgresVersion.split('.')[0] !== clientMajor) throw new Error('Backup requires matching PostgreSQL 17 server and client tools.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = `ladies_gym_${now.toISOString().replace(/[-:.]/g, '')}_${randomUUID()}.dump`;
  const file = path.resolve(directory, name);
  const partial = `${file}.partial`;
  const reservation = await open(partial, 'wx', 0o600);
  await reservation.close();
  try {
    await run(pgDump, ['--format=custom', '--compress=6', '--no-owner', '--no-privileges', `--file=${partial}`], pgEnv);
    if ((await stat(partial)).size === 0) throw new Error('PostgreSQL produced an empty backup.');
    await run(pgRestore, ['--list', partial], pgEnv);
    await rename(partial, file);
    const metadata = { format: 'postgresql-custom', createdAt: now.toISOString(), bytes: (await stat(file)).size,
      sha256: await hashFile(file), pgDumpVersion: version, postgresVersion, application: 'b2-ladies-gym' };
    await writeFile(`${file}.sha256`, `${metadata.sha256}  ${name}\n`, { flag: 'wx', mode: 0o600 });
    await writeFile(`${file}.manifest.json`, `${JSON.stringify(metadata, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return { file, metadata };
  } finally { await rm(partial, { force: true }); }
}

export async function validateBackup(file, { run = runTool, env = process.env } = {}) {
  const checksum = (await readFile(`${file}.sha256`, 'utf8')).split(/\r?\n/)[0].split(/\s+/)[0];
  if (!/^[a-f0-9]{64}$/.test(checksum) || await hashFile(file) !== checksum) {
    throw new Error('Backup SHA-256 verification failed.');
  }
  await run(env.PG_RESTORE_BIN || 'pg_restore', ['--list', file], env);
  return { sha256: checksum, bytes: (await stat(file)).size };
}

export async function restoreRehearsal(file, connection, { run = runTool, env = process.env, excludePrismaPlatformExtension = false } = {}) {
  if (typeof excludePrismaPlatformExtension !== 'boolean') throw new Error('excludePrismaPlatformExtension must be an explicit boolean.');
  const pgEnv = postgresEnvironment(connection, env);
  if (pgEnv.PGHOST !== 'localhost' || !/^ladies_gym_restore_[a-z0-9_]+$/.test(pgEnv.PGDATABASE)) {
    throw new Error('Restore rehearsals require localhost and a disposable ladies_gym_restore_* database.');
  }
  await validateBackup(file, { run, env: pgEnv });
  const psql = env.PSQL_BIN || 'psql';
  const countSql = "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')";
  const existing = (await run(psql, ['-XAt', '--set=ON_ERROR_STOP=1', '-c', countSql], pgEnv)).trim();
  if (existing !== '0') throw new Error('Restore rehearsal target must be an empty disposable database.');
  const pgRestore = env.PG_RESTORE_BIN || 'pg_restore';
  let useList;
  let ownsList = false;
  const excludedEntries = [];
  try {
    if (excludePrismaPlatformExtension) {
      const toc = await run(pgRestore, ['--list', file], pgEnv);
      const kept = toc.split('\n').filter((line) => {
        if (!/^\s*\d+;\s+\d+\s+\d+\s+(?:EXTENSION\s+-\s+prisma_postgres|COMMENT\s+-\s+EXTENSION\s+prisma_postgres)\s*$/.test(line)) return true;
        excludedEntries.push(line.replace(/\r$/, ''));
        return false;
      });
      if (excludedEntries.length) {
        useList = path.join(path.dirname(path.resolve(file)), `.restore-toc-${randomUUID()}.list`);
        const handle = await open(useList, 'wx', 0o600);
        ownsList = true;
        try { await handle.writeFile(kept.join('\n')); } finally { await handle.close(); }
      }
    }
    await run(pgRestore, ['--dbname', pgEnv.PGDATABASE, '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction',
      ...(useList ? [`--use-list=${useList}`] : []), file], pgEnv);
    const tables = Number((await run(psql, ['-XAt', '--set=ON_ERROR_STOP=1', '-c', countSql], pgEnv)).trim());
    if (!Number.isSafeInteger(tables) || tables < 1) throw new Error('Restored archive contains no application tables.');
    return { tables, excludedEntries };
  } finally { if (ownsList) await rm(useList, { force: true }); }
}
