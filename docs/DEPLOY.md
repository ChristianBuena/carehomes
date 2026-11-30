# Deploy and Rollback

How to build, release and roll back the CareHomesSupportDocs.org web application with Docker. Written 2026-11-30 on branch `implementation-fixes`. **No production deployment has been run from this document yet**; the first one should fill the release record at the end.

Related: `docs/MIGRATION_RUNBOOK.md` (database migrations), `docs/BACKUP_RESTORE_RUNBOOK.md` (backups), `docs/SECRET_ROTATION.md` (secrets), `.env.example` (every variable).

## 1. What runs where

| Piece | Where | Notes |
|---|---|---|
| App | `app` service in `docker-compose.yml`, image built from `Dockerfile` (Node 22, non-root user, health check on `/api/health`) | Listens on port 3000. Put a TLS-terminating reverse proxy in front (HSTS is sent in production) |
| Database | `db` service (`postgres:15`, volume `db_data`), or a managed PostgreSQL | Back it up: `docs/BACKUP_RESTORE_RUNBOOK.md` |
| Files | UploadThing (member files), Cloudinary (rebuttal documents) | Settings to check: `docs/MIGRATION_RUNBOOK.md` P2.7 |
| Payments | Stripe Checkout, Billing Portal, webhook `POST /api/stripe/webhook` | Webhook endpoint and signing secret set in the Stripe dashboard |
| Email | Gmail SMTP (`EMAIL_USER`, `EMAIL_PASS`) | Sends login codes and notifications |
| Error tracking | Optional Sentry (`SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`) | Off when empty |
| Malware scanning | Optional ClamAV (`clamav` service, profile `scanning`; `CLAMAV_HOST`) | Off when empty. `docs/FILE_SCANNING.md` |

## 2. Environment variables

The full list, with placeholders, is `.env.example`; `tests/unit/env-example.test.ts` fails if the code reads a variable that is not listed. Create `.env` on the server from it. Never commit `.env`.

Two kinds, and the difference matters:

- **Build-time (public, inlined into the browser bundle):** every `NEXT_PUBLIC_*` variable. They are passed as build arguments (`docker-compose.yml`, `build.args`). Changing one requires a **rebuild**, not just a restart.
- **Runtime (server only):** `DATABASE_URL`, `JWT_SECRET`, `EMAIL_USER`, `EMAIL_PASS`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_A/B/C`, `CLOUDINARY_API_SECRET`, `UPLOADTHING_TOKEN`, `UPLOADTHING_PRIVATE_FILES`, `SENTRY_DSN`, `STORAGE_LIMIT_MB_TIER_A/B/C` (per-organization file storage limit in MB; empty = no cap; usage at `/dashboard/storage`), `CLAMAV_HOST`, `CLAMAV_PORT`, `CLAMAV_TIMEOUT_MS` (malware scanning; empty host = off). Read from `.env` when the container starts (`env_file`). They are never build arguments and never stored in the image (`tests/unit/docker.test.ts`).

Plus, for the build only: `BUILD_DATABASE_URL`, passed to the build as a BuildKit secret (not stored in any layer). The home page counts facilities at build time, so the **build machine** must reach a migrated database. Use the production database URL if the build runs where it can reach it, or a read-only user on it. The `db` hostname inside compose does not exist during the build.

## 3. First deployment

1. Server: Docker with Compose v2.23 or newer (BuildKit secrets from environment). Clone the repository at the release commit.
2. Create `.env` from `.env.example` and fill every value. Set `POSTGRES_PASSWORD` if you use the bundled `db` service.
3. Start the database only: `docker compose up -d db`.
4. Apply migrations (`docs/MIGRATION_RUNBOOK.md`, read it first; Part 3 contains a destructive step for pending login codes):
   ```bash
   docker compose run --rm --no-deps app npx prisma migrate deploy
   ```
   This uses the compose `DATABASE_URL` (the bundled `db` service). For a managed database, the `DATABASE_URL` in `.env` must point at it and the `environment:` override in `docker-compose.yml` must be removed. On the very first deployment there is no image yet, and the build (step 5) needs an already migrated database. So the first time, apply migrations from a checkout with Node 22 instead: `npm ci && DATABASE_URL="<url>" npx prisma migrate deploy`.
5. Build:
   ```bash
   export BUILD_DATABASE_URL="<url the build machine can reach>"
   docker compose build app
   ```
6. Start: `docker compose up -d app`.
7. Verify (section 5).
8. Stripe: set the webhook endpoint to `https://<domain>/api/stripe/webhook` and copy its signing secret to `STRIPE_WEBHOOK_SECRET`; restart `app` if it changed.
9. Create the first admin account as described in `docs/SECRET_ROTATION.md` ("Creating the first admin safely"). Do not run the demo seed against production.

