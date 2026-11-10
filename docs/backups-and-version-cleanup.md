# Backups and production version cleanup

The prepared workflows require a separately authorized application release. This engineering change does not upload production backups, configure secrets, change bucket lifecycle settings, or deploy the application.

## Backblaze setup and activation

Create a **private** Backblaze B2 bucket. Create an application key restricted to that bucket and the `postgres/` prefix, with the permissions needed to inspect the bucket ACL and write, list, and read backup objects. Do not use a master key. Do not grant deletion permissions to this backup key. If the bucket ACL cannot be inspected with that restricted key, adjust its read permissions rather than bypassing the private-bucket check.

Set the following GitHub Actions secrets before enabling a real upload:

| Secret | Purpose |
| --- | --- |
| `BACKUP_DATABASE_URL` | Dedicated PostgreSQL backup connection; read-only database role with access to all application tables/sequences. Retain the required SSL options. |
| `BACKBLAZE_ENDPOINT` | `https://s3.<region>.backblazeb2.com` from this bucket's S3 settings. |
| `BACKBLAZE_REGION` | The exact endpoint region, for example `us-west-004`. |
| `BACKBLAZE_BUCKET` | Private bucket name. |
| `BACKBLAZE_KEY_ID` | Bucket-restricted application key ID. |
| `BACKBLAZE_APPLICATION_KEY` | Corresponding application key. |

