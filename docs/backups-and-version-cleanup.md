# Backups and production version cleanup

The database backup workflow is independent of the application deployment workflow. It takes a read-only production dump, verifies the uploaded archive, and retains the five newest completed backup sets. Installing updated workflow files on `main` is a separate release action: the existing `Deploy to Prisma Compute` workflow also deploys on a push to `main` after its verification gate.

## Backblaze setup and activation

Reuse or create a dedicated **private** Backblaze B2 bucket for this database. Inspect the available account regions and use an appropriate EU region when available; copy the bucket's exact S3 endpoint from the console. Inspect lifecycle rules, hidden versions, and Object Lock before activation. A lifecycle rule must not expire any of the five retained sets, and Object Lock can prevent permanent pruning. Do not change unrelated buckets.

Create a dedicated application key restricted to that bucket and the `b2-ladies-gym/postgres/` filename prefix where supported. Grant `listFiles`, `readFiles`, `writeFiles`, and `deleteFiles`; deletion is needed only for permanent removal of older backup versions. The uploader also needs bucket-scoped `readBuckets` for its private ACL check, as documented in [Backblaze's S3 application-key capabilities](https://www.backblaze.com/docs/cloud-storage-s3-compatible-app-keys). Never use the master key or bypass the privacy check. Backblaze documents the [S3 permission mapping](https://www.backblaze.com/docs/cloud-storage-map-iam-policies-and-s3-acls-to-backblaze-b2-access-controls).

Set the following GitHub Actions secrets before enabling a real upload:

| Secret | Purpose |
| --- | --- |
| `BACKUP_DATABASE_URL` | Working direct PostgreSQL connection suitable for `pg_dump`, preferably an existing restricted read-only backup role with access to the required tables/sequences. Retain required SSL options; do not use an incompatible transaction-pooling connection. |
| `BACKBLAZE_ENDPOINT` | `https://s3.<region>.backblazeb2.com` from this bucket's S3 settings. |
| `BACKBLAZE_REGION` | The exact region from the selected bucket's S3 endpoint. |
| `BACKBLAZE_BUCKET` | Private bucket name. |
| `BACKBLAZE_KEY_ID` | Dedicated bucket/prefix-restricted application key ID. |
| `BACKBLAZE_APPLICATION_KEY` | Corresponding application key. |

These are **repository secrets** for `AbbasSk2004/B2-Ladies_Gym-Backend`: the backup job does not select a GitHub environment. Add them under **Settings → Secrets and variables → Actions → New repository secret**, or transfer protected local values directly with `gh secret set` through stdin. Never put secret values in chat, command arguments, console output, artifacts, or source control. A dedicated database backup role can be reused; creating a production role or changing privileges requires an explicit review of the needed permissions.

The uploader uses a UTC timestamp plus a random UUID for each immutable archive key and serializes workflow runs. It does not reuse a backup ID or overwrite a known object. Conditional PUT support is not required, and the obsolete conditional-write repository variable is no longer read.

## Daily schedule and runtime

`.github/workflows/db-backup.yaml` has only `schedule` and `workflow_dispatch` triggers:

```yaml
on:
  schedule:
    - cron: '7 2 * * *'
      timezone: 'Asia/Beirut'
  workflow_dispatch:
```

This requests a backup every day at **02:07 Lebanon local time**, including daylight-saving changes. GitHub added IANA timezone support on [March 19, 2026](https://github.blog/changelog/2026-03-19-github-actions-late-march-2026-updates/), and the current [workflow syntax reference](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onschedule) documents the sibling `timezone` field. If a schedule falls in a skipped spring-forward hour, GitHub advances it to the next valid time.

The repository was verified as **private**, with **`main` as the default branch**. Scheduled runs use the latest default-branch code, and the workflow file must exist there. The documented 60-day inactivity disabling rule applies to **public** repositories; this private repository does not need periodic pushes or heartbeat commits to avoid that rule. Verify the workflow is enabled before activation. GitHub can delay or drop scheduled runs under load; minute 07 reduces top-of-hour contention but does not guarantee an exact start. Failure notifications go to the last cron editor according to their GitHub notification settings. See [GitHub's schedule event documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).

Use **Actions → PostgreSQL backup to Backblaze B2 → Run workflow**, selecting `main`, for a manual backup. A failed run exits nonzero and leaves the daily schedule configured; correct the failing configuration or service issue, then rerun manually. The backup schedule does not activate birthday or membership automation tasks.

The job uses **Node.js 24**, Ubuntu 24.04, and **PostgreSQL 17** client tools from the official PGDG repository to match the verified production server major version. It checks the AWS CLI is present. `contents: read` is the only GitHub token permission. Scheduled and manual runs share concurrency group `b2-ladies-gym-daily-backup`, with cancellation disabled and a 30-minute job limit.

## Archive verification and completion

Each run checks all six required secrets before connecting to the database. `node scripts/db-backup.mjs` creates a compressed PostgreSQL custom-format archive, validates it with `pg_restore --list`, and records the server version, dump client version, byte size, and SHA-256. The production dump is read-only and performs no migration or cleanup.

`node scripts/backblaze-upload.mjs` uploads into the fixed `b2-ladies-gym/postgres/` prefix. A completed cloud backup set has two objects:

- The uniquely named `.dump` archive.
- Its `.dump.manifest.json` completion manifest.

The archive is uploaded over HTTPS, checked using HEAD size/checksum metadata, downloaded, and hashed again. Only after that succeeds is the completion manifest uploaded and verified. It records `schemaVersion: 1`, `status: "complete"`, `backupId`, `createdAt`, `postgresVersion`, `pgDumpVersion`, `bytes`, `sha256`, `archiveKey`, and `archiveVersionId`. The local checksum sidecar is retained for local restore tooling but is not a third cloud object.

The uploader writes sanitized backup ID, size, SHA-256, and retention results to `GITHUB_STEP_SUMMARY`. Errors omit credentials. The workflow's `always()` cleanup verifies the exact runner-temporary backup directory before removing local files. Partial or unverified cloud objects do not become successful backup sets.

## Retain the five newest verified sets

Retention starts only after the new archive and completion manifest are fully verified. The uploader lists every object version under the fixed backup prefix using [Backblaze S3 List Object Versions](https://www.backblaze.com/apidocs/s3-list-object-versions), following both key and version pagination markers. It validates completion manifests and their referenced archives before sorting complete sets by their validated creation timestamps. Missing or invalid pairs do not count toward the five retained sets. If fewer than five valid sets exist, all are retained.

For each older completed set, retention permanently deletes every version of both its archive and manifest by explicit `versionId`, then lists again to verify that old versions are gone and the retained complete sets remain. Backblaze's [Delete Object reference](https://www.backblaze.com/apidocs/s3-delete-object) confirms that deletion without `versionId` only creates a delete marker; it does not free the old version's storage.

Dump, archive validation, upload, HEAD, download, checksum, or manifest failures do not start retention. An incomplete or failed initial version listing stops all deletion. Unrelated keys, incomplete sets, and the five newest complete sets are preserved. Deletion errors or Object Lock limitations fail the retention step and report the limitation while keeping the protected backups. Simple age-based lifecycle rules and "keep only the last version" are not the five-set policy.

Bucket privacy, restricted key permissions, a real production upload, and restore of the downloaded uploaded archive must be verified before calling the cloud backup recoverable. Mock tests establish client behavior; they do not establish account access or production recoverability.

## Disposable local restore verification

Download the chosen archive and its completion manifest to a private directory, selecting the explicit `archiveVersionId` from that manifest. Validate the complete set, corresponding object keys, byte size, and downloaded SHA-256. Write the local `<archive>.sha256` sidecar from the validated manifest checksum for the existing rehearsal tool. Use a **new empty PostgreSQL 17 database on localhost**, with a name starting `ladies_gym_restore_`; never reuse development, test-fixture, or production databases. The rehearsal script refuses remote hosts and nonempty destinations. Supply credentials through `RESTORE_DATABASE_URL` in the shell environment, keeping them out of argv and logs.

1. Create an empty database such as `ladies_gym_restore_20261110` on local PostgreSQL port 5433 using an authorized local administration connection.
2. Set `RESTORE_DATABASE_URL` to that disposable database using localhost. On Windows, set `PG_RESTORE_BIN` and `PSQL_BIN` to the installed executable paths if they are not on PATH.
3. Run `node scripts/db-restore-rehearsal.mjs <absolute archive path>`. The script verifies SHA-256, checks archive readability, requires an empty application schema, and restores into the explicitly selected database atomically with `--dbname --single-transaction --exit-on-error --no-owner --no-privileges`.
4. Inspect representative member/subscription/contact rows and schema constraints in the restored database. Compare counts with a separately captured authorized backup snapshot and run application readiness/business checks against this local target. Do not claim business-data verification from the table count alone.
5. Remove only the explicitly named disposable rehearsal database and temporary downloaded/local test artifacts after verification. Do not delete preserved production recovery archives.

`scripts/db-restore.sh` remains the explicit disaster-recovery utility. It is not used by automated backup or rehearsal workflows; deliberate live restore still requires separate operator authorization. Its checksum reader accepts historical manifests with metadata lines after the first checksum.

Prisma Postgres recovery archives can include the platform-managed `prisma_postgres` extension, which is unavailable on ordinary local PostgreSQL. For this specific portability limitation, opt in with `node scripts/db-restore-rehearsal.mjs <absolute archive path> --exclude-prisma-platform-extension`, or pass `{ excludePrismaPlatformExtension: true }` to `restoreRehearsal`. The default is `false`. The option creates a temporary `pg_restore --use-list` TOC that excludes only the exact `EXTENSION - prisma_postgres` and `COMMENT - EXTENSION prisma_postgres` entries. It preserves all application tables, rows, constraints and other extensions, including similarly named objects. The original archive and SHA-256 remain unchanged; excluded entries are returned/reported and the temporary TOC is removed on success or failure. Container tool adapters must copy the `--use-list` file into their container and rewrite that argument while the restore callback runs.

This portable rehearsal verifies recoverable application schema/data locally; it does not reproduce Prisma's hosted platform-extension features. Any other unavailable extension or SQL dependency still fails the atomic restore. Verify the restored source contract strictly and compare the original application rows before using the result as a migration recovery gate. A future production disaster restore should use the intact original archive in its compatible environment.

### Current production verification on November 10, 2026

The dedicated `ladies-gym-db-backups` bucket was created in the authenticated account's **us-east-005** region, with endpoint `https://s3.us-east-005.backblazeb2.com`. The console confirmed **Private**, encryption **Enabled**, lifecycle **Keep all versions**, and Object Lock **Disabled**. The creation dialog offered no region selector. The existing `my-store-db-backups` bucket was left untouched.

The approved `ladies-gym-github-backups` key is restricted to this bucket and `b2-ladies-gym/postgres/`, without expiration. The console's **Read and Write** preset includes required file permissions and bucket reads, plus additional bucket configuration permissions. It is not an exact five-capability API key; a narrower key would require Backblaze's native API with an existing credential authorized to create keys. No master key was generated or rotated. All six repository secrets were added and confirmed. At the user's request, the values are also in ignored local `backups/backblaze-credentials-2026-11-10.txt` for Notepad.

The old default-branch workflow failed before creating jobs: run #33 identified `runner.temp` in job-level `env` as invalid. The corrected workflow sets `BACKUP_DIR` through `$RUNNER_TEMP` and `$GITHUB_ENV` in a step, and passed local YAML, shell, JavaScript, and context review. It has not been pushed or dispatched on GitHub. A push to `main` also invokes production deployment, so installation remains a separate release action.

The current scripts passed **40 mocked script tests**. The real server is **PostgreSQL 17.2**; matching **17.11** clients created backup `ladies_gym_20261110T173406352Z_94b8fe50-cab7-4a80-a365-bd8e37610fbe`: **273,407 bytes**, SHA-256 `0f62a74d6577583d3fc5c4ab25d972d60e695a6815d8df9121f3de184e99f9a1`. Both archive and completion manifest passed version-specific HEAD and downloaded-hash verification.

A separate fresh download restored all **42 tables**: 39 public tables plus three Prisma metadata tables. Every table's count and canonical row hash matched the read-only exported production snapshot held during `pg_dump`. Public constraints matched: **44 checks, 46 foreign keys, 39 primary keys, and six unique constraints**. Joined member/user/subscription data matched, and strict Prisma verification confirmed the restored physical schema and current contract marker. Only the hosted `prisma_postgres` extension and its comment were omitted. The disposable localhost database, download, and temporary TOC were removed.

Real retention found **one complete set**, retained it, and deleted **zero versions**, as required below five. Paginated mocks verified deletion of all older archive/manifest versions and markers while retaining the newest five. No older real gym backups existed to prune. The intact archive and private proof files remain under ignored `backups/ci-backup-verification-2026-11-10/`. These current scripts ran locally with protected credentials; this was not a GitHub dispatch.

### Historical verification performed earlier on November 10, 2026

Before the rolling-five retention change, `node --test test/scripts/*.test.mjs` passed **25 mock tests** for URL/SSL handling, unique archives, corruption and partial-file failures, restore guards/transaction arguments, exact platform-extension TOC filtering and cleanup, private ACLs, the former conditional-upload gate, downloaded checksums, cleanup scope/live/artifact protection, health JSON, and OIDC workspace checks. Both workflow files parsed successfully and the working diff passed whitespace validation. These historical results do not validate the current retention implementation.

A real local fixture rehearsal used the existing PostgreSQL 17.11 container and two newly named `ladies_gym_restore_*` scratch databases. A **3,443-byte** custom archive restored **two tables** with identical joined member/subscription rows, Arabic text and expiry dates. The restored schema retained **four primary/foreign/check constraints** and **five NOT NULL columns**; a second restore attempt correctly rejected the nonempty destination. Both scratch databases and all temporary dump/manifests were removed afterward. This proves the local archive/restore path on PostgreSQL 17; it does not prove the runner installation, production data coverage, or Backblaze account behavior. A real uploaded production backup restore is still required before coach handoff.

The separately authorized production migration also passed a recovery rehearsal before its application at **15:34:56 UTC**. The retained custom archive is **248,990 bytes**, with SHA-256 `6b9b8c180cdde747544ea968947d3db5e426d76b27d914eb9c5dc3e62e010ebf`. Its disposable localhost restore recovered **41 tables**, including all **38 existing public application tables** and Prisma metadata. Exactly two hosted `prisma_postgres` extension TOC entries were excluded using the explicit portability option; the original archive and checksum remain intact. Strict source-contract verification passed, and all 38 application-table row counts and hashes matched the captured production snapshot. The subsequent 11-operation additive migration advanced the contract from `59cc31d362d4e14b975667f05539c3f0ecf496d891f57b40941e861a23ffc3c9` to `d322833f998b918f22db86b651855b3f414ed76e97ab60a31485e89e04b1edc2`, preserved those counts and hashes, left no pending migrations or unclaimed objects, and passed production `/health` and `/ready` checks. This validates the retained production archive's application-data recovery path; a Backblaze upload and restore of the uploaded object remain unverified.

## Production deployment cleanup

After a successful production deployment, the existing deployment workflow invokes `prisma-version-cleanup.mjs --apply`. The script uses the existing GitHub Actions OIDC permission and Prisma's documented GitHub OIDC token exchange (`prisma-cloud` audience), obtaining a short-lived credential in memory. It never stores or prints tokens.

The exchange requests a ten-minute lifetime and validates the pinned `workspaceId` and a nonempty string `value`. Its `type` metadata is a general string in Prisma's API schema; requiring the literal `serviceToken` incorrectly rejected the successful deployment's integration credential in workflow run #46. Like the deploy action, cleanup passes the token through `PRISMA_SERVICE_TOKEN` and the workspace through `PRISMA_WORKSPACE_ID`, then independently verifies authentication with `auth whoami`. No permanent GitHub secret or Compute environment variable is needed for this correction. The workflow runs cleanup only when the action reports `outcome: succeeded`, and records deployment and cleanup outcomes separately even when cleanup fails.

Prisma represents this same workspace as `wksp_lduo6jagorlymxj35etpbphq` in management API responses and `lduo6jagorlymxj35etpbphq` in token claims/local bindings. The installed CLI's workspace-ID comparison explicitly accounts for this `wksp_` prefix. Run #47 exposed the remaining direct comparison against the bare ID. Cleanup now accepts exactly these two pinned forms at both authentication checks and supplies the prefixed management API ID to `PRISMA_WORKSPACE_ID`. Other workspace IDs, unknown/doubled prefixes, and unverified credentials still fail before any version stop.

The November 10 read-only production preview completed at **18:55:28 UTC**, verified the exact target and health/readiness, protected live version `cpv_mmkk4apg5g0io8ebcfxltrwm`, and identified one older running candidate without stopping anything. An initial identity lookup was inconclusive before a subsequent confirmation succeeded. The installed CLI limits this remote lookup to three seconds, so cleanup retries one inconclusive lookup only for an authenticated credential already matching the pinned workspace. A second unverified response, wrong workspace, or signed-out identity still aborts before version commands. This preview used the existing local Prisma session; the GitHub-run OIDC exchange must still be confirmed after publishing the correction.

It verifies workspace `lduo6jagorlymxj35etpbphq` and project `proj_oylx84p1wtsdq915hgeafuax`, resolves **main / production / api** dynamically, and checks the verified branch ID `br_awnjk9hs59ibfp8yoa5m4kx5` and service ID `cps_i5jw9r5pk7epxwpjejm1z2g6`. A replacement service/branch requires an explicit review of these pins. The protected live version must be running/live with a valid creation time. Both `/health` and `/ready` must return successful JSON with `status: "ok"`; `/ready` must also report `database: true` before any stop.

Cleanup verifies current-run version provenance through `GET /v1/builds/{buildId}`, using the same in-memory OIDC credential. The workflow passes the action's `build-id` output as `DEPLOYMENT_BUILD_ID`; the commit comes from `GITHUB_SHA`. The build must have the exact ID, source `ci`, state `succeeded`, current commit, pinned project and branch name `main`. Its resource list must record the exact live version ID as a `deployment` that this build `created` or `acted_on`. `branchId` and `externalLogUrl` are nullable API fields; when present they must match the pinned branch and current GitHub run (plain run URL or the current `/attempts/<attempt>` URL). Branch ownership is independently checked through the authenticated CLI. Missing or mismatched build evidence fails cleanup before any stop; there is no timestamp fallback or permanent credential.

Run #48 exposed why version creation time cannot prove a fresh deployment: Composer reuses its saved deployment for unchanged artifacts and replays promotion. The real successful build `bld_jugy1j0i8l6cyn7etozlxevt` at commit `7f9becba35994697bcac04da85cb75667bc46c39` recorded `acted_on` for live version `cpv_mmkk4apg5g0io8ebcfxltrwm` at **19:08:54 UTC**, although that version was created at **18:23:24 UTC**. Its build `branchId` and `externalLogUrl` were null. Checking the exact build/resource relationship accepts this legitimate reused-version deployment while rejecting an unrelated live version. Version creation times now serve only to select candidates strictly older than the protected live version.

The corrected script completed a real read-only preview against that build and production service at **20:19:00 UTC on November 10**. It passed build provenance, pinned scope, health/readiness, candidate inspection and final live-version checks, identified one older running candidate, and stopped/deleted zero versions. The 19 focused mock tests cover fresh/reused versions, failed/missing/mismatched build records, nullable metadata, both GitHub URL forms, authenticated API failure handling, and all existing cleanup safeguards. Workflow YAML, the build-ID output handoff, 19 Bash blocks and JavaScript syntax passed. This local preview used the existing Prisma workspace session; the corrected workflow still requires publication and a fresh GitHub run. No database, Compute environment, commit or push changes were made during this verification.

Only non-live, running versions strictly older than the live version from that exact service are candidates. Before each stop the script resolves the service again, confirms its protected live ID is unchanged and still running/live, inspects candidate ownership/live state, and checks health. It skips candidates already stopped and resolves each stopped version again to verify its retained artifact is stopped/non-live. The CLI stop result itself can report `live: null`; that is accepted only with the subsequent authoritative version check. A live-ID change aborts remaining stops. Newer/in-progress builds, previews, other services, and databases are untouched. Stop preserves version build artifacts; delete is never called.

Deployment and cleanup share GitHub concurrency group `prisma-production-b2-api` with cancellation disabled. Future rollback/deployment workflows must use this same group. **Do not perform manual CLI/Console routing changes concurrently with cleanup.** Prisma's version-stop API does not expose an atomic compare-and-stop condition; rechecks cannot protect against an external operator changing routing between the final read and stop. Pause/finish cleanup before a manual rollback. This platform limitation is not hidden by the workflow lock.

Running the script without `--apply` previews candidate stops in the same authenticated main workflow context. The automatic cleanup script is prepared for a future release. The separately authorized one-time cleanup of six obsolete production versions is recorded in the main implementation report.

Rollback retains every older artifact. Use the documented Prisma service rollback operation for an explicitly chosen version under the shared production lock, verify health, and then inspect running versions. Avoid starting all old versions merely to make rollback available.
