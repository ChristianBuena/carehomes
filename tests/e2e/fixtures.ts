import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { signToken } from "@/lib/jwt";
import type { Page } from "@playwright/test";
import { readdir, readFile, rm } from "node:fs/promises";
import { parseMail, type ParsedMail } from "../helpers/mail";

const execFileP = promisify(execFile);
const CLI_PATH = path.resolve(__dirname, "db-cli.ts");
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");

async function run<T = unknown>(op: string, args?: Record<string, unknown>): Promise<T> {
  const { stdout } = await execFileP("npx", ["tsx", CLI_PATH, JSON.stringify({ op, args })], {
    cwd: PROJECT_ROOT,
    env: process.env,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout ? JSON.parse(stdout) : (null as T);
}

type Org = { id: string; name: string };
type User = { id: string; email: string; role: "MEMBER" | "MODERATOR" | "ADMIN"; organizationId: string | null };
type Facility = { id: string; slug: string; name: string; createdById: string | null; organizationId: string | null };

/** Empties the test database and the mail outbox, so each test starts with no data and no mail. */
export const resetDb = async () => {
  await run<void>("reset");
  const outbox = process.env.E2E_MAIL_OUTBOX_DIR;
  if (outbox) await rm(outbox, { recursive: true, force: true });
};
export const createOrg = (args?: { name?: string }) => run<Org>("createOrg", args);
export const createMembership = (args: {
  organizationId: string;
  plan?: "NONE" | "TIER_A" | "TIER_B" | "TIER_C";
  status?: "ACTIVE" | "INACTIVE" | "PAST_DUE" | "CANCELED";
  stripeCustomerId?: string;
}) => run("createMembership", args);
export const createUser = (args: {
  organizationId?: string | null;
  role?: "MEMBER" | "MODERATOR" | "ADMIN";
  email?: string;
  name?: string;
  password?: string;
}) =>
  run<User>("createUser", args);
export const createFacility = (args?: { organizationId?: string | null; createdById?: string | null; name?: string; deletedAt?: string | null }) =>
  run<Facility>("createFacility", args);

type RebuttalStatus = "PENDING" | "APPROVED" | "REJECTED" | "REQUEST_FIX";
type Rebuttal = { id: string; title: string; status: RebuttalStatus };

export const createRebuttal = (args: { userId: string; facilityId?: string | null; status?: RebuttalStatus; title?: string }) =>
  run<Rebuttal>("createRebuttal", args);
export const softDeleteFacility = (id: string) => run("softDeleteFacility", { id });
export const setRebuttalStatus = (id: string, status: RebuttalStatus) => run("setRebuttalStatus", { id, status });
export const countRebuttals = () => run<number>("countRebuttals");
export const setRebuttalDocs = (id: string, documentUrl: string | null, watermarkedUrl: string | null) =>
  run("setRebuttalDocs", { id, documentUrl, watermarkedUrl });

export const listAccessReviews = (userId: string) =>
  run<Array<{ reviewerId: string | null; decision: string; notes: string | null }>>("listAccessReviews", { userId });

export const listShareLinks = (userId: string) =>
  run<Array<{ expiry: string; expiresAt: string | null }>>("listShareLinks", { userId });

export const revokeShareLink = (id: string) => run("revokeShareLink", { id });

export const setRebuttalWatermark = (id: string, watermarkStatus: "APPLIED" | "FAILED" | null, watermarkError: string | null) =>
  run("setRebuttalWatermark", { id, watermarkStatus, watermarkError });
export const getRebuttalWatermark = (id: string) =>
  run<{ watermarkStatus: string | null; watermarkError: string | null }>("getRebuttalWatermark", { id });

type MemberFile = { id: string; filename: string; fileUrl: string };
type ShareLink = { id: string; token: string };

export const createMemberFile = (args: { userId: string; filename?: string; fileSize?: number }) => run<MemberFile>("createMemberFile", args);
export const createShareLink = (args: {
  userId: string;
  shareAll?: boolean;
  fileIds?: string[];
  expiresAt?: string | null;
  revokedAt?: string | null;
}) => run<ShareLink>("createShareLink", args);

/**
 * E2E scope note: driving the real login+OTP form would need either a real
 * email provider (forbidden) or re-deriving the OTP through the UI, which
 * tests/integration/auth.test.ts already covers exhaustively with a mocked
 * mailer. For E2E we seed the DB directly and inject a real, validly-signed
 * auth-token cookie — this still exercises the REAL page, REAL middleware,
 * and REAL Prisma-backed rendering logic; only the login FORM itself is
 * skipped.
 */
export async function loginAs(page: Page, user: User) {
  const token = await signToken({
    userId: user.id,
    email: user.email,
    role: user.role,
    orgId: user.organizationId ?? "",
  });
  await page.context().addCookies([
    { name: "auth-token", value: token, domain: "localhost", path: "/", httpOnly: true, sameSite: "Lax" },
  ]);
}

// ── Login with password + emailed code, Stripe (code-finish) ────────────────
// The app servers run with MAIL_OUTBOX_DIR and STRIPE_API_BASE_URL set (see
// tests/e2e/servers.ts): mail is composed by nodemailer and written to disk,
// Stripe calls go to tests/e2e/mock-stripe-server.ts. Nothing leaves the machine.

export const createUserWithPassword = (args: {
  organizationId?: string | null;
  role?: "MEMBER" | "MODERATOR" | "ADMIN";
  email?: string;
  name?: string;
  password: string;
}) => run<User>("createUserWithPassword", args);
export const expireOtps = (email: string) => run("expireOtps", { email });
export const getMembership = (organizationId: string) =>
  run<{ plan: string; status: string; maxFacilities: number; stripeCustomerId: string | null; stripeSubscriptionId: string | null } | null>(
    "getMembership",
    { organizationId }
  );
export const getRebuttalStatus = (id: string) => run<{ status: RebuttalStatus } | null>("getRebuttalStatus", { id });
export const findRebuttalByTitle = (title: string) =>
  run<{ id: string; status: RebuttalStatus; facilityId: string | null } | null>("findRebuttalByTitle", { title });

function outboxDir(): string {
  const dir = process.env.E2E_MAIL_OUTBOX_DIR;
  if (!dir) throw new Error("E2E_MAIL_OUTBOX_DIR is not set (see playwright.config.ts)");
  return dir;
}

/** Every email written to the outbox for `to`, oldest first. */
export async function emailsTo(to: string): Promise<ParsedMail[]> {
  const dir = outboxDir();
  let names: string[] = [];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".eml")).sort();
  } catch {
    return [];
  }
  const mails = await Promise.all(names.map(async (n) => parseMail(await readFile(path.join(dir, n), "utf8"))));
  return mails.filter((m) => m.headers.to === to);
}

/** Waits for the newest login-code email to `to` beyond `seen` and returns the code. */
export async function waitForLoginCode(to: string, seen = 0, timeoutMs = 15000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const mails = await emailsTo(to);
    if (mails.length > seen) {
      const code = /Your OTP is: (\d{6})/.exec(mails.at(-1)!.text)?.[1];
      if (code) return code;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no login-code email reached the outbox for ${to}`);
}

export async function mockStripeCalls(): Promise<{ method: string; path: string; params: Record<string, string> }[]> {
  const base = process.env.E2E_MOCK_STRIPE_URL;
  if (!base) throw new Error("E2E_MOCK_STRIPE_URL is not set (see playwright.config.ts)");
  return (await fetch(`${base}/__log`)).json();
}

/** Signs in through the real form: password, then the code from the outbox. */
export async function signInWithCode(page: Page, email: string, password: string) {
  const before = (await emailsTo(email)).length;
  await page.goto("/login");
  await page.getByPlaceholder("you@example.com").fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Login" }).click();
  await page.getByText("Enter the 6-digit code sent to your email").waitFor();
  const code = await waitForLoginCode(email, before);
  await page.getByPlaceholder("123456").fill(code);
  await page.waitForURL(/\/dashboard/);
}
