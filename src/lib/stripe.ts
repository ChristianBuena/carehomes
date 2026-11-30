import Stripe from "stripe";
import { assertTestOnlySetting } from "@/lib/test-only";

/**
 * Test-only: STRIPE_API_BASE_URL points the SDK at a local mock
 * (tests/e2e/mock-stripe-server.ts) so browser tests can run checkout and the
 * billing portal without calling Stripe. Refused unless DATABASE_URL names a
 * *_test database (src/lib/test-only.ts).
 */
function apiOverride(): { host?: string; port?: number; protocol?: "http" | "https" } {
  const base = process.env.STRIPE_API_BASE_URL;
  if (!base) return {};
  assertTestOnlySetting("STRIPE_API_BASE_URL");
  const url = new URL(base);
  return {
    host: url.hostname,
    port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    protocol: url.protocol === "https:" ? "https" : "http",
  };
}

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2026-05-27.dahlia",
  ...apiOverride(),
});
