import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { backblazeConfig, uploadBackups } from '../../scripts/backblaze-upload.mjs';
import { hashFile } from '../../scripts/backup-tools.mjs';

const env = { BACKBLAZE_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com', BACKBLAZE_REGION: 'us-west-004',
  BACKBLAZE_BUCKET: 'gym-backup-private', BACKBLAZE_KEY_ID: 'restricted-key-id', BACKBLAZE_APPLICATION_KEY: 'private-application-key',
  BACKBLAZE_CONDITIONAL_WRITE_VERIFIED: 'true' };

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'b2-upload-script-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ladies_gym_20261110T120000Z_12345678-1234-1234-1234-123456789abc.dump');
  await writeFile(file, 'PGDMP mock archive');
  await writeFile(`${file}.sha256`, `${await hashFile(file)}  ${path.basename(file)}\n`);
  await writeFile(`${file}.manifest.json`, '{"format":"postgresql-custom"}\n');
  return { dir, file };
}

function awsRunner({ publicBucket = false, invalidAcl = false, badHead = false, corruptedGet = false, rejectConditional = false } = {}) {
  const calls = [];
  const objects = new Map();
  const run = async (binary, args, childEnv) => {
    calls.push({ binary, args, env: childEnv });
    if (args[0] === '--list') return 'readable archive';
    assert.deepEqual(args.slice(0, 5), ['--endpoint-url', env.BACKBLAZE_ENDPOINT, '--region', env.BACKBLAZE_REGION, 's3api']);
    assert.equal(childEnv.AWS_ACCESS_KEY_ID, env.BACKBLAZE_KEY_ID);
    assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, env.BACKBLAZE_APPLICATION_KEY);
    assert.ok(args.every((arg) => !arg.includes(env.BACKBLAZE_APPLICATION_KEY)));
    const operation = args[5];
    const key = args[args.indexOf('--key') + 1];
    if (operation === 'get-bucket-acl') return JSON.stringify(invalidAcl ? {} : { Grants: [{ Grantee: publicBucket
      ? { Type: 'Group', URI: 'http://acs.amazonaws.com/groups/global/AllUsers' }
      : { Type: 'CanonicalUser', ID: 'bucket-owner' }, Permission: 'FULL_CONTROL' }] });
    if (operation === 'put-object') {
      assert.equal(args[args.indexOf('--if-none-match') + 1], '*');
      assert.ok(args.includes('--content-md5'));
      if (rejectConditional) throw new Error('conditional operation unsupported');
      assert.ok(!objects.has(key), 'same key must never be overwritten');
      const bytes = await readFile(args[args.indexOf('--body') + 1]);
      const sha256 = args[args.indexOf('--metadata') + 1].slice(7);
      objects.set(key, { bytes, sha256 });
      return '{}';
    }
    if (operation === 'head-object') {
      const object = objects.get(key);
      return JSON.stringify({ ContentLength: object.bytes.length + (badHead ? 1 : 0), Metadata: { sha256: object.sha256 } });
    }
    if (operation === 'get-object') {
      await writeFile(args.at(-1), corruptedGet ? 'changed in transit' : objects.get(key).bytes);
      return '{}';
    }
    throw new Error(`Unexpected operation ${operation}`);
  };
  return { run, calls, objects };
}

test('configuration fails closed for missing secrets, incorrect endpoint/region, credentials in URL and unverified conditional writes', () => {
  assert.equal(backblazeConfig(env).endpoint, env.BACKBLAZE_ENDPOINT);
  for (const changes of [
    { BACKBLAZE_APPLICATION_KEY: '' },
    { BACKBLAZE_REGION: 'eu-central-003' },
    { BACKBLAZE_ENDPOINT: 'http://s3.us-west-004.backblazeb2.com' },
    { BACKBLAZE_ENDPOINT: 'https://credential:secret@s3.us-west-004.backblazeb2.com' },
    { BACKBLAZE_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com:1234' },
    { BACKBLAZE_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com/other' },
    { BACKBLAZE_ENDPOINT: 'invalid' },
    { BACKBLAZE_BUCKET: 'invalid bucket' },
    { BACKBLAZE_CONDITIONAL_WRITE_VERIFIED: '' },
  ]) assert.throws(() => backblazeConfig({ ...env, ...changes }), /Missing|endpoint|bucket|conditional/);
});

test('private backup objects use conditional create, then HEAD and downloaded SHA-256, without any deletion', async (t) => {
  const { dir } = await fixture(t);
  const aws = awsRunner();
  const result = await uploadBackups(dir, { env, run: aws.run });
  assert.equal(result.length, 3);
  assert.equal(aws.objects.size, 3);
  assert.equal(aws.calls.filter(({ args }) => args[5] === 'head-object').length, 3);
  assert.equal(aws.calls.filter(({ args }) => args[5] === 'get-object').length, 3);
  assert.ok(aws.calls.every(({ args }) => !args.some((arg) => arg.includes('delete'))));
  assert.ok(!(await readdir(dir)).some((name) => name.endsWith('.uploaded-verification')));
  for (const object of result) assert.equal(object.sha256, await hashFile(path.join(dir, path.basename(object.key))));
});

test('public or unreadable ACL blocks all writes', async (t) => {
  const { dir } = await fixture(t);
  for (const config of [{ publicBucket: true }, { invalidAcl: true }]) {
    const aws = awsRunner(config);
    await assert.rejects(uploadBackups(dir, { env, run: aws.run }), /must be private/);
    assert.equal(aws.objects.size, 0);
  }
});

test('size mismatch, downloaded corruption, and unsupported conditional operation fail without weakening protection', async (t) => {
  const { dir } = await fixture(t);
  for (const config of [{ badHead: true }, { corruptedGet: true }, { rejectConditional: true }]) {
    const aws = awsRunner(config);
    await assert.rejects(uploadBackups(dir, { env, run: aws.run }), /size\/checksum|SHA-256|unsupported/);
    assert.ok(aws.calls.every(({ args }) => !args.some((arg) => arg.includes('delete'))));
    assert.ok(!(await readdir(dir)).some((name) => name.endsWith('.uploaded-verification')));
    assert.equal(aws.calls.filter(({ args }) => args[5] === 'put-object').length, 1, 'no unconditional retry');
  }
});

test('corrupted local dump or multiple dumps cannot upload', async (t) => {
  const { dir, file } = await fixture(t);
  await writeFile(file, 'changed');
  const aws = awsRunner();
  await assert.rejects(uploadBackups(dir, { env, run: aws.run }), /SHA-256/);
  assert.equal(aws.objects.size, 0);
  await writeFile(path.join(dir, 'ladies_gym_second_12345678-1234-1234-1234-123456789abd.dump'), 'second');
  await assert.rejects(uploadBackups(dir, { env, run: aws.run }), /exactly one/);
});
