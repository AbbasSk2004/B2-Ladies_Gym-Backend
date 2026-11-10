import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashFile, runTool, validateBackup } from './backup-tools.mjs';

export const BACKUP_PREFIX = 'b2-ladies-gym/postgres/';
const idPattern = /^ladies_gym_(\d{8}T\d{9}Z)_([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;

export function backblazeConfig(env) {
  const names = ['BACKBLAZE_ENDPOINT', 'BACKBLAZE_REGION', 'BACKBLAZE_BUCKET', 'BACKBLAZE_KEY_ID', 'BACKBLAZE_APPLICATION_KEY'];
  const missing = names.filter(name => !env[name]?.trim());
  if (missing.length) throw new Error('Missing configuration: ' + missing.join(', ') + '.');
  let endpoint;
  try { endpoint = new URL(env.BACKBLAZE_ENDPOINT); } catch { throw new Error('Invalid Backblaze HTTPS S3 endpoint.'); }
  if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/' ||
      endpoint.hostname !== 's3.' + env.BACKBLAZE_REGION + '.backblazeb2.com') throw new Error('Backblaze endpoint must be the HTTPS S3 endpoint matching BACKBLAZE_REGION.');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.BACKBLAZE_BUCKET)) throw new Error('Invalid Backblaze bucket name.');
  const childEnv = { ...env, AWS_ACCESS_KEY_ID: env.BACKBLAZE_KEY_ID, AWS_SECRET_ACCESS_KEY: env.BACKBLAZE_APPLICATION_KEY,
    AWS_DEFAULT_REGION: env.BACKBLAZE_REGION, AWS_EC2_METADATA_DISABLED: 'true', AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' };
  for (const key of ['DATABASE_URL', 'BACKUP_DATABASE_URL', 'RESTORE_DATABASE_URL', 'AWS_PROFILE', 'AWS_SESSION_TOKEN']) delete childEnv[key];
  return { endpoint: endpoint.origin, bucket: env.BACKBLAZE_BUCKET, env: childEnv };
}

function json(output) {
  try { return JSON.parse(output); } catch { throw new Error('Backblaze returned invalid JSON; retention stopped.'); }
}

// Collect every page before deletion. AWS CLI automatic pagination would obscure the markers.
export async function listVersions(call, bucket) {
  const entries = [], seenEntries = new Set(), seenPages = new Set();
  let keyMarker, versionMarker;
  do {
    const page = json(await call(['list-object-versions', '--bucket', bucket, '--prefix', BACKUP_PREFIX, '--no-paginate',
      ...(keyMarker ? ['--key-marker', keyMarker, '--version-id-marker', versionMarker] : [])]));
    if (typeof page.IsTruncated !== 'boolean') throw new Error('Version listing completion was not confirmed.');
    for (const [field, marker] of [['Versions', false], ['DeleteMarkers', true]]) {
      if (page[field] !== undefined && !Array.isArray(page[field])) throw new Error('Invalid version listing.');
      for (const row of page[field] || []) {
        if (typeof row.Key !== 'string' || !row.Key.startsWith(BACKUP_PREFIX) || typeof row.VersionId !== 'string' || !row.VersionId || row.VersionId === 'null') throw new Error('Invalid version identity in backup prefix.');
        const identity = JSON.stringify([row.Key, row.VersionId]);
        if (seenEntries.has(identity)) throw new Error('Duplicate version identity; listing is not safe for retention.');
        seenEntries.add(identity);
        entries.push({ ...row, deleteMarker: marker });
      }
    }
    if (!page.IsTruncated) return entries;
    if (!page.NextKeyMarker?.startsWith(BACKUP_PREFIX) || typeof page.NextVersionIdMarker !== 'string' || !page.NextVersionIdMarker) throw new Error('Incomplete version pagination markers.');
    const next = JSON.stringify([page.NextKeyMarker, page.NextVersionIdMarker]);
    if (seenPages.has(next)) throw new Error('Repeated version pagination markers.');
    seenPages.add(next);
    keyMarker = page.NextKeyMarker;
    versionMarker = page.NextVersionIdMarker;
  } while (true);
}

