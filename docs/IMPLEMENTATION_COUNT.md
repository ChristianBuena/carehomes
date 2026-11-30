# Implementation Count: 15 items

**Current state: 2026-11-30, branch `implementation-fixes` (14 local commits on top of `main` at `c35502b`, not pushed).** The first audit (2026-11-29, `main` at `c35502b`) is summarised in the "Before" column so the change is visible.

All commands ran against `carehomes_test` only (`.env.test`; `tests/setup.ts:8` refuses any other database). No live Stripe, email, UploadThing or Cloudinary call was made; those services are mocked in tests. No secret value was printed. Nothing was run against dev or production.

Rule used: a document saying something is done does not count. Code, scripts, config and test runs count. Anything that lives in a host or provider dashboard, or in a person's records, is marked NEEDS HUMAN EVIDENCE or listed as needing proof.

## 1. Summary table

| # | Item | Before | Now | One-line evidence |
|---|---|---|---|---|
| 1 | Security and access-control verification | PARTIAL | PARTIAL | Public PDF leak fixed, login codes hashed, Next.js patched, all security tests pass; secret rotation unproven, 7 high npm advisories need major upgrades, 8 known defects still marked expected-fail |
| 2 | User roles, permissions, and authorization checks | IMPLEMENTED | IMPLEMENTED | Every API route, server action and the proxy check role and session; role and session tests pass |
| 3 | Automated database backups | NEEDS HUMAN EVIDENCE | NEEDS HUMAN EVIDENCE | `scripts/backup.sh` now exists and works, but nothing schedules it and host backup settings are not visible from the repo |
| 4 | Independent backup and recovery setup | NEEDS HUMAN EVIDENCE | NEEDS HUMAN EVIDENCE | Backup script supports a separate directory and GPG encryption; where backups actually live is not in the repo |
| 5 | Successful backup restoration testing | NOT FOUND | PARTIAL | Restore drill script tested: backup of `carehomes_test` restored into a throwaway server, 23 of 23 tables matched; no drill of a real production backup |
| 6 | File storage configuration and capacity verification | PARTIAL | PARTIAL | Per-organization limits and an admin usage page added; provider private-file settings and old public files still need a person |
| 7 | File upload/download security and scanning | PARTIAL | PARTIAL | ClamAV scanning built and tested against a protocol-level fake; off unless `CLAMAV_HOST` is set; never run against real ClamAV |
| 8 | Application functionality testing | PARTIAL | IMPLEMENTED | Build, tsc, lint, Vitest and both Playwright configs pass; CI workflow added |
| 9 | Admin and member workflow testing | PARTIAL | PARTIAL | Approval regression fixed and storage flows tested; no browser test of signup, login with code, or checkout; no staging test by a person |
| 10 | Monitoring and error tracking | NOT FOUND | PARTIAL | `GET /api/health` and optional Sentry built and tested; no uptime monitor or alerting configured |
| 11 | Payment and external service integrations | PARTIAL | PARTIAL | Unchanged: Stripe, email, UploadThing and Cloudinary tested with mocks only |
| 12 | Production deployment and release verification | PARTIAL | PARTIAL | Dockerfile and compose fixed, `docs/DEPLOY.md` written, CI added; image build not run here (disk full); no production deploy evidenced |
| 13 | Rollback and recovery procedures | DOCUMENTED ONLY | PARTIAL | Restore script tested; application and migration rollback steps written but never rehearsed |
| 14 | Testing evidence, screenshots, and documentation | PARTIAL | PARTIAL | Automated test evidence is current; no UAT results or screenshots |
| 15 | Training, stabilization, and final handover | DOCUMENTED ONLY | DOCUMENTED ONLY | Unchanged: playbooks and templates only |

## 2. Counts (out of 15)

| Status | Before | Now | Items now |
|---|---|---|---|
| IMPLEMENTED | 1 | 2 | 2, 8 |
| PARTIAL | 8 | 10 | 1, 5, 6, 7, 9, 10, 11, 12, 13, 14 |
| DOCUMENTED ONLY | 2 | 1 | 15 |
| NOT FOUND | 2 | 0 | none |
| NEEDS HUMAN EVIDENCE | 2 | 2 | 3, 4 |
| **Total** | **15** | **15** | |

Most items that moved did not become IMPLEMENTED, because what is left lives with the host, a provider, or a person (see section 4).

