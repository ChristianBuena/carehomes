/**
 * GET /api/health: public, database check only, no secrets or internals.
 */
import { describe, it, expect, vi, afterAll, afterEach } from "vitest";
import { disconnectDb } from "../helpers/db";
import { prisma } from "@/lib/prisma";
import { GET } from "@/app/api/health/route";

afterEach(() => vi.restoreAllMocks());
afterAll(disconnectDb);

describe("GET /api/health", () => {
  it("200 with status ok when the database answers", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["checkedAt", "database", "status"]);
    expect(body).toMatchObject({ status: "ok", database: "ok" });
  });

  it("503 with status error, and no error text, when the database fails", async () => {
    vi.spyOn(prisma, "$queryRaw").mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:5432 password authentication failed for user app"));
    const res = await GET();
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ status: "error", database: "error" });
    for (const leak of ["ECONNREFUSED", "10.0.0.5", "password", "5432", "app"]) expect(text).not.toContain(leak);
  });

  it("503 when the database hangs past the timeout", async () => {
    vi.useFakeTimers();
    vi.spyOn(prisma, "$queryRaw").mockReturnValue(new Promise(() => {}) as never);
    const pending = GET();
    await vi.advanceTimersByTimeAsync(3100);
    const res = await pending;
    vi.useRealTimers();
    expect(res.status).toBe(503);
  });

  it("never includes environment values in the response", async () => {
    const text = await (await GET()).text();
    for (const k of ["DATABASE_URL", "JWT_SECRET", "STRIPE_SECRET_KEY", "EMAIL_PASS"]) {
      const v = process.env[k];
      if (v) expect(text).not.toContain(v);
      expect(text).not.toContain(k);
    }
  });

  it("is outside the proxy matcher (reachable without a session)", async () => {
    const { config } = await import("@/proxy");
    expect(config.matcher.some((m: string) => "/api/health".startsWith(m.replace("/:path*", "")))).toBe(false);
  });
});
