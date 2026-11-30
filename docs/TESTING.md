# Testing

No test framework existed in this repository before the first test pass,
which added **Vitest** (unit + integration) and **Playwright** (E2E).

History: the first pass wrote tests that pinned the behaviour it found,
bugs included, and changed no application code. The second pass (2026-10-10)
fixed those bugs and turned each "confirms bug" test into a "FIXED" test.
Round 3 closed the remaining open items and added tests for the areas the
first pass skipped. Test names containing "FIXED" describe behaviour that
used to be wrong.

## What was installed

```
devDependencies added:
  vitest, vite-tsconfig-paths, dotenv-cli   (unit/integration)
  @playwright/test                           (E2E; chromium browser downloaded via `npx playwright install chromium`)

package.json scripts added:
  "test":          dotenv -e .env.test -- vitest run
  "test:watch":    dotenv -e .env.test -- vitest
  "test:e2e":      dotenv -e .env.test -- playwright test
  "test:e2e:prod": dotenv -e .env.test -- playwright test --config playwright.prod.config.ts
  "test:db:migrate": dotenv -e .env.test -- prisma migrate deploy
```

New files: `vitest.config.ts`, `playwright.config.ts`,
`playwright.prod.config.ts`, `.env.test` (gitignored — `.env*` was already in
`.gitignore`), everything under `tests/`.

## Test database — do this once

Tests must never run against the real `carehomes` database. A separate
`carehomes_test` database was created on the same local Postgres instance:

```bash
# 1. Create the test database (only needs to be done once)
PGPASSWORD=<your-postgres-password> psql -h localhost -U postgres -c "CREATE DATABASE carehomes_test;"

# 2. Point .env.test at it and apply every migration
#    (.env.test already exists in this repo with DATABASE_URL pointing at
#    carehomes_test, a dedicated test-only JWT_SECRET, and dummy Stripe/email
#    values — those services are mocked, see below)
npm run test:db:migrate
```

`tests/setup.ts` hard-fails immediately if `DATABASE_URL` does not contain
`carehomes_test`, specifically so a misconfigured `.env.test` can never
accidentally point tests at a real database.

New migrations are applied to the test database with the same
`npm run test:db:migrate` (`prisma migrate deploy`). Never run
`prisma migrate dev` against it or any other database from this workflow.
Three migrations written during the fix passes have been applied to
`carehomes_test` only and still need `npx prisma migrate deploy` on the dev
and production databases: `20261010120000_add_processed_stripe_event`,
`20261010130000_add_login_lockout`, `20261010140000_add_login_attempt`.

Every Vitest integration test calls `resetDb()` in `beforeEach`, which
`TRUNCATE ... RESTART IDENTITY CASCADE`s every application table. A new
model must be added to that list in `tests/helpers/db.ts`. Tests run
with `fileParallelism: false` (one file at a time) because they share one
physical database and would otherwise stomp on each other's fixtures.

## Mocking — no real third-party network calls

