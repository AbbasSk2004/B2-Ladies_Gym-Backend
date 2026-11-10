#!/usr/bin/env bash
#
# PostgreSQL restore for the Ladies Gym database.
#
#   ./scripts/db-restore.sh --file backups/ladies_gym_20261010T020000Z.dump \
#                           --target-url postgresql://gym:gym@127.0.0.1:5433/ladies_gym_rehearsal
#
#   ./scripts/db-restore.sh --file <dump> --target-url <url> --verify-only
#
# ─── THE GUARD ───────────────────────────────────────────────────────────────
#
# A restore DROPS AND RECREATES every object in the target database. This script
# therefore refuses to run against the database named by DATABASE_URL — the one
# the application is configured to use — unless `--allow-overwrite` is passed
# explicitly. The check is on the connection details, not on a name that looks
# like production, because "ladies_gym" is exactly what a production database is
# called.
#
# A rehearsal against a disposable database is what tells you a dump is usable.
# Practising on the live one tells you nothing you wanted to know.
#
# ─── WHAT IT DOES ────────────────────────────────────────────────────────────
#
#   --verify-only   list the archive's contents and stop. Changes nothing, and
#                   is safe to run against any dump at any time.
#   (default)       pg_restore --clean --if-exists into the target, then report
#                   the table count so a truncated dump is visible immediately.
#
set -Eeuo pipefail

log()  { printf '%s  %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >&2; }
fail() { log "ERROR: $*"; exit "${2:-1}"; }

usage() {
  cat >&2 <<'USAGE'
Usage: db-restore.sh --file <dump> (--target-url <url> | DB_HOST/DB_NAME/DB_USER/DB_PASSWORD)
                     [--verify-only] [--allow-overwrite] [--clean]

  --file             The .dump written by scripts/db-backup.sh.
  --target-url       Where to restore TO. Required unless the discrete DB_* target
                     variables are set. Must not be the application's DATABASE_URL.
  --verify-only      List the archive and exit. Restores nothing.
  --allow-overwrite  Permit restoring over the database named by DATABASE_URL.
                     Only for the deliberate case: replacing a broken live database.
  --clean            Also drop objects that exist in the target but not in the
                     dump. Off by default: --clean on the wrong target removes
                     tables the dump never knew about.
USAGE
  exit 1
}

# ── Arguments ────────────────────────────────────────────────────────────────

DUMP_FILE=""
TARGET_URL=""
VERIFY_ONLY=0
ALLOW_OVERWRITE=0
CLEAN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --file)            DUMP_FILE="${2:-}"; shift 2 ;;
    --target-url)      TARGET_URL="${2:-}"; shift 2 ;;
    --verify-only)     VERIFY_ONLY=1; shift ;;
    --allow-overwrite) ALLOW_OVERWRITE=1; shift ;;
    --clean)           CLEAN=1; shift ;;
    -h|--help)         usage ;;
    *)                 fail "Unknown argument: $1" ;;
  esac
done

[[ -n "$DUMP_FILE" ]] || usage

# ── Preconditions ────────────────────────────────────────────────────────────

command -v pg_restore >/dev/null 2>&1 || fail \
  "pg_restore was not found on PATH. Install the PostgreSQL client tools
         (Debian/Ubuntu: apt-get install postgresql-client)."

[[ -f "$DUMP_FILE" ]] || fail "No such dump: $DUMP_FILE"
[[ -s "$DUMP_FILE" ]] || fail "The dump is empty: $DUMP_FILE"

# Integrity, when the backup script's manifest travelled with the dump.
if [[ -f "${DUMP_FILE}.sha256" ]]; then
  # Older manifests contain additional metadata lines after the checksum.
  EXPECTED="$(head -n 1 "${DUMP_FILE}.sha256" | cut -d' ' -f1)"
  ACTUAL="$(sha256sum "$DUMP_FILE" | cut -d' ' -f1)"
  if [[ "$EXPECTED" != "$ACTUAL" ]]; then
    fail "Checksum mismatch. The file on disk is not the file that was written.
         Expected ${EXPECTED}
         Actual   ${ACTUAL}"
  fi
  log "Checksum verified against $(basename "${DUMP_FILE}.sha256")."
fi

if ! pg_restore --list "$DUMP_FILE" > /dev/null 2>&1; then
  fail "pg_restore cannot read this archive. It is not restorable."
fi

