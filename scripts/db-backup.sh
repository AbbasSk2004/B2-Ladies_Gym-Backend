#!/usr/bin/env bash
# Existing entry point; the shared Node implementation safely parses libpq URLs,
# creates unique archives, verifies SHA-256, and never prunes previous backups.
set -Eeuo pipefail
exec node "$(dirname "$0")/db-backup.mjs"