## 3. Verification results (2026-11-30, `implementation-fixes` head `4ae174f`)

| Command | Result |
|---|---|
| `prisma validate` | Pass |
| `prisma migrate status` (test DB) | Pass. 25 migrations, "Database schema is up to date" |
| `tsc --noEmit` | Pass. 0 errors |
| `npm run lint` | Pass. 0 errors, 36 warnings (all warnings were there before) |
| `npm run build` (with `.env.test`) | Pass. Next.js 16.4.6 |
| `npm test` (Vitest) | Pass. 39 files; 742 passed, 8 expected-fail, 0 failed, 0 skipped (750) |
| `npm run test:e2e` (Playwright, dev) | 31 passed, 1 failed on timing: `access-review.spec.ts:13` (first test, cold compile on a slow disk); rerun alone: 2 of 2 passed. 1 expected-fail (`share-page.spec.ts:94`) |
| `npm run test:e2e:prod` (production build) | Pass. 9 of 9 |
| `npm audit` / `npm audit --omit=dev` | 8 vulnerabilities (7 high, 1 moderate), down from 19 / 13. None can be fixed without a major version change (list in item 1) |
| `npm run scan:secrets` | Pass. No findings in tracked files |

The development machine's project drive is an NTFS disk over FUSE and Next.js reports "Slow filesystem detected"; first-time page compiles in dev take up to 32 seconds, which explains the timing failures seen in single runs. No test was changed to hide that.

## 4. Evidence per item

### Item 1: Security and access-control verification (PARTIAL)

Fixed on this branch:
- **Public PDF leak** (`c05776f`). `GET /api/rebuttal/published` returned `watermarkedUrl`, the full approved PDF as base64, to anyone. Introduced by commit `b7a9eb5` (2026-10-20, John Arnie Barba). The route now returns id, title, content, dates and facility id/name/slug only (`src/app/api/rebuttal/published/route.ts`). The two tests that caught it pass unchanged; new tests check an allowlist of keys at every level and the route's select.
- **Login codes hashed** (`3c619ea`). `MfaOtp.code` (plain text) replaced by `codeHash`, an HMAC-SHA256 of email and code keyed with HKDF from `JWT_SECRET` (`src/services/mfa.service.ts`). Expiry, attempt limit, single use and constant-time compare kept. Destructive migration `20261130100000_hash_mfa_otp_codes` deletes pending codes only; flagged in the SQL and `docs/MIGRATION_RUNBOOK.md` Part 3.
- **Next.js patched** (`582335a`): 16.4.3 to 16.4.6 (GHSA-mfr8-8qww-v76h, GHSA-vc7v-qv4w-wrv8, GHSA-7qx7-33qx-rqx2). `next build` and `next dev` had refused to run on 16.4.3.
- **Lint errors cleared** (`b3ba143`): 34 to 0, including 20 `any`.

Still built and verified from the first audit: login lockout, MFA for every role, session revoke, security headers, append-only audit log, access review (tests in `tests/integration/security.test.ts`, `session-revocation.test.ts`, `audit-log.test.ts`, `access-review.test.ts`).

Still open:
- npm audit after the nodemailer upgrade (`code-finish`): 7 findings (6 high, 1 moderate), all in `effect` / `@effect/platform`, none fixable without a major change or a downgrade. `nodemailer` was upgraded 7.0.13 to 10.6.1, which closes GHSA-c7w3-x93f-qmm8, GHSA-vvjj-xcjg-gr5g, GHSA-268h-hp4c-crq3 and GHSA-wqvq-jvpq-h66f; every email path is tested through the real nodemailer with a fake transport (`tests/integration/email-transport.test.ts`), and `sendEmail` now refuses any recipient that is not exactly one plain address. Remaining:

| Package | Advisory | Production impact |
|---|---|---|
| `effect` via `uploadthing` 7.7.4, `@uploadthing/react`, `@uploadthing/shared` | AsyncLocalStorage context contamination under concurrent load (GHSA-38f7-945m-qr2g); ReDoS in Schema.TemplateLiteral (GHSA-7589-6fvf-x4pw) | Used inside UploadThing's upload handler. Whether this app's path triggers either is not verified. No fixed 7.x exists (npm offers only a downgrade to 6.13.3) |
| `effect` via `prisma` / `@prisma/config` 7.10.1 | Same advisories | Prisma CLI and config loading only, not the request path. No fixed 7.x exists |

