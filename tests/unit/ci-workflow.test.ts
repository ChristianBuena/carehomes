/**
 * The CI workflow must run every required gate on every pull request, against
 * a database named carehomes_test, with placeholder values only.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { scanText } from "../../scripts/secret-scan";

const ROOT = path.resolve(__dirname, "..", "..");
const FILE = ".github/workflows/ci.yml";
const text = fs.readFileSync(path.join(ROOT, FILE), "utf8");

describe("GitHub Actions CI workflow", () => {
  it("runs on every pull request", () => {
    expect(text).toMatch(/^on:\s*\n\s+pull_request:/m);
  });

  it.each([
    ["prisma validate", /prisma validate/],
    ["migrations on the CI database", /npm run test:db:migrate/],
    ["tsc", /npx tsc --noEmit/],
    ["lint", /npm run lint/],
    ["build", /npm run build/],
    ["Vitest", /npm test\b/],
    ["secret scan", /npm run scan:secrets/],
  ])("runs %s", (_name, re) => {
    expect(text).toMatch(re);
  });

  it("uses only a carehomes_test database (tests/setup.ts refuses anything else)", () => {
    const urls = text.match(/postgres(?:ql)?:\/\/[^\s"]+/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(u.endsWith("/carehomes_test")).toBe(true);
  });

  it("references no repository secret and has read-only permissions", () => {
    expect(text).not.toContain("secrets.");
    expect(text).toMatch(/permissions:\s*\n\s+contents: read/);
  });

  it("passes the secret scanner", () => {
    expect(scanText(text, FILE)).toEqual([]);
  });
});
