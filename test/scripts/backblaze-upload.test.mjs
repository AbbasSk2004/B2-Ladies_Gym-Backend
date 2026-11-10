import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BACKUP_PREFIX, backblazeConfig, listVersions, retainBackups, uploadBackups } from '../../scripts/backblaze-upload.mjs';
import { hashFile } from '../../scripts/backup-tools.mjs';

const env = { BACKBLAZE_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com', BACKBLAZE_REGION: 'eu-central-003',
  BACKBLAZE_BUCKET: 'gym-backup-private', BACKBLAZE_KEY_ID: 'restricted-key-id', BACKBLAZE_APPLICATION_KEY: 'mock-private-key' };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const arg = (args, name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const identity = (key, version) => JSON.stringify([key, version]);
function idFor(index, date = new Date(`2026-11-${String(index).padStart(2, '0')}T12:00:00.123Z`)) {
  return `ladies_gym_${date.toISOString().replace(/[-:.]/g, '')}_12345678-1234-1234-1234-${index.toString(16).padStart(12, '0')}`;
}

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'b2-upload-script-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const backupId = idFor(10), file = path.join(dir, backupId + '.dump');
  await writeFile(file, 'PGDMP mock archive');
  const metadata = { format: 'postgresql-custom', createdAt: '2026-11-10T12:00:00.123Z', postgresVersion: '17.11',
    pgDumpVersion: 'pg_dump (PostgreSQL) 17.11', bytes: (await readFile(file)).length, sha256: await hashFile(file) };
  await writeFile(file + '.sha256', `${metadata.sha256}  ${path.basename(file)}\n`);
  await writeFile(file + '.manifest.json', JSON.stringify(metadata));
  return { dir, file, backupId, metadata };
}

