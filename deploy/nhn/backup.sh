#!/usr/bin/env bash
# Nightly backup for self-hosted Supabase on one VM. Run as root from cron on the VM:
#   /opt/dtsync/backup.sh --project-dir /home/ubuntu/supabase-project --dest /var/backups/dtsync --keep-days 14
#
# Produces <dest>/<UTC timestamp>/ with:
#   db.sql.gz           logical dump of every database and role
#   storage.tar.gz      the Storage volume (encrypted file objects)
#   pgsodium_root.key   key for Vault secrets (omitted with a warning if unreadable)
#   SHA256SUMS
# Exits non-zero if any part fails, and removes the incomplete directory. Prints no
# secret. The dump contains password hashes and session tokens, and the key file is
# a secret: the destination is created readable by root only.
#
# Names taken from the Supabase self-hosting docs: container `supabase-db`,
# `pg_dumpall -h localhost -U supabase_admin`, data in ./volumes/db/data, files in
# ./volumes/storage, key at /etc/postgresql-custom/pgsodium_root.key on the
# `db-config` volume. If your install differs, pass --db-container / --storage-dir.
#
# A backup on the same disk does not survive losing the disk. Copy each finished
# directory off the machine. NHN Cloud Object Storage speaks the S3 API, so a tool
# such as the AWS CLI can upload with `--endpoint-url` set to the region endpoint;
# the exact command and credential setup are NOT verified here (see DOCS/NHN.md).
# Never executed by the author of this file. Do a restore drill before relying on it.
set -euo pipefail
umask 077

PROJECT_DIR=""
DEST=""
KEEP_DAYS=14
DB_CONTAINER="supabase-db"
STORAGE_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --project-dir) PROJECT_DIR="${2:?}"; shift 2 ;;
    --dest) DEST="${2:?}"; shift 2 ;;
    --keep-days) KEEP_DAYS="${2:?}"; shift 2 ;;
    --db-container) DB_CONTAINER="${2:?}"; shift 2 ;;
    --storage-dir) STORAGE_DIR="${2:?}"; shift 2 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ -n "$PROJECT_DIR" ] || { echo "--project-dir is required (the directory holding docker-compose.yml)" >&2; exit 2; }
[ -n "$DEST" ] || { echo "--dest is required" >&2; exit 2; }
case "$KEEP_DAYS" in ''|*[!0-9]*) echo "--keep-days must be a whole number" >&2; exit 2 ;; esac
[ "$KEEP_DAYS" -ge 1 ] || { echo "--keep-days must be at least 1" >&2; exit 2; }
[ -f "$PROJECT_DIR/docker-compose.yml" ] || { echo "no docker-compose.yml in $PROJECT_DIR" >&2; exit 1; }
STORAGE_DIR="${STORAGE_DIR:-$PROJECT_DIR/volumes/storage}"
[ -d "$STORAGE_DIR" ] || { echo "storage directory not found: $STORAGE_DIR" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || { echo "run as root: the storage files are not readable otherwise" >&2; exit 1; }
docker inspect --format '{{.State.Running}}' "$DB_CONTAINER" 2>/dev/null | grep -qx true \
  || { echo "database container is not running: $DB_CONTAINER" >&2; exit 1; }

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$DEST"
chmod 700 "$DEST"
OUT="$DEST/$STAMP"
WORK="$DEST/.incomplete-$STAMP"
mkdir "$WORK"
trap 'status=$?; rm -rf "$WORK"; [ "$status" -eq 0 ] || echo "backup FAILED; nothing was kept from this run" >&2; exit "$status"' EXIT

# pipefail makes a failing dump fail the whole pipeline instead of leaving a short file.
docker exec "$DB_CONTAINER" pg_dumpall -h localhost -U supabase_admin | gzip -9 > "$WORK/db.sql.gz"
gzip -t "$WORK/db.sql.gz"
# An empty or near-empty dump means the command produced nothing useful.
[ "$(stat -c %s "$WORK/db.sql.gz")" -gt 10240 ] || { echo "database dump is suspiciously small" >&2; exit 1; }

tar -C "$(dirname "$STORAGE_DIR")" -czf "$WORK/storage.tar.gz" "$(basename "$STORAGE_DIR")"
gzip -t "$WORK/storage.tar.gz"

if docker exec "$DB_CONTAINER" test -r /etc/postgresql-custom/pgsodium_root.key 2>/dev/null; then
  docker exec "$DB_CONTAINER" cat /etc/postgresql-custom/pgsodium_root.key > "$WORK/pgsodium_root.key"
else
  echo "warning: pgsodium root key not readable in $DB_CONTAINER; Vault secrets would have to be re-entered after a restore" >&2
fi

( cd "$WORK" && sha256sum -- * > SHA256SUMS )
mv "$WORK" "$OUT"
trap - EXIT

# Remove only directories this script created (timestamp-named), older than the window.
find "$DEST" -mindepth 1 -maxdepth 1 -type d -name '20??????T??????Z' -mtime "+$KEEP_DAYS" -exec rm -rf {} +

echo "backup complete: $OUT ($(du -sh "$OUT" | cut -f1))"
