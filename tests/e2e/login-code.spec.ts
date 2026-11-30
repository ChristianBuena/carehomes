/**
 * Sign-in through the real /login form: password, then the 6-digit code from
 * the emailed message. The server composes the email with nodemailer and
 * writes it to the test outbox (MAIL_OUTBOX_DIR, tests/e2e/servers.ts); the
 * test reads the code from there, exactly as a user reads it from their inbox.
 */
import { test, expect, type Page } from "@playwright/test";
import {
  resetDb,
  createOrg,
  createMembership,
  createUserWithPassword,
  emailsTo,
  waitForLoginCode,
  expireOtps,
  signInWithCode,
} from "./fixtures";

const PASSWORD = "correct-horse-42";

test.beforeEach(async () => {
  await resetDb();
});

async function member(email: string) {
  const org = await createOrg();
  await createMembership({ organizationId: org.id, plan: "TIER_A", status: "ACTIVE" });
  return createUserWithPassword({ organizationId: org.id, role: "MEMBER", email, password: PASSWORD });
}

async function submitPassword(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("you@example.com").fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Login" }).click();
}

async function hasSession(page: Page) {
  return (await page.context().cookies()).some((c) => c.name === "auth-token" && c.value !== "");
}

/** A 6-digit code guaranteed to differ from `code`. */
const wrong = (code: string, n = 0) => String((Number(code) + 1 + n) % 1_000_000).padStart(6, "0");

test("password plus the emailed code signs the user in", async ({ page }) => {
  test.setTimeout(90000);
  const user = await member("code-ok@example.com");

  await signInWithCode(page, user.email, PASSWORD);

  await expect(page).toHaveURL(/\/dashboard/);
  expect(await hasSession(page)).toBe(true);
  const [mail] = await emailsTo(user.email);
  expect(mail.headers.subject).toBe("Your CareHomesSupportDocs.org Verification Code");
  // The code is in the email only, never in the page.
  const code = /Your OTP is: (\d{6})/.exec(mail.text)![1];
  expect(await page.content()).not.toContain(code);
});

test("a wrong code is refused, the user stays signed out, and the right code still works", async ({ page }) => {
  test.setTimeout(90000);
  const user = await member("code-wrong@example.com");

  await submitPassword(page, user.email, PASSWORD);
  await page.getByText("Enter the 6-digit code sent to your email").waitFor();
  const code = await waitForLoginCode(user.email);

  await page.getByPlaceholder("123456").fill(wrong(code));
  await expect(page.getByText("Invalid or expired OTP")).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
  expect(await hasSession(page)).toBe(false);

  await page.getByPlaceholder("123456").fill(code);
  await page.waitForURL(/\/dashboard/);
  expect(await hasSession(page)).toBe(true);
});

test("an expired code is refused", async ({ page }) => {
  test.setTimeout(90000);
  const user = await member("code-expired@example.com");

  await submitPassword(page, user.email, PASSWORD);
  await page.getByText("Enter the 6-digit code sent to your email").waitFor();
  const code = await waitForLoginCode(user.email);
  await expireOtps(user.email);

  await page.getByPlaceholder("123456").fill(code);
  await expect(page.getByText("Invalid or expired OTP")).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
  expect(await hasSession(page)).toBe(false);
});

test("five wrong codes burn the code: the right one no longer works", async ({ page }) => {
  test.setTimeout(90000);
  const user = await member("code-burn@example.com");

  await submitPassword(page, user.email, PASSWORD);
  await page.getByText("Enter the 6-digit code sent to your email").waitFor();
  const code = await waitForLoginCode(user.email);
  const input = page.getByPlaceholder("123456");

  for (let i = 0; i < 5; i++) {
    await input.fill(wrong(code, i));
    await expect(page.getByText("Invalid or expired OTP")).toBeVisible();
  }
  await input.fill(code);
  await expect(page.getByText("Invalid or expired OTP")).toBeVisible();
  expect(await hasSession(page)).toBe(false);
});

test("five wrong passwords lock the sign-in, even for the right password, and no code is sent", async ({ page }) => {
  test.setTimeout(90000);
  const user = await member("lockout@example.com");

  for (let i = 1; i <= 4; i++) {
    await submitPassword(page, user.email, `wrong-password-${i}`);
    await expect(page.getByText("Invalid credentials")).toBeVisible();
  }
  await submitPassword(page, user.email, "wrong-password-5");
  await expect(page.getByText(/Too many failed login attempts\. Try again in 15 minute/)).toBeVisible();

  await submitPassword(page, user.email, PASSWORD);
  await expect(page.getByText(/Too many failed login attempts/)).toBeVisible();
  await expect(page.getByText("Enter the 6-digit code sent to your email")).toHaveCount(0);
  expect(await emailsTo(user.email)).toHaveLength(0);
  expect(await hasSession(page)).toBe(false);
});

test("an account with no organization sees a clear message after the code, and is not signed in", async ({ page }) => {
  test.setTimeout(90000);
  const user = await createUserWithPassword({ organizationId: null, role: "MEMBER", email: "no-org@example.com", password: PASSWORD });

  await submitPassword(page, user.email, PASSWORD);
  await page.getByText("Enter the 6-digit code sent to your email").waitFor();
  const code = await waitForLoginCode(user.email);
  await page.getByPlaceholder("123456").fill(code);

  await expect(page.getByText(/Your account is not linked to an organization yet/)).toBeVisible();
  await expect(page.getByText(/server error|Internal/i)).toHaveCount(0);
  await expect(page).toHaveURL(/\/login/);
  expect(await hasSession(page)).toBe(false);
});