// Versioned storage with real temporary downloads; no network or database calls.
function cloud({ pageSize = Infinity, intercept, transformGet, publicBucket = false, invalidAcl = false } = {}) {
  const calls = [], entries = [], objects = new Map(), downloads = [];
  let uploaded = 0;
  function object(key, content, version, metadata) {
    const bytes = Buffer.from(content);
    entries.push({ Key: key, VersionId: version, Size: bytes.length, IsLatest: true, deleteMarker: false });
    objects.set(identity(key, version), { bytes, metadata: metadata || { sha256: digest(bytes) } });
  }
  function marker(key, version) { entries.push({ Key: key, VersionId: version, IsLatest: true, deleteMarker: true }); }
  function seed(index, changes = {}) {
    const createdAt = changes.createdAt || `2026-11-${String(index).padStart(2, '0')}T12:00:00.123Z`;
    const backupId = changes.backupId || idFor(index, new Date(createdAt)), archiveKey = BACKUP_PREFIX + backupId + '.dump';
    const bytes = Buffer.from('archive ' + backupId);
    const manifest = { schemaVersion: 1, status: 'complete', backupId, createdAt, postgresVersion: '17.11',
      pgDumpVersion: 'pg_dump (PostgreSQL) 17.11', bytes: bytes.length, sha256: digest(bytes), archiveKey,
      archiveVersionId: 'archive-version-' + index, ...changes };
    object(archiveKey, bytes, manifest.archiveVersionId);
    const manifestKey = archiveKey + '.manifest.json';
    object(manifestKey, JSON.stringify(manifest), 'manifest-version-' + index);
    return { backupId, archiveKey, manifestKey, manifest, bytes };
  }
  const state = { calls, entries, objects, downloads, object, marker, seed };
  const call = async args => {
    calls.push([...args]);
    const overridden = await intercept?.(args, state);
    if (overridden !== undefined) return overridden;
    const operation = args[0], key = arg(args, '--key'), version = arg(args, '--version-id');
    if (operation === 'get-bucket-acl') return JSON.stringify(invalidAcl ? {} : { Grants: [{ Grantee: publicBucket
      ? { Type: 'Group', URI: 'http://acs.amazonaws.com/groups/global/AllUsers' }
      : { Type: 'CanonicalUser', ID: 'bucket-owner' }, Permission: 'FULL_CONTROL' }] });
    if (operation === 'list-object-versions') {
      assert.equal(arg(args, '--prefix'), BACKUP_PREFIX);
      assert.ok(args.includes('--no-paginate'));
      let start = 0;
      if (args.includes('--key-marker')) {
        assert.ok(args.includes('--version-id-marker'));
        start = entries.findIndex(row => row.Key === arg(args, '--key-marker') && row.VersionId === arg(args, '--version-id-marker')) + 1;
        assert.ok(start > 0, 'both markers identify the exact pagination position');
      }
      const page = entries.slice(start, start + pageSize), last = page.at(-1), truncated = start + page.length < entries.length;
      const external = row => Object.fromEntries(Object.entries(row).filter(([name]) => name !== 'deleteMarker'));
      return JSON.stringify({ IsTruncated: truncated, Versions: page.filter(row => !row.deleteMarker).map(external),
        DeleteMarkers: page.filter(row => row.deleteMarker).map(external),
        ...(truncated ? { NextKeyMarker: last.Key, NextVersionIdMarker: last.VersionId } : {}) });
    }
    if (operation === 'put-object') {
      assert.ok(!entries.some(row => row.Key === key), 'backup ID cannot overwrite an existing key/version/marker');
      const bytes = await readFile(arg(args, '--body'));
      assert.equal(arg(args, '--content-md5'), createHash('md5').update(bytes).digest('base64'));
      assert.equal(arg(args, '--metadata'), 'sha256=' + digest(bytes));
      const permanent = 'uploaded-version-' + ++uploaded;
      object(key, bytes, permanent);
      return JSON.stringify({ VersionId: permanent });
    }
    assert.ok(version && version !== 'null', 'object reads/deletes must specify a permanent version');
    const stored = objects.get(identity(key, version));
    if (operation === 'head-object') {
      assert.ok(stored);
      return JSON.stringify({ ContentLength: stored.bytes.length, Metadata: stored.metadata, VersionId: version });
    }
    if (operation === 'get-object') {
      assert.ok(stored);
      downloads.push(args.at(-1));
      await writeFile(args.at(-1), transformGet ? transformGet(stored.bytes, args) : stored.bytes);
      return JSON.stringify({ VersionId: version });
    }
    if (operation === 'delete-object') {
      const index = entries.findIndex(row => row.Key === key && row.VersionId === version);
      assert.ok(index >= 0, 'delete must address an explicitly listed identity');
      entries.splice(index, 1);
      objects.delete(identity(key, version));
      return '{}';
    }
    throw new Error('Unexpected mock operation: ' + operation);
  };
  const run = async (_binary, args, childEnv) => {
    if (args[0] === '--list') return '; readable custom archive';
    assert.equal(arg(args, '--endpoint-url'), env.BACKBLAZE_ENDPOINT);
    assert.equal(arg(args, '--region'), env.BACKBLAZE_REGION);
    assert.equal(arg(args, '--output'), 'json');
    assert.ok(args.indexOf('--no-cli-pager') < args.indexOf('s3api'));
    assert.equal(childEnv.AWS_ACCESS_KEY_ID, env.BACKBLAZE_KEY_ID);
    assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, env.BACKBLAZE_APPLICATION_KEY);
    assert.ok(args.every(value => !value.includes(env.BACKBLAZE_APPLICATION_KEY)));
    for (const name of ['DATABASE_URL', 'BACKUP_DATABASE_URL', 'RESTORE_DATABASE_URL', 'AWS_PROFILE', 'AWS_SESSION_TOKEN']) assert.equal(childEnv[name], undefined);
    return call(args.slice(args.indexOf('s3api') + 1));
  };
  return { ...state, call, run };
}
const ops = (store, operation) => store.calls.filter(args => args[0] === operation);
const noDeletes = store => assert.equal(ops(store, 'delete-object').length, 0);
async function removedDownloads(store) {
  for (const file of store.downloads) await assert.rejects(readFile(file), { code: 'ENOENT' });
}
function faultyUpload(target, mode) {
  return cloud({ intercept: (args, state) => {
    if ((target === 'archive' ? !arg(args, '--key')?.endsWith('.dump') : !arg(args, '--key')?.endsWith('.manifest.json'))) return;
    if ((mode === 'put-error' && args[0] === 'put-object') || (mode === 'head-error' && args[0] === 'head-object') || (mode === 'get-error' && args[0] === 'get-object')) throw new Error(mode);
    if (args[0] === 'put-object' && mode.startsWith('put-')) return JSON.stringify({ VersionId: mode === 'put-null' ? 'null' : undefined });
    if (args[0] === 'head-object' && mode.startsWith('head-')) {
      const stored = state.objects.get(identity(arg(args, '--key'), arg(args, '--version-id')));
      return JSON.stringify({ ContentLength: stored.bytes.length + (mode === 'head-size' ? 1 : 0),
        Metadata: { sha256: mode === 'head-hash' ? '0'.repeat(64) : digest(stored.bytes) },
        VersionId: mode === 'head-version' ? 'foreign-version' : arg(args, '--version-id') });
    }
  }, transformGet: (bytes, args) => mode === 'get-hash' && (target === 'archive' ? arg(args, '--key').endsWith('.dump') : arg(args, '--key').endsWith('.manifest.json'))
    ? Buffer.alloc(bytes.length, 88) : bytes });
}