ENTRY_COUNT="$(pg_restore --list "$DUMP_FILE" | grep -c '^[0-9]' || true)"
log "Archive contains ${ENTRY_COUNT} object(s)."

if (( VERIFY_ONLY )); then
  log "--verify-only: the archive is readable and nothing was changed."
  exit 0
fi

# ── Resolve the target ───────────────────────────────────────────────────────

if [[ -n "$TARGET_URL" ]]; then
  _rest="${TARGET_URL#*://}"
  _creds="${_rest%%@*}"
  if [[ "$_creds" == "$_rest" ]]; then
    _hostpart="$_rest"; T_USER=""; T_PASSWORD=""
  else
    T_USER="${_creds%%:*}"; T_PASSWORD="${_creds#*:}"; _hostpart="${_rest#*@}"
  fi
  _hostpart="${_hostpart%%\?*}"
  T_NAME="${_hostpart#*/}"
  _host_port="${_hostpart%%/*}"
  T_HOST="${_host_port%%:*}"
  if [[ "$_host_port" == "$T_HOST" ]]; then T_PORT=5432; else T_PORT="${_host_port#*:}"; fi
else
  : "${DB_HOST:?Set --target-url, or DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD}"
  : "${DB_NAME:?Set --target-url, or DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD}"
  T_HOST="$DB_HOST"; T_PORT="${DB_PORT:-5432}"; T_NAME="$DB_NAME"
  T_USER="${DB_USER:-}"; T_PASSWORD="${DB_PASSWORD:-}"
fi

[[ -n "$T_HOST" && -n "$T_NAME" ]] || fail "The restore target could not be resolved."

# ── The guard ────────────────────────────────────────────────────────────────

if [[ -n "${DATABASE_URL:-}" ]]; then
  _app="${DATABASE_URL#*://}"; _app="${_app%%\?*}"
  _app_hostport="${_app#*@}"; _app_db="${_app_hostport#*/}"
  _app_hostport="${_app_hostport%%/*}"; _app_host="${_app_hostport%%:*}"
  _app_port=5432
  [[ "$_app_hostport" == *:* ]] && _app_port="${_app_hostport#*:}"

  if [[ "$T_NAME" == "$_app_db" && "$T_HOST" == "$_app_host" && "$T_PORT" == "$_app_port" ]]; then
    if (( ! ALLOW_OVERWRITE )); then
      fail "Refusing to restore over ${T_HOST}:${T_PORT}/${T_NAME} — that is the database
         DATABASE_URL points at, so it is the one the application is using.

         Restore into a disposable database to rehearse, for example:
           createdb -h ${T_HOST} -p ${T_PORT} -U ${T_USER:-<user>} ${T_NAME}_rehearsal
           $0 --file $DUMP_FILE --target-url postgresql://…/${T_NAME}_rehearsal

         Pass --allow-overwrite only when replacing the live database is the
         thing you actually intend to do, at a moment you have chosen."
    fi
    log "WARNING: restoring over the database DATABASE_URL points at, as instructed."
  fi
fi

# ── Restore ──────────────────────────────────────────────────────────────────

export PGHOST="$T_HOST" PGPORT="$T_PORT" PGDATABASE="$T_NAME"
[[ -n "$T_USER" ]] && export PGUSER="$T_USER"
[[ -n "$T_PASSWORD" ]] && export PGPASSWORD="$T_PASSWORD"

log "Restoring into ${T_NAME} on ${T_HOST}:${T_PORT} as ${T_USER:-<libpq default>}"

# --exit-on-error: without it pg_restore reports a count of ignored errors and
# exits 0, which reads as success. A restore that half-worked is not a restore.
#
# `--if-exists` is only valid alongside `--clean`, so it is added with it rather
# than unconditionally — pg_restore refuses the pair the other way round, which
# a rehearsal against a disposable database caught.
RESTORE_ARGS=( --no-owner --no-privileges --exit-on-error )
if (( CLEAN )); then
  RESTORE_ARGS+=( --clean --if-exists )
fi

if ! pg_restore "${RESTORE_ARGS[@]}" --dbname="$T_NAME" "$DUMP_FILE"; then
  fail "pg_restore failed. The target database is in an undefined state — restore
         again from the same dump, or drop and recreate it first." 2
fi

TABLES="$(psql --tuples-only --no-align -c \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'" 2>/dev/null || echo '?')"

log "Restore complete. public schema now holds ${TABLES} table(s)."
log "Next: point the application at this database and check GET /ready before trusting it."
