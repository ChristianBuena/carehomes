#!/usr/bin/env bash
# Restore drill: restore a backup into an EMPTY scratch database and compare
# row counts with the .counts file written by scripts/backup.sh.
# See docs/BACKUP_RESTORE_RUNBOOK.md.
#
# Inputs (environment variables only, never printed):
#   RESTORE_BACKUP_FILE    required. carehomes-*.dump (or .dump.gpg).
#   RESTORE_DATABASE_URL   required. Target database. Its name MUST end in
#                          "_restore_test" and it MUST have no tables. It must
#                          never be the production or dev database.
#   RESTORE_COUNTS_FILE    optional. Defaults to the backup's .counts file.
#
# Exit 0 only if the restore succeeded and every table count matches.
set -euo pipefail

fail() { echo "restore-test: $*" >&2; exit 1; }

[ -n "${RESTORE_BACKUP_FILE:-}" ] || fail "RESTORE_BACKUP_FILE is not set"
[ -n "${RESTORE_DATABASE_URL:-}" ] || fail "RESTORE_DATABASE_URL is not set"
[ -f "$RESTORE_BACKUP_FILE" ] || fail "backup file not found"
for t in pg_restore psql; do command -v "$t" >/dev/null || fail "$t not found"; done

# Guard 1: the target database name must say it is a restore test.
dbname="${RESTORE_DATABASE_URL%%\?*}"
dbname="${dbname##*/}"
case "$dbname" in
  *_restore_test) ;;
  *) fail "refusing: target database name must end in _restore_test (got a different name)";;
esac

q() { psql --no-psqlrc --quiet --tuples-only --no-align --dbname="$RESTORE_DATABASE_URL" -c "$1"; }

# Guard 2: the target must be empty.
existing=$(q "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')")
[ "$existing" = "0" ] || fail "refusing: target database is not empty ($existing tables)"

# Integrity: checksum if present.
if [ -f "$RESTORE_BACKUP_FILE.sha256" ]; then
  ( cd "$(dirname "$RESTORE_BACKUP_FILE")" && sha256sum --check --quiet "$(basename "$RESTORE_BACKUP_FILE").sha256" ) \
    || fail "checksum mismatch"
fi

archive="$RESTORE_BACKUP_FILE"
tmp=""
cleanup() { if [ -n "$tmp" ]; then rm -f "$tmp"; fi; }
trap cleanup EXIT
case "$archive" in
  *.gpg)
    command -v gpg >/dev/null || fail "gpg not found"
    tmp="$(mktemp)"; chmod 600 "$tmp"
    gpg --batch --yes --decrypt --output "$tmp" "$archive"
    archive="$tmp"
    ;;
esac

if [ -n "${RESTORE_COUNTS_FILE:-}" ]; then
  counts="$RESTORE_COUNTS_FILE"
else
  counts="${RESTORE_BACKUP_FILE%.gpg}"
  counts="${counts%.dump}.counts"
fi
[ -f "$counts" ] || fail "counts file not found (expected next to the backup)"

started=$(date +%s)
pg_restore --no-owner --no-privileges --exit-on-error --dbname="$RESTORE_DATABASE_URL" "$archive"
seconds=$(( $(date +%s) - started ))

mismatch=0
checked=0
while IFS='|' read -r table expected; do
  [ -n "$table" ] || continue
  actual=$(q "SELECT count(*) FROM public.\"${table//\"/\"\"}\"" 2>/dev/null || echo "MISSING")
  checked=$((checked + 1))
  if [ "$actual" = "$expected" ]; then
    printf '  MATCH %-28s %s\n' "$table" "$actual"
  else
    printf '  DIFF  %-28s expected=%s restored=%s\n' "$table" "$expected" "$actual"
    mismatch=$((mismatch + 1))
  fi
done < "$counts"

migrations=$(q 'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL' 2>/dev/null || echo "0")
echo "restore-test: tables_checked=$checked mismatches=$mismatch applied_migrations=$migrations restore_seconds=$seconds"
result=$([ "$mismatch" = 0 ] && echo PASS || echo FAIL)
echo "restore-test: drill record line (fill the <...> cells):"
echo "| $(date -u +%Y-%m-%d) | <who> | $(basename "$RESTORE_BACKUP_FILE") | <backup taken> | <restore server> | ${seconds}s | $checked / $mismatch | <manual checks> | $result | |"
[ "$mismatch" = 0 ] || exit 1
exit 0