- 8 known defects stay marked expected-fail (not hidden): `files.test.ts:292,424,430` (Low), `watermark.test.ts:120,343,390,440` (Medium/Low), `templates.test.ts:315` (Low: a `javascript:` template URL is accepted), plus Playwright `share-page.spec.ts:94` (Low).
- Secrets that leaked into git history (`docs/SECRET_ROTATION.md`): no proof of rotation.
- No access review recorded outside the test database.

### Item 2: User roles, permissions, and authorization checks (IMPLEMENTED)

As in the first audit: all API route files, the server actions and `src/proxy.ts` checked; public routes are public by design; tests pass (`tests/unit/permissions.test.ts`, `session-revocation.test.ts`, `admin.test.ts`, `route-smoke.test.ts`). New routes on this branch follow the same rules: `GET /api/health` is public by design and returns no data; `/dashboard/storage` is ADMIN only (server check and Playwright test `tests/e2e/storage.spec.ts`).

### Item 3: Automated database backups (NEEDS HUMAN EVIDENCE)

- New: `scripts/backup.sh` (`0c343a8`): `pg_dump` custom format, readability check, per-table counts, sha256, optional GPG and retention. Tested on `carehomes_test`.
- Not automatic: nothing in the repo schedules it (`docs/BACKUP_RESTORE_RUNBOOK.md` section 2 gives cron and host options). Host backup settings are not visible from the repo.

### Item 4: Independent backup and recovery setup (NEEDS HUMAN EVIDENCE)

- The script writes to any `BACKUP_DIR` and can encrypt with GPG; the runbook says the location must be separate from the database host or account.
- Where backups are actually stored, whether they are encrypted, and who can reach them: not in the repo.

### Item 5: Successful backup restoration testing (PARTIAL)

- Done: `scripts/restore-test.sh` refuses any target not named `*_restore_test` or not empty, checks the checksum, restores with `--exit-on-error` and compares every table count. Test on 2026-11-29: a backup of `carehomes_test` (5 organizations, 10 users, 10 rebuttals, 23 migrations) restored into a throwaway `postgres:18` container: 23 of 23 tables matched, exit 0; the audit log stayed append-only after restore; a changed count gave exit 1; a tampered file and a wrong or non-empty target were refused (`docs/BACKUP_RESTORE_RUNBOOK.md` section 5; guards also in `tests/unit/backup-scripts.test.ts`).
- Missing: a drill of a real production backup. The drill record table is blank.

### Item 6: File storage configuration and capacity verification (PARTIAL)

- New (`e334da4`): per-organization limit from `STORAGE_LIMIT_MB_TIER_A/B/C` (empty = no cap; a malformed value fails loudly), enforced in the UploadThing authorization step before the file is accepted (`src/lib/uploadthing.ts`, `src/services/storage.service.ts`). Admin page `/dashboard/storage` shows used, files, limit and percentage per organization. Tests: `tests/integration/storage-limits.test.ts` (15), `tests/e2e/storage.spec.ts` (3).
- Still from before: type, size (16 MB) and count (10) limits; signed downloads; UploadThing delete on file delete.
- Missing: the limit numbers (a business decision; unset means no cap); alerts (the page shows 80% and 100% but nobody is notified); UploadThing private-file setting and conversion of old public files (`docs/MIGRATION_RUNBOOK.md` P2.7); any file retention or cleanup job.

### Item 7: File upload/download security and scanning (PARTIAL)

- New (`4ae174f`): optional ClamAV scanning (`src/services/malware-scan.service.ts`, `docs/FILE_SCANNING.md`). Member files are scanned right after upload, otherwise on first download; not-clean files cannot be downloaded (503) or shared (409); infected files are deleted from UploadThing, soft-deleted and audited (403). Rebuttal documents are scanned before Cloudinary and refused if infected or unscannable. `clamav` service in `docker-compose.yml` under profile `scanning`, no published port. Additive migration `20261130120000_add_member_file_scan_status`. Tests: `tests/integration/malware-scan.test.ts` (18) against a fake clamd that speaks the real protocol.
- Still from before: authenticated downloads, IDOR tests.
- Missing or limited: scanning is off unless `CLAMAV_HOST` is set; never run against real ClamAV (disk space on the development machine); member files reach UploadThing before they are scanned (no scan-before-store hook); `watermark.test.ts:440` (any size accepted on the watermark path) is still expected-fail.

