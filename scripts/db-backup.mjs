import { createBackup } from './backup-tools.mjs';

try {
  const connection = process.env.BACKUP_DATABASE_URL || process.env.DATABASE_URL;
  if (!connection) throw new Error('BACKUP_DATABASE_URL must be supplied.');
  const result = await createBackup({ connection, directory: process.env.BACKUP_DIR || './backups' });
  console.log(`Validated ${result.file.split(/[\\/]/).at(-1)} (${result.metadata.bytes} bytes, SHA-256 ${result.metadata.sha256}).`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
