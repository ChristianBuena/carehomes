/**
 * Dockerfile and docker-compose.yml (docs/DEPLOY.md):
 * - every NEXT_PUBLIC_* variable the code reads is a build argument (they are
 *   inlined at build time; .dockerignore keeps .env out of the build);
 * - no server secret is a build argument or baked into an image layer;
 * - the image runs as a non-root user and has a health check.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");
const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
const compose = fs.readFileSync(path.join(ROOT, "docker-compose.yml"), "utf8");
const dockerignore = fs.readFileSync(path.join(ROOT, ".dockerignore"), "utf8");

function publicVarsReadByCode(): string[] {
  const files = execFileSync("git", ["ls-files", "src", "next.config.ts"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => /\.(ts|tsx)$/.test(f) && !f.startsWith("src/generated/"));
  const vars = new Set<string>();
  for (const f of files) {
    for (const m of fs.readFileSync(path.join(ROOT, f), "utf8").matchAll(/process\.env\.(NEXT_PUBLIC_[A-Z0-9_]+)/g)) vars.add(m[1]);
  }
  return [...vars].sort();
}

const SERVER_SECRETS = [
  "JWT_SECRET", "EMAIL_USER", "EMAIL_PASS", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET",
  "CLOUDINARY_API_SECRET", "UPLOADTHING_TOKEN", "SENTRY_DSN", "POSTGRES_PASSWORD", "DATABASE_URL",
];

describe("Dockerfile", () => {
  it("finds the public variables the code reads (sanity)", () => {
    expect(publicVarsReadByCode()).toEqual(expect.arrayContaining(["NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME", "NEXT_PUBLIC_GA_MEASUREMENT_ID", "NEXT_PUBLIC_NOTION_KB_URL"]));
  });

  it.each(publicVarsReadByCode())("declares %s as a build ARG and ENV, and compose passes it", (v) => {
    expect(dockerfile).toMatch(new RegExp(`^ARG ${v}$`, "m"));
    expect(dockerfile).toMatch(new RegExp(`${v}=\\$\\{${v}\\}`));
    expect(compose).toMatch(new RegExp(`^\\s+${v}: \\$\\{${v}`, "m"));
  });

  it.each(SERVER_SECRETS)("%s is never a build ARG or an image ENV", (v) => {
    expect(dockerfile).not.toMatch(new RegExp(`^ARG ${v}\\b`, "m"));
    expect(dockerfile).not.toMatch(new RegExp(`^ENV[^\\n]*\\b${v}=`, "m"));
    expect(dockerfile).not.toMatch(new RegExp(`^\\s+${v}=\\$`, "m"));
    const args = compose.split(/\n\s+args:\n/)[1]?.split(/\n\s+secrets:\n/)[0] ?? "";
    expect(args).not.toMatch(new RegExp(`^\\s+${v}:`, "m"));
  });

  it("DATABASE_URL reaches the build only as a BuildKit secret mount", () => {
    expect(dockerfile).toContain("--mount=type=secret,id=database_url");
    expect(compose).toMatch(/secrets:\n\s+database_url:\n\s+environment: BUILD_DATABASE_URL/);
  });

  it("the runtime image runs as a non-root user with a health check on /api/health", () => {
    const runner = dockerfile.slice(dockerfile.lastIndexOf("FROM "));
    expect(runner).toMatch(/^USER app$/m);
    expect(runner).toMatch(/HEALTHCHECK[\s\S]*\/api\/health/);
  });

  it("the runtime image can run the retention cleanup one-off (docs/DEPLOY.md 9.2)", () => {
    const runner = dockerfile.slice(dockerfile.lastIndexOf("FROM "));
    for (const p of ["scripts", "src", "tsconfig.json"]) {
      expect(runner, p).toMatch(new RegExp(`^COPY --from=builder --chown=app:app /app/${p} \\./${p}$`, "m"));
    }
  });

  it(".dockerignore keeps env files out of the build context", () => {
    for (const f of [".env", ".env.local", ".env.production", ".env.test"]) expect(dockerignore).toMatch(new RegExp(`^${f.replace(".", "\\.")}$`, "m"));
  });

  it("the Node version matches CI", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const ciNode = /node-version: (\d+)/.exec(ci)?.[1];
    expect([...dockerfile.matchAll(/^FROM node:(\d+)-/gm)].map((m) => m[1])).toEqual([ciNode, ciNode]);
  });

  it("ClamAV is opt-in (profile) and not reachable from outside the compose network", () => {
    const block = compose.slice(compose.indexOf("\n  clamav:"), compose.indexOf("\nsecrets:"));
    expect(block).toMatch(/profiles: \["scanning"\]/);
    expect(block).not.toMatch(/^\s+ports:/m);
    expect(block).toMatch(/image: clamav\/clamav:\d+\.\d+/);
  });
});