function validManifest(m, key) {
  if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.createdAt !== 'string') return false;
  const id = m.backupId;
  if (m.schemaVersion !== 1 || m.status !== 'complete' || !idPattern.test(id || '') ||
      key !== BACKUP_PREFIX + id + '.dump.manifest.json' || m.archiveKey !== BACKUP_PREFIX + id + '.dump' ||
      typeof m.archiveVersionId !== 'string' || !m.archiveVersionId || m.archiveVersionId === 'null' ||
      !Number.isSafeInteger(m.bytes) || m.bytes < 1 || !/^[a-f0-9]{64}$/.test(m.sha256 || '') ||
      typeof m.postgresVersion !== 'string' || !/^17(?:\.|$)/.test(m.postgresVersion) ||
      typeof m.pgDumpVersion !== 'string' || !/PostgreSQL\) 17(?:\.|$)/.test(m.pgDumpVersion)) return false;
  const date = new Date(m.createdAt);
  return !Number.isNaN(date.valueOf()) && date.toISOString() === m.createdAt &&
    idPattern.exec(id)[1] === date.toISOString().replace(/[-:.]/g, '');
}

async function verifiedSets(entries, { call, bucket, directory }) {
  const sets = new Map(), ambiguous = new Set();
  const files = entries.filter(row => !row.deleteMarker && row.Key.endsWith('.dump.manifest.json') &&
    idPattern.test(row.Key.slice(BACKUP_PREFIX.length, -'.dump.manifest.json'.length)));
  for (const row of files) {
    if (!Number.isSafeInteger(row.Size) || row.Size < 1 || row.Size > 65536) continue;
    const temporary = path.join(directory, 'manifest-readback.json');
    let manifest;
    try {
      await call(['get-object', '--bucket', bucket, '--key', row.Key, '--version-id', row.VersionId, temporary]);
      if ((await stat(temporary)).size !== row.Size) throw new Error('Manifest download size mismatch.');
      try { manifest = JSON.parse(await readFile(temporary, 'utf8')); } catch { continue; }
    } finally { await rm(temporary, { force: true }); }
    if (!validManifest(manifest, row.Key)) continue;
    const archive = entries.find(item => !item.deleteMarker && item.Key === manifest.archiveKey && item.VersionId === manifest.archiveVersionId);
    if (!archive || archive.Size !== manifest.bytes) continue;
    const head = json(await call(['head-object', '--bucket', bucket, '--key', archive.Key, '--version-id', archive.VersionId]));
    if (head.ContentLength !== manifest.bytes || head.Metadata?.sha256 !== manifest.sha256 || head.VersionId !== archive.VersionId) throw new Error('Completed backup archive verification failed; retention stopped.');
    const existing = sets.get(manifest.backupId);
    // Identical manifest versions form one set. Conflicting completed versions are preserved and excluded.
    if (existing && ['createdAt', 'archiveVersionId', 'bytes', 'sha256'].some(name => existing[name] !== manifest[name])) ambiguous.add(manifest.backupId);
    else sets.set(manifest.backupId, manifest);
  }
  for (const id of ambiguous) sets.delete(id);
  return [...sets.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.backupId.localeCompare(a.backupId));
}

