/**
 * MAIL_OUTBOX_DIR and STRIPE_API_BASE_URL replace real providers with local
 * stand-ins for browser tests. They must be refused next to any database that
 * is not a *_test one, so a stray setting in a real environment fails loudly.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { isTestDatabaseUrl, assertTestOnlySetting } from "@/lib/test-only";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("isTestDatabaseUrl", () => {
  it.each([
    ["postgresql://u:p@localhost:5432/carehomes_test", true],
    ["postgresql://u:p@db:5432/carehomes_test?schema=public", true],
    ["postgresql://u:p@localhost:5432/carehomes", false],
    ["postgresql://u:p@prod.example.com:5432/carehomes_prod", false],
    ["postgresql://u:p@localhost:5432/carehomes_test_backup", false],
    ["postgresql://carehomes_test@localhost:5432/carehomes", false],
    ["not a url", false],
    [undefined, false],
  ])("%s -> %s", (url, expected) => {
    expect(isTestDatabaseUrl(url)).toBe(expected);
  });
});

describe("assertTestOnlySetting", () => {
  it("allows the setting with the test database", () => {
    expect(() => assertTestOnlySetting("X")).not.toThrow();
  });

  it("refuses it with any other database", () => {
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@prod.example.com:5432/carehomes");
    expect(() => assertTestOnlySetting("MAIL_OUTBOX_DIR")).toThrow(/MAIL_OUTBOX_DIR is a test-only setting/);
  });
});

describe("the stand-ins are refused outside the test database", () => {
  it("STRIPE_API_BASE_URL: the Stripe client refuses to load", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@prod.example.com:5432/carehomes");
    vi.stubEnv("STRIPE_API_BASE_URL", "http://localhost:3191");
    await expect(import("@/lib/stripe")).rejects.toThrow(/STRIPE_API_BASE_URL is a test-only setting/);
  });

  it("STRIPE_API_BASE_URL: with the test database the SDK is pointed at the mock", async () => {
    vi.stubEnv("STRIPE_API_BASE_URL", "http://localhost:3191");
    const { stripe } = await import("@/lib/stripe");
    const settings = (stripe as unknown as { _api: { host: string; port: string | number; protocol: string } })._api;
    expect(settings.host).toBe("localhost");
    expect(String(settings.port)).toBe("3191");
    expect(settings.protocol).toBe("http");
  });

  it("MAIL_OUTBOX_DIR: sendEmail refuses and nothing is written", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@prod.example.com:5432/carehomes");
    vi.stubEnv("MAIL_OUTBOX_DIR", "/nonexistent/outbox");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { sendEmail } = await import("@/lib/mailer");
    await expect(sendEmail({ to: "a@example.com", subject: "s", text: "t" })).rejects.toThrow(
      /MAIL_OUTBOX_DIR is a test-only setting/
    );
    errors.mockRestore();
  });
});