- **Email** (`@/lib/mailer`'s `sendEmail`): `vi.mock("@/lib/mailer", ...)` in
  every test file that would otherwise trigger a real Gmail SMTP send
  (signup/login/moderation/webhook tests). OTP *generation and verification
  logic* is still exercised for real against the test database — only the
  actual email transport is mocked.
- **Stripe**: `src/lib/stripe.ts`'s exported client is partially mocked —
  `checkout.sessions.create`, `billingPortal.sessions.create`, and
  `subscriptions.retrieve` are `vi.fn()`s (these would be real network
  calls), but `webhooks.constructEvent` is the REAL Stripe SDK signature
  verifier (pure local HMAC against `STRIPE_WEBHOOK_SECRET` from
  `.env.test` — no network involved), so the signature-verification tests
  are testing the real cryptographic logic, not a mock of it.
- **Cloudinary**: not mocked, but also never invoked — the rebuttal-action
  tests never attach a `document` file, so the `file.size > 0` branch that
  would call Cloudinary never executes.
- **UploadThing**: `uploadthing/server`'s `UTApi` is replaced by a class
  whose `deleteFiles` is a `vi.fn()` wherever `DELETE /api/files` is called.
  The upload router's `middleware` and `onUploadComplete` callbacks are
  invoked directly; no request reaches UploadThing.
- **`fetch`** (used by `POST /api/rebuttal/watermark` to download the
  original document) is replaced with `vi.spyOn(globalThis, "fetch")` and
  returns an in-memory PDF built with `pdf-lib` (`tests/helpers/pdf.ts`). In
  `watermark.test.ts` any un-mocked `fetch` call rejects.

## Why some tests mock `@/lib/auth` or `next/headers`, and some don't

- Most **API routes** (`src/app/api/**/route.ts`) read the session cookie
  directly off the `NextRequest` (`req.cookies.get("auth-token")`). These are
  tested by constructing a real `NextRequest` with that cookie set — see
  `tests/helpers/http.ts`'s `buildRequest()`/`authCookie()`.
- Some routes (checkout, portal, membership/update, the Stripe webhook's
  `headers()` call) and all **server actions** (`claimFacility`,
  `linkSeatToOrg`, `submitRebuttal`, `updateRebuttal`) read via
  `cookies()`/`headers()` from `next/headers`, which only works inside
  Next's own request-scoped `AsyncLocalStorage` — calling the exported
  function directly from a test has no such scope and throws. Two ways this
  is handled here, both exercising the REAL function body, not a
  reimplementation of it:
  1. `tests/setup.ts` registers a global `vi.mock("next/headers", ...)`
     backed by `tests/helpers/nextRequestContext.ts`, and `buildRequest()`
     mirrors whatever cookies/headers you pass it into that mock context.
     Used for routes.
  2. For server actions, `vi.mock("@/lib/auth", ...)` replaces
     `getUserFromRequest()` with a `vi.fn()` the test controls directly
     (see `tests/integration/claim-action.test.ts` /
     `rebuttal-action.test.ts`) — simpler, and the standard pattern for
     testing Next Server Actions outside the framework runtime.

  Mocking `@/lib/auth` bypasses the database lookup of the user's current
  organization, so those files cannot test stale-session behaviour.
  `tests/integration/stale-org.test.ts` deliberately does **not** mock it: it
  sets the cookie with `setRequestCookies()` and calls the real
  `getUserFromRequest()`.

## Client IP in tests

`POST /api/auth/login` throttles per (email, client IP). A request built
without an `x-forwarded-for` header lands in the shared `"unknown"` bucket,
which is what the older lockout tests rely on. To act as a specific address,
pass `headers: { "x-forwarded-for": "203.0.113.50" }` to `buildRequest()`.

## Folder structure

```
tests/
├── setup.ts                 global Vitest setup: loads .env.test, guards the DB,
│                             registers the next/headers mock
├── helpers/
│   ├── db.ts                 testDb (real Prisma client), resetDb(), factories
│   │                          (createOrg, createUser, createMembership, createFacility,
│   │                           createRebuttal, createMemberFile, createShareLink,
│   │                           createTemplate, createOrgWithUser)
│   ├── http.ts               buildRequest() / authCookie() — build a real NextRequest
│   │                          with cookies, and sign a real session JWT for a fixture user
│   ├── nextRequestContext.ts backing store for the next/headers mock
│   └── pdf.ts                builds test PDFs with pdf-lib and reads back the text drawn on each page
├── unit/
│   ├── permissions.test.ts   hasPermission() full role x permission matrix, canClaimFacility() boundaries,
│   │                          tier-limit single source of truth
│   ├── jwt.test.ts           sign/verify, tamper, expiry, mfa-pending token semantics
│   └── prisma-query-shape.test.ts  static check of every Prisma call in src/ against the schema
├── integration/               real route handlers + server actions, real Postgres (carehomes_test)
│   ├── auth.test.ts           signup, login, full MFA flow (valid/wrong/expired/reused/max-attempts), /me, logout
│   ├── facility-limits.test.ts tier boundaries via the API route, org quota sharing/isolation, concurrency
│   ├── claim-action.test.ts   claimFacility() and linkSeatToOrg() server actions (real code, @/lib/auth mocked)
│   ├── rebuttals.test.ts      /api/rebuttal, /api/rebuttal/[id], moderation flow + role gating, soft delete
│   ├── rebuttal-action.test.ts submitRebuttal()/updateRebuttal(): ownership, returned (never thrown) errors
│   ├── billing.test.ts        checkout/portal metadata, webhook signature + events + idempotency, membership/update
│   ├── admin.test.ts          access-review, archive-moderation-logs
│   ├── security.test.ts       injection strings, long/empty/unicode input, IDOR, login lockout per (email, IP)
│   ├── stale-org.test.ts      a user moved between orgs: the old session follows the database (real @/lib/auth)
│   ├── route-smoke.test.ts    every API route's happy path; fails if a route has no case
│   ├── files.test.ts          member files and share links: roles, private-to-uploader, IDOR, expiry, revocation
│   ├── uploadthing.test.ts    upload authorization + completion callbacks (called directly), filenames, limits config
│   ├── templates.test.ts      template library access by tier/status/role, content leakage, admin management
│   └── watermark.test.ts      watermark content, who can generate/request, corrupt input, large files
└── e2e/
    ├── fixtures.ts            seeds the test DB via a tsx subprocess (see below), injects a signed session cookie
    ├── db-cli.ts               the tsx subprocess entry point
    ├── claim-button.spec.ts   real browser rendering of every ClaimFacilityButton state, org-scoped dashboards
    ├── action-errors.spec.ts  server-action errors are readable in the forms (also run against a production build)
    └── share-page.spec.ts     the public /share/[token] page: valid, revoked, expired, unknown
```

### Tests marked as expected failures

A test whose name starts with `FAILS [Low|Medium|High]` asserts the
**expected** behaviour for a defect that has been reported but not fixed. It
is marked `it.fails` (Vitest) or `test.fail()` (Playwright), so it counts as
passing while the defect exists and the suite stays green. When the defect is
fixed the test fails as an "unexpected pass": remove the marker and the
`FAILS […]:` prefix. Every such test is listed in TEST_REPORT.md. Vitest's
summary shows them as "expected fail".

### Why E2E seeding shells out to a subprocess

Playwright's own TypeScript transform can't load the generated Prisma client
(`src/generated/prisma/client.ts` uses `import.meta`, which needs real ESM —
Vitest/Vite handles this fine via its own transform, Playwright's lighter one
does not). `tests/e2e/fixtures.ts` therefore spawns `npx tsx
tests/e2e/db-cli.ts` as a subprocess per fixture call, which runs under
`tsx`'s real ESM loader and talks to `carehomes_test` directly. This is
slower than an in-process call (~1-2s per fixture) but keeps E2E specs
simple and avoids fighting Playwright's bundler.

### Why E2E doesn't drive the real login form

Logging in through the actual UI needs the real OTP, which needs real email
(forbidden) or scraping the DB mid-flow. Since
`tests/integration/auth.test.ts` already exhaustively covers the login+MFA
flow (with mocked email) at the route level, E2E specs instead seed fixtures
directly and inject a validly-signed `auth-token` cookie
(`tests/e2e/fixtures.ts`'s `loginAs()`) — this still exercises the real page
component, real middleware, and real Prisma-backed render logic; only the
login *form* itself is skipped, and that gap is covered elsewhere.

## Running the tests

```bash
npm test            # Vitest: all unit + integration tests, one run
npm run test:watch  # Vitest: watch mode
npm run test:e2e    # Playwright: boots a dev server on :3101 against carehomes_test, runs every spec in tests/e2e
npm run test:e2e:prod  # Playwright: `next build` + `next start` on :3102, runs action-errors.spec.ts only
```

`test:e2e:prod` exists because Next.js hides the message of an error thrown
by a server action only in a production build. It is the run that proves the
rebuttal forms show the server's real message. It rebuilds `.next`, so allow
a few minutes.

The dev-server run is slow on a cold `.next` cache (each first visit compiles
its route). On a slow disk the first run after a clean checkout can time out
across the board and pass on the next run; `action-errors.spec.ts` sets a 90
second timeout for that reason.

Vitest and Playwright both load `.env.test` via `dotenv-cli` in the npm
script itself — you don't need to `source` anything manually. (Next.js
treats variables already set in the process environment as higher priority
than its own `.env.local`/`.env` files, which is what lets `test:e2e` safely
point the real dev server at `carehomes_test` instead of the real `carehomes`
database.)

## Adding new tests

- **Unit test** (pure functions, no DB): add to `tests/unit/`, no special
  setup needed.
- **Integration test** (a route handler or server action against the real
  test DB): add to `tests/integration/`. Use the factories in
  `tests/helpers/db.ts` to build fixtures, `buildRequest()`/`authCookie()`
  from `tests/helpers/http.ts` for routes, and the `vi.mock("@/lib/auth", ...)`
  pattern shown in `claim-action.test.ts` for server actions. Always call
  `resetDb()` in a `beforeEach`.
- **E2E test**: add a `.spec.ts` under `tests/e2e/`, import fixtures from
  `./fixtures`, call `resetDb()` in a `test.beforeEach`. Keep this layer
  small and focused on things that genuinely need a real browser (visual
  states, client-side interactivity) — route-level behavior belongs in
  `tests/integration/` instead, where it's much faster to run and debug.

## Build integrity checks

```bash
npx prisma validate   # schema syntax/relations
npx tsc --noEmit       # type-check — see TEST_REPORT.md for an important caveat
                        # about what this does NOT catch (invalid Prisma select/include fields)
npm run build          # full production build
```

`npm run build` performs real static-generation data fetches at build time
(e.g. the home page), so it needs a reachable database with every migration
applied, including the three listed under "Test database". To build against
`carehomes_test`:

```bash
set -a && source .env.test && set +a && npm run build
```

Two more checks run as ordinary Vitest tests:

- `tests/unit/prisma-query-shape.test.ts` statically checks every Prisma
  call in `src/` against the schema (tsc does not reject unknown `select` /
  `include` / `where` / `data` fields — see KNOWN_ISSUES.md).
- `tests/integration/route-smoke.test.ts` calls every API route's happy path
  against the test database and fails if a route has no case, if any Prisma
  operation errors, or if a response contains a stored password hash.
  **Adding a route without adding a smoke case fails the suite.**

## Additions on branch `sow-code-gaps` (2026-10-31)

- `npm run test:e2e:analytics`: `tests/e2e/analytics-consent.spec.ts` on its own dev server with a dummy GA id (`.env.test` leaves GA empty, so the banner is off in the main run). Google requests are aborted in the spec.
- `npm run test:e2e:prod` now also runs `tests/e2e/security-headers.spec.ts` (production-only headers such as HSTS). Stripe and UploadThing hosts are intercepted; the Stripe checkout and portal routes are answered in the browser so the server never calls Stripe.
- `resetDb()` also empties `"AuditLog"`. That table rejects TRUNCATE by trigger, so the helper disables that one trigger for the truncate and re-enables it (test database only).
- Expected-fail tests now: 9 (A-1, A-2, D-8 and F-1 were fixed and turned into normal tests).
- The dev server can take more than the 60-second Playwright start timeout on a slow disk. Run with a local copy of `playwright.config.ts` that only raises `webServer.timeout` if that happens.

## QA accounts (manual testing)

`scripts/create-qa-accounts.ts` creates one sign-in for every role and plan,
so a tester can click through the site without signing up or paying.

### What it creates

Every email is plus-addressed into the inbox named by `QA_EMAIL_BASE`
(`tester@example.org` becomes `tester+qa-admin@example.org`, and so on):

| Account             | Role      | Plan   | Status   | Organization | Facilities claimed |
| ------------------- | --------- | ------ | -------- | ------------ | ------------------ |
| `qa-admin`          | ADMIN     | TIER_C | ACTIVE   | QA Org Alpha | 0                  |
| `qa-moderator`      | MODERATOR | TIER_C | ACTIVE   | QA Org Alpha | 0                  |
| `qa-member-a`       | MEMBER    | TIER_A | ACTIVE   | QA Org A     | 1 (at the limit)   |
| `qa-member-b1`      | MEMBER    | TIER_B | ACTIVE   | QA Org B     | 2                  |
| `qa-member-b2`      | MEMBER    | TIER_B | ACTIVE   | QA Org B     | 1 (org total 3, at the limit) |
| `qa-member-c`       | MEMBER    | TIER_C | ACTIVE   | QA Org C     | 10 (at the limit)  |
| `qa-member-none`    | MEMBER    | NONE   | INACTIVE | QA Org D     | 0                  |
| `qa-member-pastdue` | MEMBER    | TIER_B | PAST_DUE | QA Org E     | 0                  |
| `qa-no-org`         | MEMBER    | —      | —        | (none)       | 0                  |

It also creates 3 unclaimed facilities (`qa-facility-open-1..3`) and three
rebuttals by `qa-member-b1`, all titled `[QA] …`: one PENDING for the
moderator to work on, one APPROVED, and one REJECTED. The approved and rejected
ones are marked as moderated by `qa-moderator`. All QA facility slugs start
with `qa-facility-`. The memberships have no Stripe ids, so the billing portal
does not work for these accounts.

### Running it

```bash
# Against the local test database (the only setup where login codes go to a file, see below)
QA_EMAIL_BASE=tester@example.org npx dotenv -e .env.test -- npm run qa:accounts

# Against the local dev database named in .env
QA_EMAIL_BASE=tester@example.org npm run qa:accounts

# Delete every QA account, QA organization and QA facility (and anything those
# accounts created), then build them again with new passwords
QA_EMAIL_BASE=tester@example.org npx dotenv -e .env.test -- npm run qa:accounts -- --reset
```

- **Safety.** The script exits with code 1 before it connects to anything if
  `NODE_ENV` is `production`, or if `DATABASE_URL` is not on `localhost` /
  `127.0.0.1` / `::1`, does not name a `*_test` database, and its host is not
  listed in `QA_ALLOWED_DB_HOSTS` (comma-separated, exact host names, for a
  shared QA server). Never add a production host to that list.
  `tests/unit/qa-accounts-guard.test.ts` checks this.
- **Idempotent.** Running it again creates no duplicates. It puts the QA
  organizations, memberships, roles, facilities and the three sample rebuttals
  back to the state above. This also moves the pending sample back to PENDING
  after a moderator has handled it. Facilities a tester claimed on top of
  those are kept. Use `--reset` to remove them.
- **Passwords.** Each account gets its own random password. Passwords are
  written only to `qa-accounts.local` in the repository root
  (`email<TAB>password`). The file is gitignored and is never printed. A
  password stays the same between runs while that file still matches the
  database. If the file is missing or wrong, the account gets a new password
  and its old sessions are revoked. The script asks for mode 600, but the
  NTFS project drive ignores it, so keep the file out of shared folders.
- **Vitest and Playwright wipe the test database** (`resetDb()`). Run the
  script again after a test run.

### Signing in as a QA account

1. Start the app (see "Where the login code appears" for which command).
2. Open `http://localhost:3000/login` and enter the account's email and its
   password from `qa-accounts.local`.
3. Every login needs a 6-digit code sent by email (MFA). It is valid for 5
   minutes. Enter it on the code screen. The code is stored only as a hash,
   so it cannot be read from the database.

### Where the login code appears

**With the test database: in a local folder (no real email).** Setting
`MAIL_OUTBOX_DIR` makes the mailer write each email to that folder as an
`.eml` file instead of sending it. `src/lib/test-only.ts` allows this **only
when `DATABASE_URL` names a `*_test` database**. With any other database the
app refuses to send mail rather than write codes to disk.

```bash
QA_EMAIL_BASE=tester@example.org npx dotenv -e .env.test -- npm run qa:accounts
npx dotenv -e .env.test -v MAIL_OUTBOX_DIR=.playwright-mail/qa -- npm run dev
# after submitting the password, the newest file holds the code:
ls -t .playwright-mail/qa/*.eml | head -1 | xargs grep -m1 "Your OTP is"
```

`.playwright-mail/` is gitignored.

**With the dev database (`.env`): in the real inbox.** No outbox is
possible, so the code is sent through the Gmail account in `EMAIL_USER` /
`EMAIL_PASS` to the plus-addressed email. With most providers (Gmail, Google
Workspace, Fastmail, Outlook.com) it arrives in the `QA_EMAIL_BASE` inbox
itself. `QA_EMAIL_BASE` must therefore be an inbox the tester can read.