## 4. Routine release

1. Read the change list and any migration notes for the release.
2. **Back up the database** (`scripts/backup.sh`, or a host snapshot). Record the file name.
3. Tag the release: `git tag release-YYYYMMDD-N` on the commit being deployed; tag the image the same way:
   ```bash
   docker tag carehomes-app:latest carehomes-app:release-YYYYMMDD-N
   ```
   Keep the previous release's image tag; it is the rollback target.
4. `git pull` (or check out the tag), then `docker compose build app`.
5. If the release has migrations: apply them (step 4 of section 3). Most migrations are additive and safe to apply before the new code; the runbook says when one is not.
6. `docker compose up -d app` (replaces the container; a few seconds of downtime).
7. Verify (section 5). If verification fails, roll back (section 6).

## 5. Verification after every deploy

| Check | How | Expected |
|---|---|---|
| Health | `curl -fsS https://<domain>/api/health` | `{"status":"ok","database":"ok",...}` |
| Container health | `docker inspect --format '{{.State.Health.Status}}' carehomes-app` | `healthy` |
| Migrations | `docker compose run --rm --no-deps app npx prisma migrate status` | "Database schema is up to date" |
| Security headers | `curl -sI https://<domain>/` | `Strict-Transport-Security`, `Content-Security-Policy`, `X-Frame-Options: DENY` |
| Login | Sign in with a test account; the code email arrives | Dashboard loads |
| Public pages | Open `/facilities` and one facility | Loads, approved rebuttal text only |
| Payments | Stripe dashboard, webhook endpoint | Recent deliveries succeed (2xx) |
| Logs | `docker compose logs --since 10m app` | No repeating errors |

## 6. Rollback

Decide first whether the problem is the **code** or the **data**.

### 6.1 Code only (no migration in the release, or the migration is additive)

```bash
docker compose stop app
docker tag carehomes-app:release-<previous> carehomes-app:latest
docker compose up -d --no-build app
```

Then verify (section 5). The previous version ignores additive tables and columns, so the database does not need to change.

### 6.2 The release included a migration that must be undone

1. Stop the app: `docker compose stop app`.
2. Follow the rollback section for that migration in `docs/MIGRATION_RUNBOOK.md` (Part 1 section 7, P2.6, P3.4). Each gives the SQL and the `prisma migrate resolve --rolled-back` commands.
3. Start the previous image (6.1).

### 6.3 Data is damaged

Restore the backup from step 2 of section 4 into a **new** database (`docs/BACKUP_RESTORE_RUNBOOK.md`, section 4), point `DATABASE_URL` at it and restart. Every write after the backup is lost; record it.

### 6.4 After any rollback

Write down what happened, when, and what was lost, in the release record below, and open an issue for the fix.

## 7. Release record

| Date (UTC) | Release tag | Commit | Who | Backup taken (file) | Migrations applied | Verification passed | Rolled back? | Notes |
|---|---|---|---|---|---|---|---|---|
| | | | | | | | | |

## 8. Not covered here (needs a person)

- Choosing and configuring the host, domain, TLS certificate and reverse proxy.
- Uptime monitoring that calls `/api/health` and alerts someone.
- Rotating any secret that was ever committed (`docs/SECRET_ROTATION.md`) before the first production deploy.
- Provider settings: UploadThing private files, Cloudinary strict transformations (`docs/MIGRATION_RUNBOOK.md` P2.7).

## 9. Storage alerts and retention cleanup

### 9.1 Storage alerts (automatic)

When an organization's member files reach **80%** and then **100%** of its limit (`STORAGE_LIMIT_MB_TIER_A/B/C`), every user with role `ADMIN` **in that organization** gets one email per threshold (`src/services/storage-alert.service.ts`, checked after each upload). Nothing to schedule.

- Empty limit = no cap = no alert.
- Each threshold fires once per limit value (table `StorageAlert`); changing the limit re-arms both. Deleting files does not re-arm.
- Jumping straight past both thresholds sends only the 100% email.
- If every email fails, the alert is not marked as sent and the next upload retries. Every sent alert is in the audit log (`STORAGE_ALERT_SENT`).
- **Check before go-live:** member organizations usually have only `MEMBER` users. An organization with no `ADMIN` user gets no email (the alert is still recorded and logged with 0 recipients). Decide whether that is acceptable.

### 9.2 Retention cleanup (manual or scheduled, dry run by default)

