/**
 * Per-organization storage limits (src/services/storage.service.ts) and their
 * enforcement in the UploadThing authorization step (src/lib/uploadthing.ts).
 * Nothing talks to UploadThing: the router's middleware is called directly.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { UploadThingError } from "uploadthing/server";
import { resetDb, disconnectDb, createOrg, createMembership, createUser, createMemberFile } from "../helpers/db";
import { authCookie } from "../helpers/http";
import { setRequestCookies, clearRequestContext } from "../helpers/nextRequestContext";
import { ourFileRouter } from "@/lib/uploadthing";
import { storageLimitBytes, storageUsageForUser, storageReport, assertWithinStorageLimit, StorageLimitExceededError } from "@/services/storage.service";

const MB = 1024 * 1024;
type Route = { middleware: (opts: Record<string, unknown>) => Promise<{ userId: string }> };
const route = ourFileRouter.memberFileUploader as unknown as Route;

function authorize(cookies: Record<string, string>, sizes: number[]) {
  setRequestCookies(cookies);
  return route.middleware({
    req: new Request("http://localhost/api/uploadthing"),
    files: sizes.map((size, i) => ({ name: `f${i}.pdf`, size, type: "application/pdf" })),
    input: undefined,
  });
}

async function orgWith(plan: "NONE" | "TIER_A" | "TIER_B" | "TIER_C" = "TIER_A") {
  const org = await createOrg();
  await createMembership({ organizationId: org.id, plan, status: "ACTIVE" });
  const a = await createUser({ organizationId: org.id });
  const b = await createUser({ organizationId: org.id });
  return { org, a, b };
}

beforeEach(async () => {
  await resetDb();
  clearRequestContext();
  vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "");
  vi.stubEnv("STORAGE_LIMIT_MB_TIER_B", "");
  vi.stubEnv("STORAGE_LIMIT_MB_TIER_C", "");
});
afterEach(() => vi.unstubAllEnvs());
afterAll(disconnectDb);

describe("storageLimitBytes", () => {
  it("reads megabytes per tier from the environment", () => {
    expect(storageLimitBytes("TIER_A", { STORAGE_LIMIT_MB_TIER_A: "100" })).toBe(100 * MB);
    expect(storageLimitBytes("TIER_C", { STORAGE_LIMIT_MB_TIER_C: " 2.5 " })).toBe(Math.floor(2.5 * MB));
  });

  it("no cap when unset or empty, for NONE, and for no plan", () => {
    expect(storageLimitBytes("TIER_B", {})).toBeNull();
    expect(storageLimitBytes("TIER_B", { STORAGE_LIMIT_MB_TIER_B: "" })).toBeNull();
    expect(storageLimitBytes("NONE", { STORAGE_LIMIT_MB_TIER_A: "1" })).toBeNull();
    expect(storageLimitBytes(null, {})).toBeNull();
  });

  it("a malformed value fails loudly instead of silently removing the cap", () => {
    for (const bad of ["abc", "0", "-5", "10MB"]) {
      expect(() => storageLimitBytes("TIER_A", { STORAGE_LIMIT_MB_TIER_A: bad }), bad).toThrow(/STORAGE_LIMIT_MB_TIER_A/);
    }
  });
});

describe("usage is per organization", () => {
  it("sums every seat's files, ignores deleted files and other organizations", async () => {
    const { a, b } = await orgWith();
    const other = await orgWith();
    await createMemberFile({ userId: a.id, fileSize: 3 * MB });
    await createMemberFile({ userId: b.id, fileSize: 2 * MB });
    await createMemberFile({ userId: b.id, fileSize: 50 * MB, deletedAt: new Date() });
    await createMemberFile({ userId: other.a.id, fileSize: 7 * MB });

    const u = await storageUsageForUser(b.id);
    expect(u).toMatchObject({ scope: "organization", usedBytes: 5 * MB, fileCount: 2, plan: "TIER_A", limitBytes: null });
  });

  it("a user without an organization is measured alone", async () => {
    const loner = await createUser({ organizationId: null });
    await createMemberFile({ userId: loner.id, fileSize: MB });
    expect(await storageUsageForUser(loner.id)).toMatchObject({ scope: "user", usedBytes: MB, fileCount: 1, limitBytes: null });
  });
});

describe("upload authorization enforces the limit before the file is accepted", () => {
  it("rejects an upload that would exceed the organization's limit, with a clear UploadThingError", async () => {
    vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "10");
    const { a, b } = await orgWith("TIER_A");
    await createMemberFile({ userId: a.id, fileSize: 9 * MB });

    const err = await authorize(await authCookie(b), [2 * MB]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadThingError);
    expect((err as UploadThingError).code).toBe("FORBIDDEN");
    expect((err as Error).message).toMatch(/Storage limit reached/);
  });

  it("counts every file in a multi-file upload", async () => {
    vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "10");
    const { a } = await orgWith("TIER_A");
    await expect(authorize(await authCookie(a), [4 * MB, 4 * MB, 4 * MB])).rejects.toThrow(/Storage limit reached/);
    await expect(authorize(await authCookie(a), [4 * MB, 4 * MB])).resolves.toEqual({ userId: a.id });
  });

  it("an upload that lands exactly on the limit is allowed", async () => {
    vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "10");
    const { a } = await orgWith("TIER_A");
    await createMemberFile({ userId: a.id, fileSize: 8 * MB });
    await expect(authorize(await authCookie(a), [2 * MB])).resolves.toEqual({ userId: a.id });
  });

  it("deleting files frees space", async () => {
    vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "10");
    const { a } = await orgWith("TIER_A");
    await createMemberFile({ userId: a.id, fileSize: 9 * MB, deletedAt: new Date() });
    await expect(authorize(await authCookie(a), [5 * MB])).resolves.toEqual({ userId: a.id });
  });

  it("no cap configured: any size is allowed (current behaviour kept)", async () => {
    const { a } = await orgWith("TIER_B");
    await createMemberFile({ userId: a.id, fileSize: 900 * MB });
    await expect(authorize(await authCookie(a), [16 * MB])).resolves.toEqual({ userId: a.id });
  });

  it("each tier uses its own variable", async () => {
    vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "1");
    vi.stubEnv("STORAGE_LIMIT_MB_TIER_C", "100");
    const c = await orgWith("TIER_C");
    await expect(authorize(await authCookie(c.a), [16 * MB])).resolves.toEqual({ userId: c.a.id });
  });

  it("unauthenticated uploads are still refused before any storage check", async () => {
    await expect(authorize({}, [MB])).rejects.toThrow("Unauthorized");
  });

  it("assertWithinStorageLimit throws the typed error with the numbers", async () => {
    vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "1");
    const { a } = await orgWith("TIER_A");
    const err = await assertWithinStorageLimit(a.id, 2 * MB).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageLimitExceededError);
    expect(err).toMatchObject({ usedBytes: 0, incomingBytes: 2 * MB, limitBytes: MB });
  });
});

describe("storageReport (admin usage view)", () => {
  it("one row per organization, largest first, with limit and percentage; users without an organization grouped", async () => {
    vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "10");
    const big = await orgWith("TIER_A");
    const small = await orgWith("TIER_B");
    const empty = await orgWith("NONE");
    const loner = await createUser({ organizationId: null });
    await createMemberFile({ userId: big.a.id, fileSize: 6 * MB });
    await createMemberFile({ userId: big.b.id, fileSize: 2 * MB });
    await createMemberFile({ userId: small.a.id, fileSize: MB });
    await createMemberFile({ userId: loner.id, fileSize: 512 });

    const rows = await storageReport();
    expect(rows.map((r) => r.organizationId)).toEqual([big.org.id, small.org.id, null, empty.org.id]);
    expect(rows[0]).toMatchObject({ plan: "TIER_A", usedBytes: 8 * MB, fileCount: 2, limitBytes: 10 * MB, percentUsed: 80 });
    expect(rows[1]).toMatchObject({ plan: "TIER_B", usedBytes: MB, limitBytes: null, percentUsed: null });
    expect(rows[2]).toMatchObject({ name: "No organization", usedBytes: 512 });
    expect(rows[3]).toMatchObject({ usedBytes: 0, fileCount: 0 });
  });

  it("exposes no file names, keys, URLs or user identities", async () => {
    const { a } = await orgWith();
    await createMemberFile({ userId: a.id, filename: "secret-plan.pdf" });
    const text = JSON.stringify(await storageReport());
    for (const leak of ["secret-plan", "filekey", "utfs.test", a.id, a.email]) expect(text).not.toContain(leak);
  });
});