test('configuration validates required secrets and exact HTTPS endpoint/region without claiming conditional PUT support', () => {
  assert.equal(BACKUP_PREFIX, 'b2-ladies-gym/postgres/');
  assert.equal(backblazeConfig(env).endpoint, env.BACKBLAZE_ENDPOINT);
  for (const change of [{ BACKBLAZE_APPLICATION_KEY: '' }, { BACKBLAZE_REGION: 'us-west-004' },
    { BACKBLAZE_ENDPOINT: 'http://s3.eu-central-003.backblazeb2.com' }, { BACKBLAZE_ENDPOINT: 'https://user:secret@s3.eu-central-003.backblazeb2.com' },
    { BACKBLAZE_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com:1234' }, { BACKBLAZE_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com/other' },
    { BACKBLAZE_ENDPOINT: 'invalid' }, { BACKBLAZE_BUCKET: 'invalid bucket' }]) assert.throws(() => backblazeConfig({ ...env, ...change }), /Missing|endpoint|bucket/);
});

test('two cloud objects are verified by permanent version; completion follows archive hash; local temporary downloads disappear', async t => {
  const { dir, backupId, metadata } = await fixture(t), store = cloud();
  const result = await uploadBackups(dir, { env: { ...env, DATABASE_URL: 'redacted', BACKUP_DATABASE_URL: 'redacted', RESTORE_DATABASE_URL: 'redacted', AWS_PROFILE: 'other', AWS_SESSION_TOKEN: 'other' }, run: store.run });
  const archiveKey = BACKUP_PREFIX + backupId + '.dump';
  assert.deepEqual(result, { backupId, bytes: metadata.bytes, sha256: metadata.sha256, archiveKey, archiveVersionId: 'uploaded-version-1',
    retention: { completeSets: 1, deletedVersions: 0, retainedBackupIds: [backupId] } });
  assert.equal(store.objects.size, 2);
  const writes = ops(store, 'put-object');
  assert.deepEqual(writes.map(args => arg(args, '--key')), [archiveKey, archiveKey + '.manifest.json']);
  assert.ok(store.calls.findIndex(args => args[0] === 'get-object' && arg(args, '--key') === archiveKey) < store.calls.indexOf(writes[1]));
  assert.deepEqual(JSON.parse(store.objects.get(identity(archiveKey + '.manifest.json', 'uploaded-version-2')).bytes),
    { schemaVersion: 1, status: 'complete', backupId, createdAt: metadata.createdAt, postgresVersion: '17.11', pgDumpVersion: 'pg_dump (PostgreSQL) 17.11',
      bytes: metadata.bytes, sha256: metadata.sha256, archiveKey, archiveVersionId: 'uploaded-version-1' });
  assert.ok(store.entries.every(row => !row.Key.endsWith('.sha256')));
  noDeletes(store);
  await removedDownloads(store);
  assert.deepEqual((await readdir(dir)).sort(), [backupId + '.dump', backupId + '.dump.manifest.json', backupId + '.dump.sha256'].sort());
});

test('public/unreadable ACL, corrupt archive and multiple valid dump names block all writes/deletes', async t => {
  const { dir, file } = await fixture(t);
  for (const mode of [{ publicBucket: true }, { invalidAcl: true }]) {
    const store = cloud(mode);
    await assert.rejects(uploadBackups(dir, { env, run: store.run }), /must be private/);
    assert.equal(ops(store, 'put-object').length, 0); noDeletes(store);
  }
  const store = cloud();
  await writeFile(file, 'corrupted');
  await assert.rejects(uploadBackups(dir, { env, run: store.run }), /SHA-256/);
  await writeFile(path.join(dir, idFor(11) + '.dump'), 'second');
  await assert.rejects(uploadBackups(dir, { env, run: store.run }), /exactly one/);
  assert.equal(ops(store, 'put-object').length, 0); noDeletes(store);
});

