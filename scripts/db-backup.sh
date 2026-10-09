#!/usr/bin/env bash
#
# PostgreSQL backup for the Ladies Gym database.
#
#   ./scripts/db-backup.sh                      # writes ./backups/<timestamp>.dump
#   BACKUP_DIR=/var/backups/gym ./scripts/db-backup.sh
#
# ─── WHAT IT WRITES ──────────────────────────────────────────────────────────
#
# One custom-format dump (`pg_dump -Fc`), which is what `pg_restore` expects and
# what a selective restore needs. Not plain SQL: a plain dump cannot be restored
# table-by-table, cannot be parallelised, and is compressed less well.
#
# The file is verified before the script reports success — the archive must be
# listed successfully by `pg_restore --list`. A dump that was truncated by a full
# disk, or that failed halfway with its exit code swallowed by a pipe, is the
# failure mode that matters most: it looks like a backup, and it is discovered
# only when it is needed.
#
# ─── CONNECTION ──────────────────────────────────────────────────────────────
#
# Either DATABASE_URL (parsed here), or the discrete PG-style variables:
#
#   DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD
#
# The password is passed to libpq through PGPASSWORD and never on the command
# line, so it does not appear in `ps` output on a shared host.
#
# ─── EXIT CODES ──────────────────────────────────────────────────────────────
#
#   0  backup written and verified
#   1  a precondition failed (missing tool, missing configuration)
#   2  pg_dump ran and failed, or the archive did not verify
#
set -Eeuo pipefail

