#!/usr/bin/env bash
# Logical backup of the application database. See docs/BACKUP_RESTORE_RUNBOOK.md.
#
# Inputs (environment variables only, never arguments, never printed):
#   BACKUP_DATABASE_URL   required. Database to back up.
#   BACKUP_DIR            required. Directory for the dump. Use storage that is
#                         separate from the database host (item 4).
#   BACKUP_RETENTION_DAYS optional. Delete carehomes-*.dump older than this in
#                         BACKUP_DIR after a successful backup.
#   BACKUP_GPG_RECIPIENT  optional. Encrypt the dump with this GPG public key;
#                         the unencrypted file is removed.
#
# Output: carehomes-<UTC timestamp>.dump[.gpg], a .sha256 checksum and a
# .counts file (row count per table, taken right after the dump).
set -euo pipefail

fail() { echo "backup: $*" >&2; exit 1; }

[ -n "${BACKUP_DATABASE_URL:-}" ] || fail "BACKUP_DATABASE_URL is not set"
[ -n "${BACKUP_DIR:-}" ] || fail "BACKUP_DIR is not set"
command -v pg_dump >/dev/null || fail "pg_dump not found"
command -v pg_restore >/dev/null || fail "pg_restore not found"
command -v psql >/dev/null || fail "psql not found"

mkdir -p "$BACKUP_DIR"
umask 077 # the dump holds emails and password hashes

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
base="$BACKUP_DIR/carehomes-$stamp"
dump="$base.dump"

started=$(date +%s)
pg_dump --format=custom --no-owner --no-privileges --file="$dump" --dbname="$BACKUP_DATABASE_URL"

# Prove the archive is readable before trusting it.
pg_restore --list "$dump" >/dev/null || fail "dump is not readable: $dump"

# Row counts, for the restore test to compare against. A database that is
# being written to may change between the dump and this query; run backups
# at a quiet time or expect small differences on busy tables.
psql --no-psqlrc --quiet --tuples-only --no-align --dbname="$BACKUP_DATABASE_URL" <<'SQL' > "$base.counts"
SELECT format('SELECT %L || ''|'' || count(*) FROM %I.%I;', table_name, table_schema, table_name)
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY table_name
\gexec
SQL

final="$dump"
if [ -n "${BACKUP_GPG_RECIPIENT:-}" ]; then
  command -v gpg >/dev/null || fail "gpg not found but BACKUP_GPG_RECIPIENT is set"
  gpg --batch --yes --encrypt --recipient "$BACKUP_GPG_RECIPIENT" --output "$dump.gpg" "$dump"
  rm -f "$dump"
  final="$dump.gpg"
fi

( cd "$BACKUP_DIR" && sha256sum "$(basename "$final")" > "$(basename "$final").sha256" )

if [ -n "${BACKUP_RETENTION_DAYS:-}" ]; then
  case "$BACKUP_RETENTION_DAYS" in (*[!0-9]*|'') fail "BACKUP_RETENTION_DAYS must be a whole number";; esac
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'carehomes-*' -mtime "+$BACKUP_RETENTION_DAYS" -print -delete
fi

size=$(stat -c %s "$final")
tables=$(wc -l < "$base.counts")
echo "backup: ok file=$final bytes=$size tables=$tables seconds=$(( $(date +%s) - started ))"