Set repository **variable** `BACKBLAZE_CONDITIONAL_WRITE_VERIFIED=true` only after a capability test with disposable objects in a separate private bucket proves that `put-object --if-none-match '*'` creates an absent key and rejects a second write to the same key without changing the original bytes. The official [Backblaze PutObject reference](https://www.backblaze.com/apidocs/s3-put-object) does not document `If-None-Match`; S3 compatibility alone does not prove this operation is supported. This preparation has not performed that cloud test. Until verification, configuration validation deliberately stops the workflow before it connects to PostgreSQL. If B2 rejects the header, keep the gate unset and select a separately reviewed create-only mechanism; do not silently retry without the condition. A pre-upload key existence check alone has a race and does not satisfy the create-only requirement.

The existing daily schedule stays **23:00 UTC**, which is 01:00 the following day in Beirut during winter and 02:00 during summer. This backup workflow is separate from business-task scheduling. GitHub can disable scheduled workflows after 60 days of inactivity in a public repository; monitor the workflow and re-enable it manually if necessary. The former automatic heartbeat commits were removed so backups cannot push repository changes.

The workflow pins Ubuntu 24.04 and installs PostgreSQL 18 client tools from the official PostgreSQL PGDG repository, rather than relying on Ubuntu's default PostgreSQL version. That client can dump older supported servers but cannot dump a server newer than 18. It also needs an AWS CLI version supporting `s3api put-object --if-none-match`. Ubuntu GitHub runners supply AWS CLI; the workflow checks the version and generated command schema for `IfNoneMatch` before connecting. The integration intentionally fails if an installed client or Backblaze endpoint lacks required operations. No fallback permits overwriting.

Each run creates a custom-format compressed archive with a UTC timestamp and random UUID. It validates the archive with `pg_restore --list` and writes SHA-256 and JSON integrity manifests. Uploads use conditional create (`If-None-Match: *`), Content-MD5, SHA-256 metadata, and unique names. Each of the three uploaded objects is checked using HEAD size/metadata, downloaded, and hashed again. A transport/permission/integrity failure fails the run without deleting old backups. Uploaded partial run objects are retained for operator review; runner temporary files are removed.

Configure retention in the **Backblaze bucket lifecycle UI** for the backup prefix, covering archives and manifests together. Select the retention window according to recovery requirements; review Object Lock if protected retention is required. The workflow never lists historical backups for pruning and never calls delete-object. Existing history is preserved until an explicitly configured bucket policy expires it.

Bucket privacy, restricted key permissions, B2 conditional PUT compatibility, a real upload, and restore of that real uploaded backup must be verified before coach handoff. Mock tests prove client safety behavior, not an unconfigured cloud account.

## Disposable local restore verification

Download the chosen archive and both manifests to a private directory. Confirm their corresponding object names before restoring. Use a **new empty database on localhost**, with a name starting `ladies_gym_restore_`; never reuse development, test-fixture, or production databases. The rehearsal script refuses remote hosts and nonempty destinations. Supply credentials through `RESTORE_DATABASE_URL` in the shell environment, keeping them out of argv and logs.

1. Create an empty database such as `ladies_gym_restore_20261110` on local PostgreSQL port 5433 using an authorized local administration connection.
2. Set `RESTORE_DATABASE_URL` to that disposable database using localhost. On Windows, set `PG_RESTORE_BIN` and `PSQL_BIN` to the installed executable paths if they are not on PATH.
3. Run `node scripts/db-restore-rehearsal.mjs <absolute archive path>`. The script verifies SHA-256, checks archive readability, requires an empty application schema, and restores into the explicitly selected database atomically with `--dbname --single-transaction --exit-on-error --no-owner --no-privileges`.
4. Inspect representative member/subscription/contact rows and schema constraints in the restored database. Compare counts with a separately captured authorized backup snapshot and run application readiness/business checks against this local target. Do not claim business-data verification from the table count alone.
5. Remove only the explicitly named disposable rehearsal database and temporary downloaded/local test artifacts after verification. Do not delete preserved production recovery archives.

`scripts/db-restore.sh` remains the explicit disaster-recovery utility. It is not used by automated backup or rehearsal workflows; deliberate live restore still requires separate operator authorization. Its checksum reader accepts historical manifests with metadata lines after the first checksum.

Prisma Postgres recovery archives can include the platform-managed `prisma_postgres` extension, which is unavailable on ordinary local PostgreSQL. For this specific portability limitation, opt in with `node scripts/db-restore-rehearsal.mjs <absolute archive path> --exclude-prisma-platform-extension`, or pass `{ excludePrismaPlatformExtension: true }` to `restoreRehearsal`. The default is `false`. The option creates a temporary `pg_restore --use-list` TOC that excludes only the exact `EXTENSION - prisma_postgres` and `COMMENT - EXTENSION prisma_postgres` entries. It preserves all application tables, rows, constraints and other extensions, including similarly named objects. The original archive and SHA-256 remain unchanged; excluded entries are returned/reported and the temporary TOC is removed on success or failure. Container tool adapters must copy the `--use-list` file into their container and rewrite that argument while the restore callback runs.

This portable rehearsal verifies recoverable application schema/data locally; it does not reproduce Prisma's hosted platform-extension features. Any other unavailable extension or SQL dependency still fails the atomic restore. Verify the restored source contract strictly and compare the original application rows before using the result as a migration recovery gate. A future production disaster restore should use the intact original archive in its compatible environment.

### Verification performed on November 10, 2026

`node --test test/scripts/*.test.mjs` passed **25 mock tests** for URL/SSL handling, unique archives, corruption and partial-file failures, restore guards/transaction arguments, exact platform-extension TOC filtering and cleanup, private ACLs, conditional upload refusal, downloaded checksums, cleanup scope/live/artifact protection, health JSON, and OIDC workspace checks. Both workflow files parsed successfully and the working diff passed whitespace validation.

A real local fixture rehearsal used the existing PostgreSQL 17.11 container and two newly named `ladies_gym_restore_*` scratch databases. A **3,443-byte** custom archive restored **two tables** with identical joined member/subscription rows, Arabic text and expiry dates. The restored schema retained **four primary/foreign/check constraints** and **five NOT NULL columns**; a second restore attempt correctly rejected the nonempty destination. Both scratch databases and all temporary dump/manifests were removed afterward. This proves the local archive/restore path on PostgreSQL 17; it does not prove PostgreSQL 18 runner installation, production data coverage, or Backblaze account behavior. A real uploaded production backup restore is still required before coach handoff.

The separately authorized production migration also passed a recovery rehearsal before its application at **15:34:56 UTC**. The retained custom archive is **248,990 bytes**, with SHA-256 `6b9b8c180cdde747544ea968947d3db5e426d76b27d914eb9c5dc3e62e010ebf`. Its disposable localhost restore recovered **41 tables**, including all **38 existing public application tables** and Prisma metadata. Exactly two hosted `prisma_postgres` extension TOC entries were excluded using the explicit portability option; the original archive and checksum remain intact. Strict source-contract verification passed, and all 38 application-table row counts and hashes matched the captured production snapshot. The subsequent 11-operation additive migration advanced the contract from `59cc31d362d4e14b975667f05539c3f0ecf496d891f57b40941e861a23ffc3c9` to `d322833f998b918f22db86b651855b3f414ed76e97ab60a31485e89e04b1edc2`, preserved those counts and hashes, left no pending migrations or unclaimed objects, and passed production `/health` and `/ready` checks. This validates the retained production archive's application-data recovery path; a Backblaze upload and restore of the uploaded object remain unverified.

## Production deployment cleanup

After a successful production deployment, the existing deployment workflow invokes `prisma-version-cleanup.mjs --apply`. The script uses the existing GitHub Actions OIDC permission and Prisma's documented GitHub OIDC token exchange (`prisma-cloud` audience), obtaining a short-lived credential in memory. It never stores or prints tokens.

It verifies workspace `lduo6jagorlymxj35etpbphq` and project `proj_oylx84p1wtsdq915hgeafuax`, resolves **main / production / api** dynamically, and checks the verified branch ID `br_awnjk9hs59ibfp8yoa5m4kx5` and service ID `cps_i5jw9r5pk7epxwpjejm1z2g6`. A replacement service/branch requires an explicit review of these pins. It requires the protected live version to be running and created after the current workflow's deployment-start timestamp. The installed unified CLI does not expose commit SHA, so the script uses this timestamp plus the serialized successful deployment context instead of inventing a commit field. Both `/health` and `/ready` must return successful JSON with `status: "ok"`; `/ready` must also report `database: true` before any stop.

Only non-live, running versions strictly older than the live version from that exact service are candidates. Before each stop the script resolves the service again, confirms its protected live ID is unchanged and still running/live, inspects candidate ownership/live state, and checks health. It skips candidates already stopped and resolves each stopped version again to verify its retained artifact is stopped/non-live. The CLI stop result itself can report `live: null`; that is accepted only with the subsequent authoritative version check. A live-ID change aborts remaining stops. Newer/in-progress builds, previews, other services, and databases are untouched. Stop preserves version build artifacts; delete is never called.

Deployment and cleanup share GitHub concurrency group `prisma-production-b2-api` with cancellation disabled. Future rollback/deployment workflows must use this same group. **Do not perform manual CLI/Console routing changes concurrently with cleanup.** Prisma's version-stop API does not expose an atomic compare-and-stop condition; rechecks cannot protect against an external operator changing routing between the final read and stop. Pause/finish cleanup before a manual rollback. This platform limitation is not hidden by the workflow lock.

Running the script without `--apply` previews candidate stops in the same authenticated main workflow context. The automatic cleanup script is prepared for a future release. The separately authorized one-time cleanup of six obsolete production versions is recorded in the main implementation report.

Rollback retains every older artifact. Use the documented Prisma service rollback operation for an explicitly chosen version under the shared production lock, verify health, and then inspect running versions. Avoid starting all old versions merely to make rollback available.
