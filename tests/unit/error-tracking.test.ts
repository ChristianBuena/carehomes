/**
 * Optional Sentry error tracking: off when no DSN is set, and nothing that
 * identifies a person or unlocks a resource is sent when it is on.
 * No event is ever sent to Sentry here.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { ErrorEvent } from "@sentry/nextjs";
import { scrubEvent, scrubText, sentryOptions, dsnOrigin } from "@/lib/error-tracking";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.doUnmock("@sentry/nextjs");
});

const TOKEN = "a".repeat(64);
const DSN = ["https://", "publickey", "@o1.ingest.sentry.example/42"].join("");

describe("off unless a DSN is set", () => {
  it("register() and onRequestError do not load or call the SDK when SENTRY_DSN is unset", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const init = vi.fn();
    const captureRequestError = vi.fn();
    vi.doMock("@sentry/nextjs", () => ({ init, captureRequestError, captureConsoleIntegration: vi.fn() }));
    const mod = await import("@/instrumentation");
    await mod.register();
    await mod.onRequestError(new Error("x"), { path: "/", method: "GET", headers: {} }, {
      routerKind: "App Router", routePath: "/", routeType: "render", renderSource: "server-rendering", revalidateReason: undefined, renderType: "dynamic",
    } as never);
    expect(init).not.toHaveBeenCalled();
    expect(captureRequestError).not.toHaveBeenCalled();
  });

  it("register() initialises Sentry with PII off when SENTRY_DSN is set", async () => {
    vi.stubEnv("SENTRY_DSN", DSN);
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const init = vi.fn();
    vi.doMock("@sentry/nextjs", () => ({ init, captureRequestError: vi.fn(), captureConsoleIntegration: vi.fn(() => ({ name: "CaptureConsole" })) }));
    const mod = await import("@/instrumentation");
    await mod.register();
    expect(init).toHaveBeenCalledTimes(1);
    const opts = init.mock.calls[0][0] as { dsn: string; sendDefaultPii: boolean; tracesSampleRate: number };
    expect(opts).toMatchObject({ dsn: DSN, sendDefaultPii: false, tracesSampleRate: 0 });
  });

  it("the CSP allows no Sentry host by default", async () => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
    const { contentSecurityPolicy } = await import("@/config/security-headers");
    expect(contentSecurityPolicy).not.toMatch(/sentry/i);
  });

  it("the CSP allows exactly the DSN's host when NEXT_PUBLIC_SENTRY_DSN is set", async () => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", DSN);
    const { contentSecurityPolicy } = await import("@/config/security-headers");
    const connect = contentSecurityPolicy.split("; ").find((d) => d.startsWith("connect-src"))!;
    expect(connect).toContain("https://o1.ingest.sentry.example");
    expect(connect).not.toContain("publickey");
    expect(connect).not.toContain("*.sentry");
  });

  it("dsnOrigin rejects malformed and non-https DSNs", () => {
    expect(dsnOrigin(undefined)).toBeNull();
    expect(dsnOrigin("not a url")).toBeNull();
    expect(dsnOrigin("http://k@host/1")).toBeNull();
  });
});

describe("scrubbing", () => {
  it("masks emails, share tokens and JWT-like strings in text", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJ1c2VySWQiOiJhYmMxMjMifQ", "c2lnbmF0dXJlLXZhbHVlLXh4"].join(".");
    const out = scrubText(`user jane.doe@example.com opened /share/${TOKEN} and /api/share/${TOKEN}/files/x with ${jwt}`);
    expect(out).not.toContain("jane.doe@example.com");
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain(jwt);
    expect(out).toContain("/share/[token]");
    expect(out).toContain("/api/share/[token]/files/x");
  });

  it("drops user, cookies, headers, body, query string and extra; scrubs messages and breadcrumbs", () => {
    const event = {
      user: { email: "jane@example.com", id: "u1", ip_address: "1.2.3.4" },
      request: {
        method: "POST",
        url: `https://app.example/share/${TOKEN}?email=jane@example.com`,
        cookies: { "auth-token": "secret-cookie" },
        headers: { cookie: "auth-token=secret-cookie", authorization: "Bearer x" },
        data: { password: "hunter2" },
        query_string: "email=jane@example.com",
      },
      message: "failed for jane@example.com",
      transaction: `/share/${TOKEN}`,
      exception: { values: [{ type: "Error", value: "no user jane@example.com" }] },
      breadcrumbs: [{ category: "fetch", message: "GET jane@example.com", data: { url: `/api/share/${TOKEN}?x=1`, method: "GET", body: "secret" } }],
      extra: { body: "secret" },
    } as unknown as ErrorEvent;

    const text = JSON.stringify(scrubEvent(event));
    for (const leak of ["jane@example.com", "jane", TOKEN, "secret-cookie", "Bearer", "hunter2", "1.2.3.4", "email=", "secret"]) {
      expect(text, leak).not.toContain(leak);
    }
    expect(text).toContain("POST");
  });

  it("sentryOptions wires the scrubbers", () => {
    const o = sentryOptions(DSN);
    const e = o.beforeSend({ message: "x@y.org" } as ErrorEvent);
    expect(e.message).toBe("[email]");
    expect(o.beforeBreadcrumb({ message: "a@b.co" }).message).toBe("[email]");
  });
});
