/** Admin storage usage view (/dashboard/storage); others are sent away. */
import { test, expect } from "@playwright/test";
import { resetDb, createOrg, createMembership, createUser, createMemberFile, loginAs } from "./fixtures";

test.beforeEach(async () => {
  await resetDb();
});

test("an ADMIN sees storage used per organization, with no file names", async ({ page }) => {
  test.setTimeout(90000);
  const org = await createOrg({ name: "Storage Check Org" });
  await createMembership({ organizationId: org.id, plan: "TIER_A", status: "ACTIVE" });
  const member = await createUser({ organizationId: org.id });
  await createMemberFile({ userId: member.id, filename: "private-care-plan.pdf", fileSize: 3 * 1024 * 1024 });
  const admin = await createUser({ role: "ADMIN" });

  await loginAs(page, admin);
  await page.goto("/dashboard/storage");
  const visible = { visible: true } as const;
  await expect(page.getByRole("heading", { name: "By organization" }).filter(visible)).toBeVisible();
  const row = page.getByTestId("storage-row").filter({ hasText: "Storage Check Org" }).filter(visible);
  await expect(row).toContainText("Tier A");
  await expect(row).toContainText("3.0 MB");
  await expect(row).toContainText("No cap");
  expect(await page.content()).not.toContain("private-care-plan");
});

for (const role of ["MEMBER", "MODERATOR"] as const) {
  test(`a ${role} is redirected away from storage`, async ({ page }) => {
    const u = await createUser({ role });
    await loginAs(page, u);
    await page.goto("/dashboard/storage");
    await expect(page).toHaveURL(/\/dashboard$/);
  });
}