test('existing archive/manifest object versions and delete markers forbid backup ID reuse', async t => {
  const { dir, backupId } = await fixture(t);
  for (const suffix of ['.dump', '.dump.manifest.json']) for (const deleted of [false, true]) {
    const store = cloud(), key = BACKUP_PREFIX + backupId + suffix;
    if (deleted) store.marker(key, 'hidden-marker'); else store.object(key, 'old bytes', 'hidden-version');
    const before = structuredClone(store.entries);
    await assert.rejects(uploadBackups(dir, { env, run: store.run }), /already exists/);
    assert.deepEqual(store.entries, before);
    assert.equal(ops(store, 'put-object').length, 0); noDeletes(store);
  }
});

for (const target of ['archive', 'manifest']) test(`${target} Put/HEAD/download/version/hash failure never prunes existing backups`, async t => {
  const { dir } = await fixture(t);
  for (const mode of ['put-error', 'put-missing', 'put-null', 'head-error', 'head-size', 'head-hash', 'head-version', 'get-error', 'get-hash']) {
    const store = faultyUpload(target, mode);
    for (let index = 1; index <= 6; index++) store.seed(index);
    await assert.rejects(uploadBackups(dir, { env, run: store.run }), /put-error|permanent version|head-error|metadata|SHA-256|get-error/, mode);
    assert.equal(ops(store, 'put-object').length, target === 'archive' ? 1 : 2, 'no upload retry');
    noDeletes(store); await removedDownloads(store);
  }
});

test('invalid local creation metadata blocks any cloud upload or retention', async t => {
  for (const change of [{ createdAt: 'invalid' }, { postgresVersion: '18.0' }, { pgDumpVersion: 'pg_dump (PostgreSQL) 18.0' }, { createdAt: null }]) {
    const { dir, file, metadata } = await fixture(t), store = cloud();
    await writeFile(file + '.manifest.json', JSON.stringify({ ...metadata, ...change }));
    await assert.rejects(uploadBackups(dir, { env, run: store.run }), /creation metadata/);
    assert.equal(ops(store, 'put-object').length, 0); noDeletes(store);
  }
});

test('listing failure before upload or after completion never enables deletion', async t => {
  const { dir } = await fixture(t);
  for (const failAt of [1, 2]) {
    let listings = 0;
    const store = cloud({ intercept: args => { if (args[0] === 'list-object-versions' && ++listings === failAt) throw new Error('listing unavailable'); } });
    for (let index = 1; index <= 6; index++) store.seed(index);
    await assert.rejects(uploadBackups(dir, { env, run: store.run }), /listing unavailable/);
    assert.equal(ops(store, 'put-object').length, failAt === 1 ? 0 : 2);
    noDeletes(store); await removedDownloads(store);
  }
});

test('pagination passes both markers and includes hidden object versions and delete markers', async () => {
  const store = cloud({ pageSize: 2 }), first = store.seed(1), second = store.seed(2);
  store.object(first.archiveKey, 'hidden', 'hidden-version'); store.marker(first.archiveKey, 'hidden-marker');
  const rows = await listVersions(store.call, env.BACKBLAZE_BUCKET), pages = ops(store, 'list-object-versions');
  assert.equal(rows.length, 6); assert.equal(pages.length, 3);
  assert.ok(rows.some(row => row.VersionId === 'hidden-marker' && row.deleteMarker));
  assert.ok(rows.some(row => row.VersionId === 'hidden-version' && !row.deleteMarker));
  assert.equal(arg(pages[1], '--key-marker'), first.manifestKey); assert.equal(arg(pages[1], '--version-id-marker'), 'manifest-version-1');
  assert.equal(arg(pages[2], '--key-marker'), second.manifestKey); assert.equal(arg(pages[2], '--version-id-marker'), 'manifest-version-2');
});