### Item 8: Application functionality testing (IMPLEMENTED)

- All gates pass on the branch head (section 3). The 6 Vitest failures from the first audit are fixed without changing their assertions (`c05776f`, `e47a3b5`, and one stale `it.fails` promoted to `it` in `582335a`).
- CI (`ac9106d`): `.github/workflows/ci.yml` runs prisma validate, migrations on a throwaway `carehomes_test` service, tsc, lint, build, Vitest and the secret scan on every pull request, with placeholder values only. Not yet run on GitHub (nothing was pushed). Playwright is not in CI.
- Known defects are kept visible as expected-fail (item 1), not counted as passes.

### Item 9: Admin and member workflow testing (PARTIAL)

- Fixed: moderator approval returned 500 when the approved copy could not be made (Word file, scanned PDF, storage down). Cause: commit `d17b3da` (2026-10-21, John Arnie Barba) made `approveRebuttal` fetch and watermark the raw document and throw before the route's failure-safe step. Approval now always succeeds, the rebuttal is flagged FAILED, audited, and the moderator can retry (`e47a3b5`). The three failing tests pass unchanged.
- Covered as before: admin, moderator and member flows in Vitest and Playwright (`access-review`, `reports`, `moderation-queue`, `draft-watermark`, `claim-button`, `files-share-expiry`, `share-page`, `action-errors`), plus new `storage`.
- Missing: browser tests of signup, login with the emailed code, and Stripe checkout and return; any record of a person testing these workflows on staging.

### Item 10: Monitoring and error tracking (PARTIAL)

- New: `GET /api/health` (`436490c`): `SELECT 1` with a 3 s timeout, 200 or 503, no error text or environment values (`tests/integration/health.test.ts`). Docker `HEALTHCHECK` calls it.
- New: optional Sentry (`a3d1bf5`), `@sentry/nextjs` 11.12.0 pinned. Off unless `SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_DSN` is set; personal data scrubbed from every event (`src/lib/error-tracking.ts`, `tests/unit/error-tracking.test.ts`); the CSP only allows the DSN's host when set.
- Missing: an uptime monitor calling `/api/health` and alerting a person; a Sentry project and DSN; any alert routing.

### Item 11: Payment and external service integrations (PARTIAL)

Unchanged. Stripe signature check, idempotency and failure handling tested with Stripe mocked; email, UploadThing and Cloudinary mocked. Nothing in the repo shows a call to a live account. One Playwright test lets the browser start loading `checkout.stripe.com` with a fake session id (a public page, no keys).

### Item 12: Production deployment and release verification (PARTIAL)

- Fixed (`3147231`): Dockerfile passes `NEXT_PUBLIC_*` (Cloudinary, GA, Notion, app URL, Sentry) as build arguments; no server secret is a build argument or image variable; `DATABASE_URL` reaches the build as a BuildKit secret; Node 22; non-root user; health check. `docker-compose.yml` matches. `tests/unit/docker.test.ts` checks all of this.
- New: `docs/DEPLOY.md` (variables, first deploy, routine release, verification checklist, rollback, release record); CI workflow.
- Missing: the Docker image build itself was not run here (root disk 95% full; an attempt failed with "no space left on device"); the CI workflow has not run on GitHub; no production deploy log; the migration and release sign-off tables are blank.

### Item 13: Rollback and recovery procedures (PARTIAL)

- Recovery tooling exists and was tested on test data (item 5).
- Rollback steps are written: application image rollback (`docs/DEPLOY.md` section 6), migration rollbacks (`docs/MIGRATION_RUNBOOK.md` Part 1 section 7, P2.6, P3.4), data restore into a new database (`docs/BACKUP_RESTORE_RUNBOOK.md` section 4).
- Missing: any rehearsal of an application or migration rollback.

### Item 14: Testing evidence, screenshots, and documentation (PARTIAL)

- Current automated evidence: this file (section 3) and the runbooks' test sections.
- Missing: UAT checklist results, screenshots, dated records of the client testing the system. `docs/TEST_REPORT.md` and `docs/RELEASE_READINESS.md` predate this branch.

