/**
 * Configuration and safety guard for scripts/create-qa-accounts.ts.
 *
 * Pure functions only (no database, no file system) so the guard can be
 * unit-tested and runs BEFORE any database connection is created.
 *
 *   QA_EMAIL_BASE          inbox the accounts plus-address into
 *                          (tester@example.org -> tester+qa-admin@example.org)
 *   QA_ALLOWED_DB_HOSTS    optional, comma-separated extra hosts that count as
 *                          safe (a shared staging/QA server, for example)
 *
 * The script refuses to run when NODE_ENV is production, or when DATABASE_URL
 * points anywhere other than localhost, a *_test database, or a host in
 * QA_ALLOWED_DB_HOSTS.
 */
import type { MembershipPlan, MembershipStatus, Role } from "../src/generated/prisma/enums";

export class QaConfigError extends Error {}

type Env = Record<string, string | undefined>;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export type QaTarget = { host: string; database: string; reason: string };

/** Throws QaConfigError unless DATABASE_URL is a safe QA target. */
export function assertSafeQaTarget(env: Env): QaTarget {
  if (env.NODE_ENV === "production") {
    throw new QaConfigError("Refusing to run: NODE_ENV is production.");
  }

  const raw = env.DATABASE_URL?.trim();
  if (!raw) {
    throw new QaConfigError("Refusing to run: DATABASE_URL is not set.");
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new QaConfigError("Refusing to run: DATABASE_URL is not a valid URL.");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new QaConfigError("Refusing to run: DATABASE_URL is not a PostgreSQL URL.");
  }

  const host = url.hostname.toLowerCase();
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  } catch {
    throw new QaConfigError("Refusing to run: DATABASE_URL has an unreadable database name.");
  }

  const allowed = (env.QA_ALLOWED_DB_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

  if (LOCAL_HOSTS.has(host)) return { host, database, reason: "localhost" };
  if (/_test$/.test(database)) return { host, database, reason: "*_test database" };
  if (allowed.includes(host)) return { host, database, reason: "listed in QA_ALLOWED_DB_HOSTS" };

  throw new QaConfigError(
    `Refusing to run: DATABASE_URL host "${host}" is not localhost, database "${database}" is not a *_test database, ` +
      "and the host is not listed in QA_ALLOWED_DB_HOSTS."
  );
}

/** Returns the QA_EMAIL_BASE split into local part and domain. */
export function readEmailBase(env: Env): { local: string; domain: string } {
  const base = env.QA_EMAIL_BASE?.trim().toLowerCase();
  if (!base) {
    throw new QaConfigError("QA_EMAIL_BASE is not set (for example QA_EMAIL_BASE=tester@example.org).");
  }
  const match = /^([^\s@+,;:<>()"\\[\]]+)@([^\s@,;:<>()"\\[\]]+\.[^\s@,;:<>()"\\[\]]+)$/.exec(base);
  if (!match) {
    throw new QaConfigError("QA_EMAIL_BASE must be a plain address with no '+' tag, like tester@example.org.");
  }
  return { local: match[1], domain: match[2] };
}

export function qaEmail(base: { local: string; domain: string }, key: string): string {
  return `${base.local}+${key}@${base.domain}`;
}

// ─── What the script creates ────────────────────────────────────────────────

export type QaOrgKey = "alpha" | "a" | "b" | "c" | "d" | "e";

export type QaOrg = {
  key: QaOrgKey;
  name: string;
  plan: MembershipPlan;
  status: MembershipStatus;
};

export const QA_ORGS: readonly QaOrg[] = [
  { key: "alpha", name: "QA Org Alpha", plan: "TIER_C", status: "ACTIVE" },
  { key: "a", name: "QA Org A", plan: "TIER_A", status: "ACTIVE" },
  { key: "b", name: "QA Org B", plan: "TIER_B", status: "ACTIVE" },
  { key: "c", name: "QA Org C", plan: "TIER_C", status: "ACTIVE" },
  { key: "d", name: "QA Org D", plan: "NONE", status: "INACTIVE" },
  { key: "e", name: "QA Org E", plan: "TIER_B", status: "PAST_DUE" },
];

export type QaAccount = {
  key: string;
  name: string;
  role: Role;
  org: QaOrgKey | null;
  /** Facilities this user claims (created with createdById = this user). */
  facilities: number;
};

export const QA_ACCOUNTS: readonly QaAccount[] = [
  { key: "qa-admin", name: "QA Admin", role: "ADMIN", org: "alpha", facilities: 0 },
  { key: "qa-moderator", name: "QA Moderator", role: "MODERATOR", org: "alpha", facilities: 0 },
  { key: "qa-member-a", name: "QA Member A", role: "MEMBER", org: "a", facilities: 1 },
  { key: "qa-member-b1", name: "QA Member B1", role: "MEMBER", org: "b", facilities: 2 },
  { key: "qa-member-b2", name: "QA Member B2", role: "MEMBER", org: "b", facilities: 1 },
  { key: "qa-member-c", name: "QA Member C", role: "MEMBER", org: "c", facilities: 10 },
  { key: "qa-member-none", name: "QA Member None", role: "MEMBER", org: "d", facilities: 0 },
  { key: "qa-member-pastdue", name: "QA Member PastDue", role: "MEMBER", org: "e", facilities: 0 },
  { key: "qa-no-org", name: "QA No Org", role: "MEMBER", org: null, facilities: 0 },
];

/** Unclaimed facilities any tester can claim or browse. */
export const QA_UNCLAIMED_FACILITIES = 3;

/** Every QA facility slug starts with this, so --reset can find them. */
export const QA_FACILITY_SLUG_PREFIX = "qa-facility-";

/** Every QA rebuttal title starts with this, so it is easy to spot in the queue. */
export const QA_REBUTTAL_TITLE_PREFIX = "[QA] ";

/** The gitignored file the passwords are written to (never printed). */
export const QA_PASSWORD_FILE = "qa-accounts.local";
