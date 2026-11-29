# Backup and Restore Runbook

Scripts: `scripts/backup.sh` (logical backup) and `scripts/restore-test.sh` (restore drill). Both read environment variables only and never print a connection string or password.

Nothing in this runbook has been run against the dev or production database. The scripts were tested on 2026-11-29 against `carehomes_test` (backup) and a throwaway local Postgres container (restore); see "Test of the scripts" below.

These scripts complement, and do not replace, the backups of the database host. If production runs on a managed host, its own automated backups and point-in-time recovery should be on as well (see "What a person must confirm").

## 1. Requirements

- `pg_dump`, `pg_restore` and `psql` at the **same major version as the server or newer**. A newer `pg_dump` writes archives an older server may reject (for example `SET transaction_timeout` from version 17 tools on a version 15 server). Restore with the same major version you dumped with, into a server of that version.
- `gpg` only if you encrypt.
- A backup location that is **not on the database host or in the same provider account** (item 4 of `docs/IMPLEMENTATION_COUNT.md`): for example a separate object storage bucket with versioning, or an encrypted disk held by a second person.

## 2. Take a backup

```bash
BACKUP_DATABASE_URL="<target database url>" \
BACKUP_DIR="/path/to/backups" \
BACKUP_RETENTION_DAYS=30 \
BACKUP_GPG_RECIPIENT="<gpg key id or email>" \
scripts/backup.sh
```

- `BACKUP_RETENTION_DAYS` and `BACKUP_GPG_RECIPIENT` are optional. Retention only deletes `carehomes-*` files in `BACKUP_DIR` older than the given number of days, after a successful backup.
- Output in `BACKUP_DIR`: `carehomes-<UTC time>.dump` (or `.dump.gpg`), a `.sha256` checksum and a `.counts` file (row count per table).
- The dump holds user emails and password hashes. Files are created with mode 600. Keep them access-controlled.
- Exit code 0 and the line `backup: ok file=... bytes=... tables=... seconds=...` mean success.

### Scheduling

The repository does not schedule backups. Options, for whoever operates the host:

- cron on a machine that can reach the database, for example daily at 02:00 UTC:
  `0 2 * * * BACKUP_DATABASE_URL=... BACKUP_DIR=... /app/scripts/backup.sh >> /var/log/carehomes-backup.log 2>&1`
- the database host's own scheduled backups (preferred where available), plus a weekly run of this script to a separate location.

Retention period: **[to be agreed]**. `docs/policies/data-retention-policy.md` leaves backup retention open for counsel.

## 3. Restore drill (test that a backup can be restored)

Never restore into production or dev to test. The script refuses any target whose database name does not end in `_restore_test`, and any target that already has tables.

```bash
# 1. Create an empty scratch database on a NON-production server
createdb --maintenance-db="<scratch server url>" carehomes_restore_test

# 2. Restore and compare row counts
RESTORE_BACKUP_FILE="/path/to/backups/carehomes-<time>.dump" \
RESTORE_DATABASE_URL="<scratch server url>/carehomes_restore_test" \
scripts/restore-test.sh

# 3. Drop the scratch database afterwards
dropdb --maintenance-db="<scratch server url>" carehomes_restore_test
```

The script checks the `.sha256` file, decrypts `.gpg` files to a temporary file that is deleted on exit, restores with `--exit-on-error`, then compares every table's row count with the `.counts` file. It prints `MATCH` or `DIFF` per table, a summary, and a ready-made row for the drill record below. Exit code 0 only when every count matches.

Counts are taken just after the dump. On a database that is being written to, a busy table can differ by a few rows; take drill backups at a quiet time.

After the script passes, also check by hand on the scratch database: log in to a copy of the app pointed at it, or spot-check a few known records (a facility, an approved rebuttal, an admin account).

## 4. Real recovery (production incident)

1. Stop writes: put the app in maintenance or scale it to zero.
2. Choose the backup (or the host's point-in-time restore target).
3. Restore into a **new** database, not over the damaged one. With this script's dumps: `pg_restore --no-owner --no-privileges --exit-on-error -d "<new database url>" carehomes-<time>.dump`.
4. Run `npx prisma migrate status` against the new database. If migrations newer than the backup are pending, apply them with `npx prisma migrate deploy` (`docs/MIGRATION_RUNBOOK.md`).
5. Point `DATABASE_URL` at the new database and redeploy (`docs/DEPLOY.md`).
6. Record what was lost: every write after the backup time.
7. Note: the `AuditLog` table is append-only (triggers). A full restore into a new database works; restoring over an existing table with `--clean` drops and recreates it, which the triggers do not block (`docs/MIGRATION_RUNBOOK.md`, P2.3).

## 5. Test of the scripts (2026-11-29, development machine)

This proves the scripts work. It is **not** a drill of a production backup and does not fill the drill record.

| Step | What ran | Result |
|---|---|---|
| Backup | `scripts/backup.sh` against `carehomes_test` (Postgres 18.6) with sample rows (5 organizations, 10 users, 5 facilities, 10 rebuttals, 1 audit row, 23 migrations) | `backup: ok`, 23 tables counted, dump readable |
| Restore | `scripts/restore-test.sh` into `carehomes_restore_test` in a throwaway `postgres:18` container (tmpfs, removed afterwards) | 23 tables MATCH, 0 mismatches, exit 0, under 1 second |
| Append-only audit log after restore | `DELETE FROM "AuditLog"` on the restored database | Refused: "AuditLog is append-only" (triggers restored) |
| Count mismatch | Same restore with one count changed in a copy of the `.counts` file | `DIFF User expected=11 restored=10`, exit 1 |
| Tampered file | A dump whose checksum does not match | `checksum mismatch`, nothing restored |
| Wrong target name | Target URL pointing at `carehomes_test` | Refused before connecting: name must end in `_restore_test` |
| Non-empty target | Second restore into the same database | Refused: "target database is not empty (23 tables)" |

Not tested: GPG encryption and decryption (no key on the test machine), retention deletion, a version 15 server (production `docker-compose.yml` uses `postgres:15`; use version 15 client tools there).

Guards are also covered by `tests/unit/backup-scripts.test.ts`, which never connects to a database.

## 6. Drill record

Fill one row per drill. A drill is a restore of a real production backup into a scratch database.

| Date (UTC) | Who | Backup file (name only) | Backup taken (UTC) | Restore target (server, not a URL) | Time to restore | Tables checked / mismatches | Manual checks done | Result | Notes |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |
| | | | | | | | | | |
| | | | | | | | | | |

## 7. What a person must confirm (cannot be proven from the repository)

- The production database host has automated backups on: schedule, retention, last successful backup (screenshot of the host's backup settings).
- Where backups are stored, that the location is separate from the primary database host or account, that it is encrypted, and who has access.
- At least one completed row in the drill record above.
