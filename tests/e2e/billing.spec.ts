/**
 * Stripe checkout and "Manage Subscription" (billing portal) in the browser,
 * with Stripe replaced by tests/e2e/mock-stripe-server.ts (STRIPE_API_BASE_URL).
 * The mock's checkout page sends a correctly signed checkout.session.completed
 * webhook to the app, so the real signature check, membership activation and
 * confirmation email all run. No call reaches Stripe.
 */
import { test, expect } from "@playwright/test";
import {
  resetDb,
  createOrg,
  createMembership,
  createUser,
  loginAs,
  getMembership,
  emailsTo,
  mockStripeCalls,
} from "./fixtures";
import { TIER_FACILITY_LIMITS } from "@/lib/permissions";

test.beforeEach(async () => {
  await resetDb();
});

test("checkout: choosing a plan, paying on Stripe and returning activates the membership", async ({ page }) => {
  test.setTimeout(120000);
  const org = await createOrg();
  await createMembership({ organizationId: org.id, plan: "NONE", status: "INACTIVE" });
  const user = await createUser({ organizationId: org.id, role: "MEMBER", name: "Checkout Owner" });
  const callsBefore = (await mockStripeCalls()).length;

  await loginAs(page, user);
  await page.goto("/pricing");
  // The middle card ($400) is TIER_B.
  await page.getByRole("button", { name: "Subscribe Now" }).nth(1).click();

  await page.waitForURL(/\/pay\/cs_test_mock_/);
  await expect(page.getByRole("heading", { name: "Mock Stripe Checkout" })).toBeVisible();

  const create = (await mockStripeCalls()).slice(callsBefore).find((c) => c.path === "/v1/checkout/sessions");
  expect(create, "the app created a checkout session").toBeDefined();
  expect(create!.params["metadata[orgId]"]).toBe(org.id);
  expect(create!.params["metadata[userId]"]).toBe(user.id);
  expect(create!.params["line_items[0][price]"]).toBe(process.env.STRIPE_PRICE_B);
  expect(create!.params.mode).toBe("subscription");

  await page.getByRole("button", { name: "Pay" }).click();
  await page.waitForURL(/\/dashboard\?success=true/);

  const membership = await getMembership(org.id);
  expect(membership).toMatchObject({ plan: "TIER_B", status: "ACTIVE", maxFacilities: TIER_FACILITY_LIMITS.TIER_B });
  expect(membership!.stripeCustomerId).toMatch(/^cus_mock_/);
  expect(membership!.stripeSubscriptionId).toMatch(/^sub_mock_/);

  const mail = await emailsTo(user.email);
  expect(mail.map((m) => m.headers.subject)).toEqual(["Your CareHomesSupportDocs.org Membership is Active!"]);

  // Back on pricing, the paid plan is shown as active.
  await page.goto("/pricing");
  await expect(page.getByRole("button", { name: "Active Plan" })).toBeVisible();
});

test("checkout: cancelling on Stripe returns to pricing and changes nothing", async ({ page }) => {
  test.setTimeout(120000);
  const org = await createOrg();
  await createMembership({ organizationId: org.id, plan: "NONE", status: "INACTIVE" });
  const user = await createUser({ organizationId: org.id, role: "MEMBER" });

  await loginAs(page, user);
  await page.goto("/pricing");
  await page.getByRole("button", { name: "Subscribe Now" }).first().click();
  await page.waitForURL(/\/pay\/cs_test_mock_/);
  await page.getByRole("link", { name: "Cancel" }).click();

  await page.waitForURL(/\/pricing\?canceled=true/);
  expect(await getMembership(org.id)).toMatchObject({ plan: "NONE", status: "INACTIVE" });
  expect(await emailsTo(user.email)).toHaveLength(0);
});

test("manage billing: a paying member is sent to the Stripe portal for their own customer and back", async ({ page }) => {
  test.setTimeout(120000);
  const org = await createOrg();
  await createMembership({ organizationId: org.id, plan: "TIER_A", status: "ACTIVE", stripeCustomerId: "cus_e2e_portal" });
  const user = await createUser({ organizationId: org.id, role: "MEMBER" });
  const callsBefore = (await mockStripeCalls()).length;

  await loginAs(page, user);
  await page.goto("/pricing");
  await expect(page.getByRole("button", { name: "Active Plan" })).toBeVisible();
  await page.getByRole("button", { name: "Manage Subscription" }).first().click();

  await page.waitForURL(/\/portal\/bps_mock_/);
  await expect(page.getByTestId("customer")).toHaveText("cus_e2e_portal");
  const calls = (await mockStripeCalls()).slice(callsBefore);
  expect(calls.map((c) => c.path)).toEqual(["/v1/billing_portal/sessions"]);
  expect(calls[0].params.customer).toBe("cus_e2e_portal");

  await page.getByRole("link", { name: "Return to CareHomesSupportDocs" }).click();
  await page.waitForURL(/\/dashboard$/);
});
