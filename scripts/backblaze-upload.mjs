import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashFile, runTool, validateBackup } from './backup-tools.mjs';

export function backblazeConfig(env) {
  const names = ['BACKBLAZE_ENDPOINT', 'BACKBLAZE_REGION', 'BACKBLAZE_BUCKET', 'BACKBLAZE_KEY_ID', 'BACKBLAZE_APPLICATION_KEY'];
  const missing = names.filter((name) => !env[name]?.trim());
  if (missing.length) throw new Error(`Missing configuration: ${missing.join(', ')}.`);
  let endpoint;
  try { endpoint = new URL(env.BACKBLAZE_ENDPOINT); } catch { throw new Error('Invalid Backblaze HTTPS S3 endpoint.'); }
  if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/' ||
      endpoint.hostname !== `s3.${env.BACKBLAZE_REGION}.backblazeb2.com`) {
    throw new Error('Backblaze endpoint must be the HTTPS S3 endpoint matching BACKBLAZE_REGION.');
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.BACKBLAZE_BUCKET)) throw new Error('Invalid Backblaze bucket name.');
  if (env.BACKBLAZE_CONDITIONAL_WRITE_VERIFIED !== 'true') throw new Error('Backblaze conditional writes must be verified in an isolated bucket before enabling production uploads.');
  return { endpoint: endpoint.origin, bucket: env.BACKBLAZE_BUCKET, env: { ...env,
    AWS_ACCESS_KEY_ID: env.BACKBLAZE_KEY_ID, AWS_SECRET_ACCESS_KEY: env.BACKBLAZE_APPLICATION_KEY,
    AWS_DEFAULT_REGION: env.BACKBLAZE_REGION, AWS_EC2_METADATA_DISABLED: 'true', AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' } };
}

export async function uploadBackups(directory, { env = process.env, run = runTool } = {}) {
  const config = backblazeConfig(env);
  const aws = env.AWS_BIN || 'aws';
  const call = (args) => run(aws, ['--endpoint-url', config.endpoint, '--region', env.BACKBLAZE_REGION, 's3api', ...args], config.env);
  const acl = JSON.parse(await call(['get-bucket-acl', '--bucket', config.bucket]));
  if (!Array.isArray(acl.Grants) || acl.Grants.length === 0 || acl.Grants.some(({ Grantee }) => !Grantee || Grantee.Type === 'Group' || Grantee.URI)) {
    throw new Error('The Backblaze backup bucket must be private.');
  }
  const dumps = (await readdir(directory)).filter((name) => /^ladies_gym_.*_[a-f0-9-]{36}\.dump$/.test(name));
  if (dumps.length !== 1) throw new Error('Upload directory must contain exactly one uniquely named dump.');
  const archive = path.resolve(directory, dumps[0]);
  await validateBackup(archive, { run, env });
  const uploaded = [];
  for (const file of [archive, `${archive}.sha256`, `${archive}.manifest.json`]) {
    const key = `postgres/${path.basename(file)}`;
    const bytes = (await stat(file)).size;
    const sha256 = await hashFile(file);
    const md5Hex = await hashFile(file, 'md5');
    const md5 = Buffer.from(md5Hex, 'hex').toString('base64');
    await call(['put-object', '--bucket', config.bucket, '--key', key, '--body', file,
      '--if-none-match', '*', '--content-md5', md5, '--metadata', `sha256=${sha256}`, '--no-cli-pager']);
    const head = JSON.parse(await call(['head-object', '--bucket', config.bucket, '--key', key]));
    if (head.ContentLength !== bytes || head.Metadata?.sha256 !== sha256) throw new Error('Uploaded object size/checksum metadata did not match.');
    // Metadata alone does not prove the bytes match: read the object back and hash it.
    const verifyFile = `${file}.uploaded-verification`;
    try {
      await call(['get-object', '--bucket', config.bucket, '--key', key, verifyFile]);
      if (await hashFile(verifyFile) !== sha256) throw new Error('Uploaded object SHA-256 verification failed.');
    } finally { await rm(verifyFile, { force: true }); }
    uploaded.push({ key, bytes, sha256 });
  }
  return uploaded;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const uploaded = await uploadBackups(process.env.BACKUP_DIR || './backups');
    console.log(`Verified ${uploaded.length} private Backblaze objects by size and downloaded SHA-256. Retention is managed by bucket lifecycle rules.`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