### Item 15: Training, stabilization, and final handover (DOCUMENTED ONLY)

Unchanged: playbooks, a screencast plan, stabilization templates and the handover checklist exist; no recordings, attendance, stabilization report, issue log, risk register, credential transfer procedure or signed acceptance.

## 5. Items that need a person to show proof

NEEDS HUMAN EVIDENCE items:

| Item | Exact proof needed |
|---|---|
| 3. Automated database backups | Screenshot or export of the production database host's backup settings (on, schedule, retention, last successful backup), or the cron entry or scheduler running `scripts/backup.sh` with its last log line |
| 4. Independent backup and recovery setup | Where backups are stored (provider, account, region), proof it is separate from the primary database host or account, encryption setting, and the list of people with access |

Other items that cannot reach IMPLEMENTED without a person:

| Item | Proof needed |
|---|---|
| 1 | Dated record of each leaked secret being rotated (`docs/SECRET_ROTATION.md`, no values); the first production access review export; a decision on the nodemailer major upgrade |
| 5 | A filled row in `docs/BACKUP_RESTORE_RUNBOOK.md` section 6 from a real production backup |
| 6 | The storage limit numbers per tier; UploadThing private-files and Cloudinary strict-transformation screenshots; proof old public files were converted |
| 7 | `CLAMAV_HOST` set in production and the `clamav` service healthy, or a written decision to run without scanning; a staging EICAR test with date and result |
| 9, 14 | Client UAT checklist with results, dates, testers and screenshots |
| 10 | Uptime monitor configuration and alert recipients; Sentry project, if wanted |
| 11 | Stripe dashboard showing a completed checkout and successful webhook deliveries; one delivered login code email; one real upload each to UploadThing and Cloudinary |
| 12 | A successful image build (CI or the server), the first green CI run on GitHub, the production deploy log, `prisma migrate status` on production, and the filled release and migration sign-off tables |
| 13 | A record of a rollback rehearsal on a non-production environment |
| 15 | Training recordings and links, attendance list, stabilization issue log and report, credential transfer record, signed SOW, signed change order, signed acceptance |

## 6. Repo contradicts docs or the SOW

Resolved on this branch: the public PDF leak (was item 1 here), plain-text MFA codes (SOW 11 "encrypted storage"), the `any` lint errors (`AGENTS.md`), the failing test suite.

Still open:
1. `docs/SOW_STATUS_NOW.md` and `docs/RELEASE_READINESS.md` (2026-10-31) predate this branch: lint counts (36 errors), the release verdict and test numbers are out of date.
2. `docs/CHANGE_ORDER_DRAFT.md` row C1 says the "FOR ATTORNEY REVIEW ONLY" watermark is not implemented; `docs/SOW_STATUS_NOW.md` says it is built.
3. `docs/CHANGE_ORDER_DRAFT.md` row A1 says 18 migrations; there are now 25.
4. SOW Section 11 says "quarterly permission audit"; the app implements a 90-day review.
5. `src/app/(public)/privacy/page.tsx` and `docs/training/go-live-stabilization.md:5` use "CareHomesSupportDocs.com"; the rest of the site uses ".org".
6. SOW Section 11 "encrypted storage": backup encryption is available in the script but not evidenced in use.

## 7. Plain-language summary for the client

The web application is built and its automated checks pass: 742 automated tests pass, the production build succeeds, and the browser tests pass on both the development and production builds. Accounts, the three roles, permission checks, login lockout, the emailed login code (now stored only in a protected, scrambled form), signing users out everywhere, security headers and a tamper-resistant activity log are in place and tested. Two recent faults were found and fixed: an approved document could be read through a public data feed, and approving a rebuttal failed when its document could not be stamped. The framework has been updated to a patched version. New in this round: a health check for monitoring, optional error reporting, storage limits per organization with an admin usage page, optional virus scanning of uploaded files, backup and restore scripts that were tested on test data, automated checks for every proposed change, and written deployment and rollback steps. Some items are only partly done because they depend on settings or records outside the code: backup schedule and storage location, a restore test of a real backup, the production deployment record, virus scanning and monitoring being switched on in production, provider storage settings, live payment and email checks, the client's acceptance testing, training sessions and recordings, and signed acceptance documents. Seven third-party library advisories remain that need a larger library upgrade.
