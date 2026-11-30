/**
 * One full member workflow and one full admin workflow, through the real UI
 * from the sign-in form onwards (password + emailed code, read from the test
 * outbox). Business rule under test: a rebuttal reaches the public facility
 * page only after approval.
 */
import { test, expect, type Page } from "@playwright/test";
import {
  resetDb,
  createOrg,
  createMembership,
  createUserWithPassword,
  createFacility,
  createRebuttal,
  signInWithCode,
  findRebuttalByTitle,
  getRebuttalStatus,
  emailsTo,
} from "./fixtures";

const PASSWORD = "workflow-pass-77";
const visible = { visible: true } as const;

test.beforeEach(async () => {
  await resetDb();
});

async function logout(page: Page) {
  await page.getByRole("button", { name: "Logout" }).filter(visible).first().click();
  await page.waitForURL((u) => !u.pathname.startsWith("/dashboard"));
  await page.goto("/dashboard");
  await page.waitForURL(/\/login/);
}

test("member: sign in with code, submit a rebuttal, see it pending and not public, sign out", async ({ page }) => {
  test.setTimeout(180000);
  const org = await createOrg();
  await createMembership({ organizationId: org.id, plan: "TIER_A", status: "ACTIVE" });
  const member = await createUserWithPassword({ organizationId: org.id, role: "MEMBER", email: "wf-member@example.com", password: PASSWORD });
  const facility = await createFacility({ organizationId: org.id, createdById: member.id, name: "Workflow Member Facility" });
  const moderatorOrg = await createOrg({ name: "Moderation Team" });
  const moderator = await createUserWithPassword({ organizationId: moderatorOrg.id, role: "MODERATOR", email: "wf-moderator@example.com", password: "unused-pass-2" });
  const title = "Workflow response to citation 4410";

  await signInWithCode(page, member.email, PASSWORD);

  await page.goto("/dashboard/rebuttals/new");
  await page.getByLabel("Rebuttal Title").fill(title);
  await page.getByLabel("Target Facility").selectOption(facility.id);
  await page.getByLabel("Rebuttal Content").fill("The cited condition was corrected the same day; logs attached on request.");
  await page.getByRole("checkbox", { name: /I have redacted all sensitive information/ }).check();
  await page.getByRole("button", { name: "Submit for Review" }).click();

  await page.waitForURL(/\/dashboard\/rebuttals\?success=true/);
  await expect(page.getByText("Rebuttal submitted!").filter(visible)).toBeVisible();
  await expect(page.getByText(title).filter(visible)).toBeVisible();
  await expect(page.getByText("Pending Review").filter(visible).first()).toBeVisible();

  const saved = await findRebuttalByTitle(title);
  expect(saved).toMatchObject({ status: "PENDING", facilityId: facility.id });

  // The dashboard form now emails moderators, like POST /api/rebuttal (small-fixes).
  await expect
    .poll(async () => (await emailsTo(moderator.email)).map((m) => m.headers.subject), { timeout: 15000 })
    .toEqual(["CareHomesSupportDocs.org — New Rebuttal Submitted for Review"]);
  expect((await emailsTo(moderator.email))[0].text).toContain(`Rebuttal Title: ${title}`);

  // Not approved yet: the public facility page must not show it.
  const pub = await page.request.get(`/facilities/${facility.slug}`);
  expect(pub.status()).toBe(200);
  expect(await pub.text()).not.toContain(title);

  await logout(page);
});

test("admin: sign in with code, approve a pending rebuttal, member is emailed, rebuttal goes public, sign out", async ({ page }) => {
  test.setTimeout(180000);
  const memberOrg = await createOrg();
  await createMembership({ organizationId: memberOrg.id, plan: "TIER_A", status: "ACTIVE" });
  const member = await createUserWithPassword({ organizationId: memberOrg.id, role: "MEMBER", email: "wf-author@example.com", password: "unused-pass-1" });
  const facility = await createFacility({ organizationId: memberOrg.id, createdById: member.id, name: "Workflow Admin Facility" });
  const rebuttal = await createRebuttal({ userId: member.id, facilityId: facility.id, status: "PENDING", title: "Workflow rebuttal awaiting approval" });

  // Like prisma/seed.ts: the admin belongs to an organization.
  const adminOrg = await createOrg({ name: "Platform Admin Org" });
  const admin = await createUserWithPassword({ organizationId: adminOrg.id, role: "ADMIN", email: "wf-admin@example.com", password: PASSWORD });

  const before = await page.request.get(`/facilities/${facility.slug}`);
  expect(await before.text()).not.toContain(rebuttal.title);

  await signInWithCode(page, admin.email, PASSWORD);

  await page.goto("/dashboard/moderation");
  await expect(page.getByRole("main").getByRole("heading", { name: "Moderation Queue" })).toBeVisible();
  await expect(page.getByText(rebuttal.title).filter(visible)).toBeVisible();
  await page.getByRole("button", { name: "Approve" }).filter(visible).first().click();

  await expect.poll(async () => (await getRebuttalStatus(rebuttal.id))?.status, { timeout: 60000 }).toBe("APPROVED");
  await expect(page.getByText(rebuttal.title).filter(visible)).toHaveCount(0, { timeout: 60000 });

  await expect
    .poll(async () => (await emailsTo(member.email)).map((m) => m.headers.subject), { timeout: 15000 })
    .toEqual(["CareHomesSupportDocs.org — Your Rebuttal Has Been Approved"]);

  const after = await page.request.get(`/facilities/${facility.slug}`);
  expect(after.status()).toBe(200);
  expect(await after.text()).toContain(rebuttal.title);

  await logout(page);
});

test("new member: sign up through the form, then sign in with the emailed code", async ({ page }) => {
  test.setTimeout(180000);
  const email = "wf-signup@example.com";
  const password = "Signup-Pass-77!";

  await page.goto("/auth/signup");
  await page.getByPlaceholder("John Doe").fill("Signup Owner");
  await page.getByPlaceholder("you@example.com").fill(email);
  await page.getByPlaceholder("At least 8 characters").fill(password);
  await page.getByPlaceholder("Repeat password").fill(password);
  await page.getByRole("button", { name: "Sign Up" }).click();

  await page.waitForURL(/\/auth\/login\?success=/);
  await expect(page.getByText("Account created successfully")).toBeVisible();
  // No email at signup: the first email is the login code.
  expect(await emailsTo(email)).toHaveLength(0);

  await signInWithCode(page, email, password);
  await expect(page).toHaveURL(/\/dashboard/);
  expect(await emailsTo(email)).toHaveLength(1);
});
