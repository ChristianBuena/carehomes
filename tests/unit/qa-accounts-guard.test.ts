/**
 * scripts/create-qa-accounts.ts must never run against production.
 *
 * The subprocess tests run the REAL script with a production-looking
 * DATABASE_URL. The host does not resolve (.invalid is reserved), so even a
 * broken guard could not reach any database: the assertions prove the script
 * exits on configuration alone, before it connects.
 */
import { describe, it, expect } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs";
import {
  assertSafeQaTarget,
  qaEmail,
  QaConfigError,
  QA_ACCOUNTS,
  QA_PASSWORD_FILE,
  readEmailBase,
} from "../../scripts/qa-accounts-config";

const execFileP = promisify(execFile);
const ROOT = path.resolve(__dirname, "..", "..");
const PROD_LIKE_DB = "postgresql://app:secret@carehomes-prod.db.invalid:5432/carehomes"; // secret-scan:allow (test fixture)

describe("assertSafeQaTarget", () => {
  it.each([
    ["postgresql://u:p@localhost:5432/carehomes", "localhost"],
    ["postgresql://u:p@127.0.0.1:5432/carehomes", "localhost"],
    ["postgresql://u:p@[::1]:5432/carehomes", "localhost"],
    ["postgresql://u:p@db:5432/carehomes_test", "*_test database"],
  ])("allows %s (%s)", (DATABASE_URL, reason) => {
    expect(assertSafeQaTarget({ DATABASE_URL }).reason).toBe(reason);
  });

  it.each([
    PROD_LIKE_DB,
    "postgresql://u:p@prod.example.com:5432/carehomes_test_backup",
    "postgresql://carehomes_test@prod.example.com:5432/carehomes",
    "postgresql://u:p@localhost.example.com:5432/carehomes",
    "mysql://u:p@localhost:3306/carehomes",
    "not a url",
  ])("refuses %s", (DATABASE_URL) => {
    expect(() => assertSafeQaTarget({ DATABASE_URL })).toThrow(QaConfigError);
  });

  it("refuses a missing or blank DATABASE_URL", () => {
    expect(() => assertSafeQaTarget({})).toThrow(/not set/);
    expect(() => assertSafeQaTarget({ DATABASE_URL: "  " })).toThrow(/not set/);
  });

  it("refuses NODE_ENV=production even for localhost and *_test databases", () => {
    for (const DATABASE_URL of ["postgresql://u:p@localhost:5432/x", "postgresql://u:p@localhost:5432/carehomes_test"]) {
      expect(() => assertSafeQaTarget({ NODE_ENV: "production", DATABASE_URL })).toThrow(/production/);
    }
  });

  it("allows a host only when it is listed exactly in QA_ALLOWED_DB_HOSTS", () => {
    const DATABASE_URL = "postgresql://u:p@qa-db.internal:5432/carehomes";
    expect(() => assertSafeQaTarget({ DATABASE_URL })).toThrow(QaConfigError);
    expect(() => assertSafeQaTarget({ DATABASE_URL, QA_ALLOWED_DB_HOSTS: "other.internal" })).toThrow(QaConfigError);
    expect(() => assertSafeQaTarget({ DATABASE_URL, QA_ALLOWED_DB_HOSTS: "qa-db" })).toThrow(QaConfigError);
    expect(assertSafeQaTarget({ DATABASE_URL, QA_ALLOWED_DB_HOSTS: "other.internal, QA-DB.internal" }).reason).toBe(
      "listed in QA_ALLOWED_DB_HOSTS"
    );
  });
});

describe("QA emails", () => {
  it("plus-addresses every account into QA_EMAIL_BASE", () => {
    const base = readEmailBase({ QA_EMAIL_BASE: "Tester@Example.org" });
    expect(qaEmail(base, "qa-admin")).toBe("tester+qa-admin@example.org");
    const emails = QA_ACCOUNTS.map((a) => qaEmail(base, a.key));
    expect(new Set(emails).size).toBe(QA_ACCOUNTS.length);
  });

  it("requires a plain QA_EMAIL_BASE", () => {
    expect(() => readEmailBase({})).toThrow(/QA_EMAIL_BASE is not set/);
    for (const QA_EMAIL_BASE of ["not-an-email", "a+tag@example.org", "a@b@example.org", "a@example.org, b@example.org"]) {
      expect(() => readEmailBase({ QA_EMAIL_BASE })).toThrow(QaConfigError);
    }
  });
});

describe("qa-accounts.local", () => {
  it("is gitignored", () => {
    const out = execFileSync("git", ["check-ignore", QA_PASSWORD_FILE], { cwd: ROOT, encoding: "utf8" });
    expect(out.trim()).toBe(QA_PASSWORD_FILE);
  });
});

describe("scripts/create-qa-accounts.ts as a process (exits before connecting)", () => {
  async function runScript(env: { NODE_ENV: "development" | "production"; DATABASE_URL: string }) {
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("QA_"))
    ) as Record<string, string>;
    try {
      const { stdout, stderr } = await execFileP("npx", ["tsx", "scripts/create-qa-accounts.ts"], {
        cwd: ROOT,
        env: { ...baseEnv, QA_ALLOWED_DB_HOSTS: "", QA_EMAIL_BASE: "tester@example.org", ...env },
        timeout: 60000,
      });
      return { code: 0, out: stdout + stderr };
    } catch (e) {
      const err = e as { code?: number; stdout?: string; stderr?: string };
      return { code: err.code ?? -1, out: (err.stdout ?? "") + (err.stderr ?? "") };
    }
  }

  it("a production-looking DATABASE_URL: exits 1 with a refusal and never connects", async () => {
    const before = fs.existsSync(path.join(ROOT, QA_PASSWORD_FILE)) ? fs.statSync(path.join(ROOT, QA_PASSWORD_FILE)).mtimeMs : null;
    const r = await runScript({ NODE_ENV: "development", DATABASE_URL: PROD_LIKE_DB });
    expect(r.code).toBe(1);
    expect(r.out).toContain("QA accounts aborted: Refusing to run");
    expect(r.out).not.toContain("target database");
    expect(r.out).not.toContain("QA accounts failed"); // would mean it got as far as connecting
    expect(r.out).not.toContain("secret");
    const after = fs.existsSync(path.join(ROOT, QA_PASSWORD_FILE)) ? fs.statSync(path.join(ROOT, QA_PASSWORD_FILE)).mtimeMs : null;
    expect(after).toBe(before);
  }, 90000);

  it("NODE_ENV=production: exits 1 even with a local database", async () => {
    const r = await runScript({ NODE_ENV: "production", DATABASE_URL: "postgresql://u:p@127.0.0.1:1/carehomes_test" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("QA accounts aborted: Refusing to run: NODE_ENV is production");
  }, 90000);
});