log()  { printf '%s  %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >&2; }
fail() { log "ERROR: $*"; exit "${2:-1}"; }

# ── Configuration ────────────────────────────────────────────────────────────

BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_PREFIX="${BACKUP_PREFIX:-ladies_gym}"
# How many dumps to keep locally. The long-term copies belong in object storage;
# this is only a guard against a full disk on the host that runs the backup.
BACKUP_KEEP="${BACKUP_KEEP:-10}"

# ── Preconditions ────────────────────────────────────────────────────────────

command -v pg_dump >/dev/null 2>&1 || fail \
  "pg_dump was not found on PATH. Install the PostgreSQL client tools
         (Debian/Ubuntu: apt-get install postgresql-client) or set PATH so the
         version matching the server is first."

PG_DUMP_MAJOR="$(pg_dump --version | sed -n 's/.* \([0-9][0-9]*\)\..*/\1/p')"

# ── Resolve the connection, keeping the password out of argv ─────────────────

if [[ -n "${DB_HOST:-}" || -n "${DB_NAME:-}" ]]; then
  : "${DB_HOST:?DB_HOST must be set when the discrete variables are used}"
  : "${DB_NAME:?DB_NAME must be set when the discrete variables are used}"
  : "${DB_USER:?DB_USER must be set when the discrete variables are used}"
  : "${DB_PASSWORD:?DB_PASSWORD must be set when the discrete variables are used}"
  DB_PORT="${DB_PORT:-5432}"
elif [[ -n "${DATABASE_URL:-}" ]]; then
  # postgresql://USER:PASSWORD@HOST:PORT/DBNAME?schema=public
  _rest="${DATABASE_URL#*://}"
  _creds="${_rest%%@*}"
  if [[ "$_creds" == "$_rest" ]]; then
    # No credentials in the URL — libpq will fall back to .pgpass / peer auth.
    _hostpart="$_rest"
    DB_USER=""
    DB_PASSWORD=""
  else
    DB_USER="${_creds%%:*}"
    if [[ "$_creds" == "$DB_USER" ]]; then DB_PASSWORD=""; else DB_PASSWORD="${_creds#*:}"; fi
    _hostpart="${_rest#*@}"
  fi
  _hostpart="${_hostpart%%\?*}"          # drop ?schema=public
  DB_NAME="${_hostpart#*/}"
  _host_port="${_hostpart%%/*}"
  DB_HOST="${_host_port%%:*}"
  if [[ "$_host_port" == "$DB_HOST" ]]; then DB_PORT=5432; else DB_PORT="${_host_port#*:}"; fi

  [[ -n "$DB_HOST" && -n "$DB_NAME" ]] || fail \
    "DATABASE_URL could not be parsed as postgresql://user:password@host:port/database.
         Set the discrete DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD variables instead."
else
  fail "No database configured. Set DATABASE_URL, or DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD."
fi

export PGHOST="$DB_HOST" PGPORT="$DB_PORT" PGDATABASE="$DB_NAME"
[[ -n "${DB_USER:-}" ]] && export PGUSER="$DB_USER"
[[ -n "${DB_PASSWORD:-}" ]] && export PGPASSWORD="$DB_PASSWORD"

# ── Paths ────────────────────────────────────────────────────────────────────

mkdir -p "$BACKUP_DIR" || fail "Could not create the backup directory $BACKUP_DIR."

STAMP="$(date -u '+%Y%m%dT%H%M%SZ')"
TARGET="${BACKUP_DIR}/${BACKUP_PREFIX}_${STAMP}.dump"
# Written to a temporary name and renamed only once it has verified, so a
# half-written file is never mistaken for a usable backup by retention or by
# whatever ships these to object storage.
PARTIAL="${TARGET}.partial"

cleanup() { [[ -f "$PARTIAL" ]] && rm -f "$PARTIAL"; }
trap cleanup EXIT

# ── Dump ─────────────────────────────────────────────────────────────────────

log "Backing up ${DB_NAME} on ${DB_HOST}:${DB_PORT} as ${DB_USER:-<libpq default>}"
log "pg_dump client major version: ${PG_DUMP_MAJOR:-unknown}"

# --no-owner / --no-privileges: the roles that own the objects on the source
# server do not necessarily exist on the machine that will restore it, and a
# restore that fails on a missing role is a restore that fails at 3am.
if ! pg_dump \
      --format=custom \
      --compress=9 \
      --no-owner \
      --no-privileges \
      --file="$PARTIAL"; then
  fail "pg_dump failed. Nothing was written; the previous backups are untouched." 2
fi

# ── Verify ───────────────────────────────────────────────────────────────────

[[ -s "$PARTIAL" ]] || fail "pg_dump produced an empty file." 2

if ! pg_restore --list "$PARTIAL" > /dev/null 2>&1; then
  fail "The archive could not be read back by pg_restore. Treating the backup as
         failed — a corrupt dump that reports success is worse than no dump." 2
fi

mv "$PARTIAL" "$TARGET"
trap - EXIT

SIZE_BYTES="$(wc -c < "$TARGET" | tr -d ' ')"
CHECKSUM="$(sha256sum "$TARGET" | cut -d' ' -f1)"

# The manifest is what an object-storage upload and a restore both read: it
# records which database the dump came from and which client wrote it, so a
# restore years later does not have to guess whether the version matches.
cat > "${TARGET}.sha256" <<EOF
${CHECKSUM}  $(basename "$TARGET")
database=${DB_NAME}
host=${DB_HOST}
server_port=${DB_PORT}
pg_dump_version=$(pg_dump --version)
created_at=${STAMP}
EOF

log "Wrote $(basename "$TARGET") (${SIZE_BYTES} bytes, sha256 ${CHECKSUM:0:16}…)"

# ── Local retention ──────────────────────────────────────────────────────────

if [[ "$BACKUP_KEEP" =~ ^[0-9]+$ ]] && (( BACKUP_KEEP > 0 )); then
  # Newest first, drop everything past the keep count. `-print0`/`read -d ''`
  # so a path with a space cannot delete the wrong file.
  mapfile -d '' OLD < <(
    find "$BACKUP_DIR" -maxdepth 1 -type f \
      \( -name "${BACKUP_PREFIX}_*.dump" -o -name "${BACKUP_PREFIX}_*.dump.sha256" \) \
      -printf '%T@ %p\0' | sort -z -k1,1nr | tail -z -n "+$(( BACKUP_KEEP * 2 + 1 ))" | cut -z -d' ' -f2-
  )
  for path in "${OLD[@]:-}"; do
    [[ -n "$path" ]] || continue
    log "Pruning $(basename "$path") (older than the newest ${BACKUP_KEEP})"
    rm -f "$path"
  done
fi

log "Backup complete."