`scripts/retention-cleanup.ts` deletes data older than the periods below. **Nothing is deleted unless a person or a scheduler runs it with `--apply` and `RETENTION_CLEANUP_CONFIRM=DELETE`.** Every period is empty by default (= keep forever, category skipped).

| Variable (whole days) | What is deleted | What stays |
|---|---|---|
| `RETENTION_DELETED_USER_FILES_DAYS` | UploadThing files that no `MemberFile` row and no template URL refers to (files of deleted users; uploads whose record was never written). Age = UploadThing upload time | Every file with a database row |
| `RETENTION_REVOKED_SHARE_LINK_DAYS` | Share links revoked this long ago, with their file list and access-log rows | The shared files; download events in `AuditLog` |
| `RETENTION_REJECTED_REBUTTAL_DAYS` | The Cloudinary document and the approved copy of rebuttals rejected this long ago (age = latest rejection, and not edited since) | The rebuttal row, its text, its moderation history |

```bash
# 1. Dry run: lists what is due (ids and keys only). Changes nothing.
docker compose run --rm app npx tsx scripts/retention-cleanup.ts

# 2. Delete what the dry run listed (each deletion writes an AuditLog row):
docker compose run --rm -e RETENTION_CLEANUP_CONFIRM=DELETE app npx tsx scripts/retention-cleanup.ts --apply
```

Outside Docker: `npm run retention:cleanup` and `RETENTION_CLEANUP_CONFIRM=DELETE npm run retention:cleanup -- --apply`.

Exit codes: 0 done, 1 at least one deletion failed (listed; the rest went ahead), 2 refused (no confirmation, unknown argument, malformed period). Safety rules in the code: a malformed period refuses to run; the orphan-file category refuses if UploadThing has files but the database has none (wrong database or account); each row is re-checked just before it is deleted.

Take a backup first (`scripts/backup.sh`); the database part of a deletion can be restored from it, the UploadThing and Cloudinary files cannot. The periods are a business and legal decision and are not set here.

## 10. Disk space on the build machine

Measured on the development machine on 2026-11-30 (read-only `du` / `df`). The Docker (Podman) image build needs several GB **on the root disk**, where container storage lives, not on the project drive.

| Location | Size | Disk | Safe to remove? |
|---|---|---|---|
| `/` free space | 2.8 GB free of 47 GB (95% used) | root | — |
| `/var/lib/dnf/offline` | 9.7 GB | root | Yes, if no OS upgrade is waiting to be installed: it is a downloaded offline upgrade |
| `/var/cache/libdnf5` | 5.1 GB | root | Yes: package cache, re-downloaded when needed |
| `/var/lib/flatpak` | 7.2 GB | root | Only unused runtimes |
| `~/.local/share/containers` (Podman images) | 645 MB (`postgres:18`, `node:22-alpine`) | root | Yes, but they are re-pulled for the next build and restore drill |
| `~/.cache/ms-playwright` | 681 MB | root | Only if browser tests are not run here |
| `~/.npm` | 1.4 GB | root | Yes: npm download cache |
| `node_modules` | 1.4 GB | project drive | No (needed to build and test) |
| `.next` | 1.8 GB | project drive | Yes: build output, recreated by `npm run build` / `next dev` |
| `test-results`, `playwright-report`, `.playwright-mail` | under 1 MB | project drive | Yes: test artifacts |

Commands, smallest risk first. The first block only touches this project; the rest need a person to decide and most need `sudo`:

```bash
# Project build output and test artifacts (recreated on the next build / test run)
rm -rf .next test-results playwright-report .playwright-mail

# User caches (re-downloaded when needed)
npm cache clean --force
podman image prune          # dangling images only; add -a to remove all unused images

# System (sudo; check first that no OS upgrade is pending: `sudo dnf offline status`)
sudo dnf offline clean      # removes the downloaded offline upgrade in /var/lib/dnf/offline
sudo dnf clean packages     # package cache in /var/cache/libdnf5
flatpak uninstall --unused
sudo journalctl --vacuum-size=100M
```

**Image build on this machine (2026-11-30): not retried.** The image needs roughly 4 to 5 GB on the root disk (`node_modules`, about 1.4 GB, is stored twice: in the build stage and again in the runtime layer, plus the production `.next` output), and only 2.8 GB is free. The previous attempt failed with "no space left on device". Removing `.next` and test artifacts does not help, because they are on the project drive, not the root disk. Free at least 6 GB on `/` (the `dnf` lines above free about 15 GB), then run `docker compose build app`, or build the image on CI or on the server instead of this machine.