test('unsafe listing identities, malformed pages, missing/repeated markers and cross-page duplicates fail closed', async () => {
  const row = { Key: BACKUP_PREFIX + 'object', VersionId: 'version-one', Size: 1 };
  for (const page of ['invalid', {}, { IsTruncated: false, Versions: {} }, { IsTruncated: false, DeleteMarkers: {} },
    { IsTruncated: false, Versions: [{ ...row, VersionId: 'null' }] }, { IsTruncated: false, Versions: [{ ...row, VersionId: '' }] },
    { IsTruncated: false, Versions: [{ ...row, Key: 'unrelated/object' }] }, { IsTruncated: false, Versions: [row, row] },
    { IsTruncated: true, NextKeyMarker: row.Key }, { IsTruncated: true, NextKeyMarker: 'unrelated/key', NextVersionIdMarker: 'next' }]) {
    await assert.rejects(listVersions(async () => typeof page === 'string' ? page : JSON.stringify(page), env.BACKBLAZE_BUCKET));
  }
  const repeated = { IsTruncated: true, Versions: [], NextKeyMarker: row.Key, NextVersionIdMarker: 'next' };
  await assert.rejects(listVersions(async () => JSON.stringify(repeated), env.BACKBLAZE_BUCKET), /Repeated/);
  let index = 0;
  await assert.rejects(listVersions(async () => JSON.stringify(index++ === 0 ? { ...repeated, Versions: [row] } : { IsTruncated: false, Versions: [row] }), env.BACKBLAZE_BUCKET), /Duplicate/);
});

test('fewer than five sets keep all; identical completion versions count once', async () => {
  const store = cloud(), first = store.seed(1), second = store.seed(2), fresh = store.seed(3);
  store.object(first.manifestKey, JSON.stringify(first.manifest), 'identical-manifest-hidden');
  const before = structuredClone(store.entries);
  assert.deepEqual(await retainBackups({ call: store.call, bucket: env.BACKBLAZE_BUCKET, newBackupId: fresh.backupId }),
    { completeSets: 3, deletedVersions: 0, retainedBackupIds: [fresh.backupId, second.backupId, first.backupId] });
  assert.deepEqual(store.entries, before); noDeletes(store); await removedDownloads(store);
});

test('five newest timestamps survive; every old object version and marker is permanently deleted; unrelated keys stay intact', async () => {
  const store = cloud({ pageSize: 3 }), sets = [4, 7, 2, 6, 1, 5, 3].map(index => store.seed(index)), old = sets.find(set => set.backupId === idFor(1));
  store.object(old.archiveKey, 'old hidden bytes', 'archive-hidden'); store.object(old.manifestKey, JSON.stringify(old.manifest), 'manifest-hidden');
  store.marker(old.archiveKey, 'archive-marker'); store.marker(old.manifestKey, 'manifest-marker');
  store.object(BACKUP_PREFIX + 'operator-notes.txt', 'preserve', 'unrelated-version');
  const keep = [7, 6, 5, 4, 3].map(index => idFor(index)), keepRows = store.entries.filter(row => keep.some(id => row.Key.includes(id)));
  const deleted = store.entries.filter(row => [1, 2].some(index => row.Key.includes(idFor(index))));
  assert.deepEqual(await retainBackups({ call: store.call, bucket: env.BACKBLAZE_BUCKET, newBackupId: idFor(7) }),
    { completeSets: 5, deletedVersions: 8, retainedBackupIds: keep });
  assert.deepEqual(ops(store, 'delete-object').map(args => identity(arg(args, '--key'), arg(args, '--version-id'))).sort(), deleted.map(row => identity(row.Key, row.VersionId)).sort());
  assert.deepEqual(store.entries.filter(row => keep.some(id => row.Key.includes(id))), keepRows);
  assert.ok(store.objects.has(identity(BACKUP_PREFIX + 'operator-notes.txt', 'unrelated-version'))); await removedDownloads(store);
});

test('malformed/null/array, incomplete, unpaired and conflicting manifests stay preserved outside successful retention', async () => {
  const store = cloud(); for (let index = 1; index <= 6; index++) store.seed(index);
  const preserve = [];
  for (const [index, change] of [[11, { status: 'incomplete' }], [12, { sha256: 'invalid' }], [13, { bytes: 1 }], [14, { backupId: idFor(15) }]]) {
    const set = store.seed(index, change); preserve.push(set.archiveKey, set.manifestKey);
  }
  const missing = store.seed(16); store.entries.splice(store.entries.findIndex(row => row.Key === missing.archiveKey), 1); preserve.push(missing.manifestKey);
  const orphan = BACKUP_PREFIX + idFor(17) + '.dump'; store.object(orphan, 'unpaired', 'orphan-version'); preserve.push(orphan);
  for (const [index, content] of [[18, '{malformed'], [20, 'null'], [21, '[]']]) {
    const key = BACKUP_PREFIX + idFor(index) + '.dump.manifest.json'; store.object(key, content, 'malformed-' + index); preserve.push(key);
  }
  const conflict = store.seed(19); store.object(conflict.archiveKey, conflict.bytes, 'conflicting-archive');
  store.object(conflict.manifestKey, JSON.stringify({ ...conflict.manifest, archiveVersionId: 'conflicting-archive' }), 'conflicting-manifest');
  preserve.push(conflict.archiveKey, conflict.manifestKey);
  const before = store.entries.filter(row => preserve.includes(row.Key));
  const result = await retainBackups({ call: store.call, bucket: env.BACKBLAZE_BUCKET, newBackupId: idFor(6) });
  assert.equal(result.completeSets, 5); assert.equal(result.deletedVersions, 2);
  assert.deepEqual(store.entries.filter(row => preserve.includes(row.Key)), before);
  assert.ok(ops(store, 'delete-object').every(args => arg(args, '--key').includes(idFor(1))));
});

