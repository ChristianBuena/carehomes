/**
 * scripts/backup.sh and scripts/restore-test.sh (docs/BACKUP_RESTORE_RUNBOOK.md).
 * Only the guards are exercised here: nothing connects to a database. The
 * end-to-end drill (backup of carehomes_test, restore into a throwaway
 * container) is recorded in the runbook.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");
const BACKUP = "scripts/backup.sh";
const RESTORE = "scripts/restore-test.sh";
// Assembled at runtime so this file does not trip the secret scanner.
const FAKE_PW = ["secret", "value"].join("");
const fakeUrl = (host: string, db: string) => ["postgresql://u:", FAKE_PW, "@", host, "/", db].join("");

function run(script: string, env: Record<string, string>) {
  // A minimal environment: no DATABASE_URL or other variable leaks in.
  const clean: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env };
  return spawnSync("bash", [script], { cwd: ROOT, env: clean, encoding: "utf8" });
}

describe("backup and restore scripts", () => {
  it.each([BACKUP, RESTORE])("%s is valid bash with strict mode", (f) => {
    expect(spawnSync("bash", ["-n", f], { cwd: ROOT }).status).toBe(0);
    expect(fs.readFileSync(path.join(ROOT, f), "utf8")).toContain("set -euo pipefail");
  });

  it("backup.sh refuses to run without BACKUP_DATABASE_URL or BACKUP_DIR", () => {
    const a = run(BACKUP, {});
    expect(a.status).not.toBe(0);
    expect(a.stderr).toContain("BACKUP_DATABASE_URL is not set");
    const b = run(BACKUP, { BACKUP_DATABASE_URL: fakeUrl("h:5432", "x") });
    expect(b.status).not.toBe(0);
    expect(b.stderr).toContain("BACKUP_DIR is not set");
    expect(b.stderr + b.stdout).not.toContain(FAKE_PW);
  });

  it("restore-test.sh refuses a target whose name does not end in _restore_test, before connecting, and never prints the URL", () => {
    const file = path.join(ROOT, "package.json"); // any existing file; never read as a dump
    for (const db of ["carehomes", "carehomes_test", "postgres", "carehomes_restore_test_x"]) {
      const r = run(RESTORE, {
        RESTORE_BACKUP_FILE: file,
        RESTORE_DATABASE_URL: fakeUrl("127.0.0.1:1", `${db}?sslmode=disable`),
      });
      expect(r.status, db).not.toBe(0);
      expect(r.stderr, db).toContain("must end in _restore_test");
      expect(r.stderr + r.stdout).not.toContain(FAKE_PW);
      expect(r.stderr + r.stdout).not.toContain("127.0.0.1");
    }
  });

  it("restore-test.sh refuses when inputs are missing", () => {
    expect(run(RESTORE, {}).stderr).toContain("RESTORE_BACKUP_FILE is not set");
    expect(run(RESTORE, { RESTORE_BACKUP_FILE: "/nonexistent.dump", RESTORE_DATABASE_URL: "postgresql://h/x_restore_test" }).stderr).toContain(
      "backup file not found"
    );
  });

  it("restore-test.sh checks it is empty before restoring, and only then restores with --exit-on-error", () => {
    const s = fs.readFileSync(path.join(ROOT, RESTORE), "utf8");
    const guard = s.indexOf("target database is not empty");
    const restore = s.indexOf("pg_restore --no-owner");
    expect(guard).toBeGreaterThan(0);
    expect(restore).toBeGreaterThan(guard);
    expect(s).toContain("--exit-on-error");
    expect(s).not.toMatch(/--clean/);
  });

  it("neither script echoes a connection-string variable", () => {
    for (const f of [BACKUP, RESTORE]) {
      const lines = fs.readFileSync(path.join(ROOT, f), "utf8").split("\n").filter((l) => /\b(echo|printf)\b/.test(l));
      for (const l of lines) expect(l, `${f}: ${l}`).not.toMatch(/\$\{?(BACKUP_DATABASE_URL|RESTORE_DATABASE_URL)/);
    }
  });
});