export async function retainBackups({ call, bucket, newBackupId }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'b2-retention-'));
  try {
    const entries = await listVersions(call, bucket);
    const sets = await verifiedSets(entries, { call, bucket, directory });
    if (!sets.some(set => set.backupId === newBackupId)) throw new Error('Fresh completed backup absent from retention listing; no deletion performed.');
    const keep = sets.slice(0, 5);
    if (!keep.some(set => set.backupId === newBackupId)) throw new Error('Fresh backup timestamp is outside newest five; no deletion performed.');
    const obsoleteKeys = new Set(sets.slice(5).flatMap(set => [set.archiveKey, set.archiveKey + '.manifest.json']));
    const deletes = entries.filter(row => obsoleteKeys.has(row.Key));
    // Delete exactly the prevalidated identities, including hidden versions and delete markers.
    for (const row of deletes) {
      try { await call(['delete-object', '--bucket', bucket, '--key', row.Key, '--version-id', row.VersionId]); }
      catch { throw new Error('Backup retention could not delete an older version; extra backups may remain (check Object Lock/key permissions).'); }
    }
    const after = await listVersions(call, bucket);
    if (after.some(row => obsoleteKeys.has(row.Key))) throw new Error('Older backup versions remain after retention.');
    const remaining = await verifiedSets(after, { call, bucket, directory });
    if (remaining.length !== keep.length || keep.some(set => !remaining.some(row => row.backupId === set.backupId && row.archiveVersionId === set.archiveVersionId))) throw new Error('Retention verification did not preserve the expected newest backup sets.');
    return { completeSets: remaining.length, deletedVersions: deletes.length, retainedBackupIds: keep.map(set => set.backupId) };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function uploadBackups(directory, { env = process.env, run = runTool } = {}) {
  const config = backblazeConfig(env);
  const call = args => run(env.AWS_BIN || 'aws', ['--endpoint-url', config.endpoint, '--region', env.BACKBLAZE_REGION, '--output', 'json', '--no-cli-pager', 's3api', ...args], config.env);
  const acl = json(await call(['get-bucket-acl', '--bucket', config.bucket]));
  if (!Array.isArray(acl.Grants) || acl.Grants.length === 0 || acl.Grants.some(({ Grantee }) => !Grantee || Grantee.Type !== 'CanonicalUser' || Grantee.URI)) throw new Error('The Backblaze backup bucket must be private.');
  const dumps = (await readdir(directory)).filter(name => name.endsWith('.dump') && idPattern.test(name.slice(0, -5)));
  if (dumps.length !== 1) throw new Error('Upload directory must contain exactly one uniquely named dump.');
  const archive = path.resolve(directory, dumps[0]), backupId = dumps[0].slice(0, -5);
  const archiveKey = BACKUP_PREFIX + dumps[0], manifestKey = archiveKey + '.manifest.json';
  const validated = await validateBackup(archive, { run, env });
  const localMetadata = json(await readFile(archive + '.manifest.json', 'utf8'));
  if (!validManifest({ ...localMetadata, schemaVersion: 1, status: 'complete', backupId, archiveKey, archiveVersionId: 'preflight' }, manifestKey)) throw new Error('Backup creation metadata is invalid; no upload performed.');
  const before = await listVersions(call, config.bucket);
  if (before.some(row => row.Key === archiveKey || row.Key === manifestKey)) throw new Error('Backup key already exists; never overwrite or retry this backup ID.');
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'b2-upload-'));
  const upload = async (file, key) => {
    const bytes = (await stat(file)).size, sha256 = await hashFile(file);
    const md5 = Buffer.from(await hashFile(file, 'md5'), 'hex').toString('base64');
    const put = json(await call(['put-object', '--bucket', config.bucket, '--key', key, '--body', file, '--content-md5', md5, '--metadata', 'sha256=' + sha256]));
    if (typeof put.VersionId !== 'string' || !put.VersionId || put.VersionId === 'null') throw new Error('Upload did not return a permanent version identity.');
    const head = json(await call(['head-object', '--bucket', config.bucket, '--key', key, '--version-id', put.VersionId]));
    if (head.ContentLength !== bytes || head.Metadata?.sha256 !== sha256 || head.VersionId !== put.VersionId) throw new Error('Uploaded object size/checksum/version metadata did not match.');
    const verifyFile = path.join(temporaryDirectory, 'download');
    try {
      await call(['get-object', '--bucket', config.bucket, '--key', key, '--version-id', put.VersionId, verifyFile]);
      if ((await stat(verifyFile)).size !== bytes || await hashFile(verifyFile) !== sha256) throw new Error('Uploaded object SHA-256 verification failed.');
    } finally { await rm(verifyFile, { force: true }); }
    return { key, versionId: put.VersionId, bytes, sha256 };
  };
  try {
    const archiveObject = await upload(archive, archiveKey);
    const manifest = { schemaVersion: 1, status: 'complete', backupId, createdAt: localMetadata.createdAt,
      postgresVersion: localMetadata.postgresVersion, pgDumpVersion: localMetadata.pgDumpVersion, bytes: validated.bytes,
      sha256: validated.sha256, archiveKey, archiveVersionId: archiveObject.versionId };
    if (!validManifest(manifest, manifestKey)) throw new Error('Backup creation metadata is invalid; no completion manifest uploaded.');
    const manifestFile = path.join(temporaryDirectory, 'completion.json');
    await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await upload(manifestFile, manifestKey);
    const retention = await retainBackups({ call, bucket: config.bucket, newBackupId: backupId });
    return { backupId, bytes: validated.bytes, sha256: validated.sha256, archiveKey, archiveVersionId: archiveObject.versionId, retention };
  } finally { await rm(temporaryDirectory, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await uploadBackups(process.env.BACKUP_DIR || './backups');
    const summary = 'Verified backup ' + result.backupId + ': ' + result.bytes + ' bytes, SHA-256 ' + result.sha256 +
      '. Retained ' + result.retention.completeSets + ' complete sets; permanently deleted ' + result.retention.deletedVersions + ' older versions.';
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
  } catch {
    const summary = 'Backblaze backup/retention failed. Check configuration, PostgreSQL tools, storage permissions and Object Lock. Failed uploads do not trigger retention; previous backups remain available.';
    console.error(summary);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
    process.exitCode = 1;
  }
}