test('historical HEAD/download/size errors abort before all deletion and clean downloads', async () => {
  for (const mode of ['head-error', 'head-size', 'head-hash', 'head-version', 'get-error', 'get-size']) {
    const store = cloud({ intercept: (args, state) => {
      if (args[0] === 'head-object' && mode === 'head-error') throw new Error('historical HEAD unavailable');
      if (args[0] === 'get-object' && mode === 'get-error') throw new Error('historical download unavailable');
      if (args[0] === 'head-object' && mode.startsWith('head-')) {
        const stored = state.objects.get(identity(arg(args, '--key'), arg(args, '--version-id')));
        return JSON.stringify({ ContentLength: stored.bytes.length + (mode === 'head-size' ? 1 : 0),
          Metadata: { sha256: mode === 'head-hash' ? '0'.repeat(64) : digest(stored.bytes) }, VersionId: mode === 'head-version' ? 'foreign' : arg(args, '--version-id') });
      }
    }, transformGet: bytes => mode === 'get-size' ? Buffer.concat([bytes, Buffer.from(' ')]) : bytes });
    for (let index = 1; index <= 6; index++) store.seed(index);
    await assert.rejects(retainBackups({ call: store.call, bucket: env.BACKBLAZE_BUCKET, newBackupId: idFor(6) }), /unavailable|verification failed|size mismatch/);
    noDeletes(store); await removedDownloads(store);
  }
});

test('Object Lock refusal fails retention while leaving every newest backup protected', async () => {
  const store = cloud({ intercept: args => { if (args[0] === 'delete-object') throw new Error('Object Lock active'); } });
  for (let index = 1; index <= 6; index++) store.seed(index);
  const before = structuredClone(store.entries);
  await assert.rejects(retainBackups({ call: store.call, bucket: env.BACKBLAZE_BUCKET, newBackupId: idFor(6) }), /Object Lock\/key permissions/);
  assert.deepEqual(store.entries, before); assert.equal(ops(store, 'delete-object').length, 1);
  assert.ok(arg(ops(store, 'delete-object')[0], '--key').includes(idFor(1)));
});

test('post-delete verification detects undeleted versions or missing kept sets', async () => {
  for (const mode of ['ignored-delete', 'lost-keeper']) {
    let listings = 0;
    const store = cloud({ intercept: (args, state) => {
      if (mode === 'ignored-delete' && args[0] === 'delete-object') return '{}';
      if (args[0] === 'list-object-versions' && ++listings === 2 && mode === 'lost-keeper') {
        const index = state.entries.findIndex(row => row.Key.includes(idFor(6)) && row.Key.endsWith('.dump')); state.entries.splice(index, 1);
      }
    } });
    for (let index = 1; index <= 6; index++) store.seed(index);
    await assert.rejects(retainBackups({ call: store.call, bucket: env.BACKBLAZE_BUCKET, newBackupId: idFor(6) }), /Older backup versions remain|did not preserve/);
    assert.equal(ops(store, 'delete-object').length, 2);
  }
});

test('absent fresh completion or fresh timestamp outside newest five forbids deletion', async () => {
  for (const newBackupId of [idFor(11), idFor(1)]) {
    const store = cloud(); for (let index = 1; index <= 6; index++) store.seed(index);
    await assert.rejects(retainBackups({ call: store.call, bucket: env.BACKBLAZE_BUCKET, newBackupId }), /Fresh completed backup absent|outside newest five/);
    noDeletes(store);
  }
});
