/**
 * Retention cleanup: dry run by default, --apply needs an explicit
 * confirmation, periods from env (empty = keep forever), one AuditLog row per
 * deletion. Storage (UploadThing, Cloudinary) is a fake: no external call.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { resetDb, testDb, disconnectDb, createOrg, createUser, createMemberFile, createShareLink, createRebuttal, createTemplate } from "../helpers/db";
import {
  applyRetention,
  planRetention,
  retentionConfigFromEnv,
  type RetentionConfig,
  type RetentionStorage,
  type StoredFile,
} from "@/services/retention.service";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-01T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY);
const ALL: RetentionConfig = { orphanFileDays: 30, revokedShareLinkDays: 30, rejectedRebuttalDays: 30 };
const OFF: RetentionConfig = { orphanFileDays: null, revokedShareLinkDays: null, rejectedRebuttalDays: null };

function fakeStorage(files: StoredFile[] = []) {
  const store = new Map(files.map((f) => [f.key, f]));
  const deletedDocs: string[] = [];
  const storage: RetentionStorage = {
    listStoredMemberFiles: vi.fn(async () => [...store.values()]),
    deleteStoredMemberFiles: vi.fn(async (keys: string[]) => {
      keys.forEach((k) => store.delete(k));
    }),
    deleteRebuttalDocument: vi.fn(async (url: string) => {
      deletedDocs.push(url);
    }),
  };
  return { storage, store, deletedDocs };
}
const stored = (key: string, ageDays: number, status = "Uploaded"): StoredFile => ({
  key,
  uploadedAt: daysAgo(ageDays).getTime(),
  size: 1000,
  status,
});

async function rejected(userId: string, rejectedDaysAgo: number, docs: { documentUrl?: string | null; watermarkedUrl?: string | null } = {}) {
  const r = await createRebuttal({ userId, status: "REJECTED" });
  const moderator = await createUser({ role: "MODERATOR" });
  await testDb.moderationLog.create({
    data: { rebuttalId: r.id, moderatorId: moderator.id, fromStatus: "PENDING", toStatus: "REJECTED", createdAt: daysAgo(rejectedDaysAgo) },
  });
  // updatedAt is @updatedAt; set it explicitly with raw SQL to the rejection time.
  await testDb.rebuttal.update({
    where: { id: r.id },
    data: {
      documentUrl: docs.documentUrl === undefined ? "https://res.cloudinary.com/demo/raw/authenticated/v1/carehomes_rebuttals/doc.pdf" : docs.documentUrl,
      watermarkedUrl: docs.watermarkedUrl ?? null,
    },
  });
  await testDb.$executeRaw`UPDATE "Rebuttal" SET "updatedAt" = ${daysAgo(rejectedDaysAgo)} WHERE id = ${r.id}`;
  return r;
}

let userId: string;
beforeEach(async () => {
  await resetDb();
  const org = await createOrg();
  userId = (await createUser({ organizationId: org.id })).id;
});
afterAll(disconnectDb);

describe("retentionConfigFromEnv", () => {
  it("empty or missing values mean keep forever", () => {
    expect(retentionConfigFromEnv({})).toEqual(OFF);
    expect(retentionConfigFromEnv({ RETENTION_REVOKED_SHARE_LINK_DAYS: "  " })).toEqual(OFF);
  });

  it("reads whole days", () => {
    expect(
      retentionConfigFromEnv({
        RETENTION_DELETED_USER_FILES_DAYS: "90",
        RETENTION_REVOKED_SHARE_LINK_DAYS: "30",
        RETENTION_REJECTED_REBUTTAL_DAYS: "365",
      })
    ).toEqual({ orphanFileDays: 90, revokedShareLinkDays: 30, rejectedRebuttalDays: 365 });
  });

  it.each(["0", "-5", "1.5", "30d", "abc"])("refuses a malformed period %j instead of deleting early", (v) => {
    expect(() => retentionConfigFromEnv({ RETENTION_REJECTED_REBUTTAL_DAYS: v })).toThrow(/whole number of days/);
  });
});

describe("planRetention (dry run) never changes anything", () => {
  it("with nothing configured: no candidates, every category reported as skipped, storage not even listed", async () => {
    const { storage } = fakeStorage([stored("orphan", 400)]);
    const plan = await planRetention(OFF, storage, NOW);
    expect(plan.candidates).toEqual([]);
    expect(plan.skipped.map((s) => s.category)).toEqual(["orphanFileDays", "revokedShareLinkDays", "rejectedRebuttalDays"]);
    expect(storage.listStoredMemberFiles).not.toHaveBeenCalled();
  });

  it("lists what is due in each category, and leaves the database and storage as they were", async () => {
    const kept = await createMemberFile({ userId });
    const { storage, store } = fakeStorage([
      stored(kept.fileKey, 400), // has a row: never an orphan
      stored("orphan-old", 40),
      stored("orphan-new", 5), // too recent
      stored("orphan-pending", 40, "Uploading"),
    ]);
    const oldLink = await createShareLink({ userId, revokedAt: daysAgo(31) });
    await createShareLink({ userId, revokedAt: daysAgo(3) });
    await createShareLink({ userId }); // never revoked
    const oldReject = await rejected(userId, 45);
    await rejected(userId, 10);

    const plan = await planRetention(ALL, storage, NOW);

    expect(plan.candidates.map((c) => c.kind === "DELETED_USER_FILE" ? c.fileKey : c.id).sort()).toEqual(
      ["orphan-old", oldLink.id, oldReject.id].sort()
    );
    expect(storage.deleteStoredMemberFiles).not.toHaveBeenCalled();
    expect(storage.deleteRebuttalDocument).not.toHaveBeenCalled();
    expect(store.size).toBe(4);
    expect(await testDb.fileShareLink.count()).toBe(3);
    expect((await testDb.rebuttal.findUnique({ where: { id: oldReject.id } }))!.documentUrl).not.toBeNull();
    expect(await testDb.auditLog.count({ where: { action: { startsWith: "RETENTION_" } } })).toBe(0);
  });

  it("a stored file referenced by a template URL is not an orphan", async () => {
    await createMemberFile({ userId });
    await createTemplate({ fileUrl: "https://app.ufs.sh/f/template-key-123" });
    const { storage } = fakeStorage([stored("template-key-123", 400)]);
    const plan = await planRetention({ ...OFF, orphanFileDays: 30 }, storage, NOW);
    expect(plan.candidates).toEqual([]);
  });

  it("refuses the orphan category when the database has no file rows at all (wrong database or account)", async () => {
    const { storage } = fakeStorage([stored("a", 400), stored("b", 400)]);
    const plan = await planRetention({ ...OFF, orphanFileDays: 30 }, storage, NOW);
    expect(plan.candidates).toEqual([]);
    expect(plan.skipped).toContainEqual({ category: "orphanFileDays", reason: expect.stringContaining("refused") });
  });

  it("a rebuttal rejected long ago but edited recently waits", async () => {
    const r = await rejected(userId, 60);
    await testDb.$executeRaw`UPDATE "Rebuttal" SET "updatedAt" = ${daysAgo(2)} WHERE id = ${r.id}`;
    const plan = await planRetention({ ...OFF, rejectedRebuttalDays: 30 }, fakeStorage().storage, NOW);
    expect(plan.candidates).toEqual([]);
  });

  it("approved and pending rebuttals are never candidates", async () => {
    for (const status of ["APPROVED", "PENDING", "REQUEST_FIX"] as const) {
      const r = await createRebuttal({ userId, status });
      await testDb.rebuttal.update({ where: { id: r.id }, data: { documentUrl: "https://res.cloudinary.com/demo/raw/upload/v1/x.pdf" } });
      await testDb.$executeRaw`UPDATE "Rebuttal" SET "updatedAt" = ${daysAgo(400)} WHERE id = ${r.id}`;
    }
    const plan = await planRetention({ ...OFF, rejectedRebuttalDays: 30 }, fakeStorage().storage, NOW);
    expect(plan.candidates).toEqual([]);
  });
});

describe("applyRetention deletes what was planned, with one audit row per deletion", () => {
  it("deletes the orphan file, the revoked link and the rejected rebuttal's documents; keeps everything else", async () => {
    const kept = await createMemberFile({ userId });
    const { storage, store, deletedDocs } = fakeStorage([stored(kept.fileKey, 400), stored("orphan-old", 40)]);
    const sharedFile = await createMemberFile({ userId });
    const oldLink = await createShareLink({ userId, revokedAt: daysAgo(31), fileIds: [sharedFile.id] });
    const liveLink = await createShareLink({ userId });
    const cloudDoc = "https://res.cloudinary.com/demo/raw/authenticated/v1/carehomes_rebuttals/old.pdf";
    const oldReject = await rejected(userId, 45, { documentUrl: cloudDoc, watermarkedUrl: "data:application/pdf;base64,AAAA" });

    const plan = await planRetention(ALL, storage, NOW);
    const outcomes = await applyRetention(plan, storage, NOW);

    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect([...store.keys()]).toEqual([kept.fileKey]);
    expect(await testDb.fileShareLink.findUnique({ where: { id: oldLink.id } })).toBeNull();
    expect(await testDb.fileShareLink.findUnique({ where: { id: liveLink.id } })).not.toBeNull();
    // The shared file itself stays.
    expect(await testDb.memberFile.findUnique({ where: { id: sharedFile.id } })).not.toBeNull();
    // Cloudinary document deleted; the data: approved copy is only cleared from the row.
    expect(deletedDocs).toEqual([cloudDoc]);
    const row = await testDb.rebuttal.findUnique({ where: { id: oldReject.id }, include: { moderationLogs: true } });
    expect(row).toMatchObject({ documentUrl: null, watermarkedUrl: null, status: "REJECTED" });
    expect(row!.content).toBeTruthy();
    expect(row!.moderationLogs).toHaveLength(1);

    const audit = await testDb.auditLog.findMany({ where: { action: { startsWith: "RETENTION_" } }, orderBy: { action: "asc" } });
    expect(audit.map((a) => [a.action, a.targetId])).toEqual([
      ["RETENTION_FILE_DELETED", "orphan-old"],
      ["RETENTION_REBUTTAL_DOCUMENT_DELETED", oldReject.id],
      ["RETENTION_SHARE_LINK_DELETED", oldLink.id],
    ]);
    expect(audit.every((a) => a.actorId === null)).toBe(true);
    expect(audit[1].metadata).toMatchObject({ category: "rejected_rebuttal_document", document: true, approvedCopy: true, ageDays: 45 });
  });

  it("re-checks each row: a rebuttal moved out of REJECTED after planning is left alone and not audited", async () => {
    const r = await rejected(userId, 45);
    const { storage } = fakeStorage();
    const plan = await planRetention({ ...OFF, rejectedRebuttalDays: 30 }, storage, NOW);
    await testDb.rebuttal.update({ where: { id: r.id }, data: { status: "PENDING" } });

    const [outcome] = await applyRetention(plan, storage, NOW);
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining("no longer rejected") });
    expect(storage.deleteRebuttalDocument).not.toHaveBeenCalled();
    expect(await testDb.auditLog.count({ where: { action: { startsWith: "RETENTION_" } } })).toBe(0);
  });

  it("a storage failure is reported, the row is kept, nothing is audited, and the rest continue", async () => {
    const a = await rejected(userId, 45);
    const b = await rejected(userId, 50);
    const { storage } = fakeStorage();
    vi.mocked(storage.deleteRebuttalDocument).mockRejectedValueOnce(new Error("cloudinary down"));

    const plan = await planRetention({ ...OFF, rejectedRebuttalDays: 30 }, storage, NOW);
    const outcomes = await applyRetention(plan, storage, NOW);

    expect(outcomes.filter((o) => !o.ok)).toHaveLength(1);
    const rows = await testDb.rebuttal.findMany({ where: { id: { in: [a.id, b.id] } }, select: { documentUrl: true } });
    expect(rows.filter((r) => r.documentUrl !== null)).toHaveLength(1);
    expect(await testDb.auditLog.count({ where: { action: "RETENTION_REBUTTAL_DOCUMENT_DELETED" } })).toBe(1);
  });
});

// Each test spawns `npx tsx`, slow to start on this machine's disk.
describe("scripts/retention-cleanup.ts", { timeout: 90000 }, () => {
  const ROOT = path.resolve(__dirname, "..", "..");
  const run = (args: string[], env: Record<string, string>) =>
    spawnSync("npx", ["tsx", "scripts/retention-cleanup.ts", ...args], {
      cwd: ROOT,
      encoding: "utf8",
      // Only the share-link category, so the script never lists UploadThing.
      env: { ...process.env, RETENTION_DELETED_USER_FILES_DAYS: "", RETENTION_REJECTED_REBUTTAL_DAYS: "", ...env },
      timeout: 80000,
    });

  it("dry run by default: lists the due link and deletes nothing", async () => {
    const link = await createShareLink({ userId, revokedAt: new Date(Date.now() - 40 * DAY) });
    const res = run([], { RETENTION_REVOKED_SHARE_LINK_DAYS: "30", RETENTION_CLEANUP_CONFIRM: "" });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("DRY RUN");
    expect(res.stdout).toContain(link.id);
    expect(await testDb.fileShareLink.count()).toBe(1);
  });

  it("--apply without RETENTION_CLEANUP_CONFIRM=DELETE is refused with exit 2 and changes nothing", async () => {
    await createShareLink({ userId, revokedAt: new Date(Date.now() - 40 * DAY) });
    for (const confirm of ["", "yes", "delete"]) {
      const res = run(["--apply"], { RETENTION_REVOKED_SHARE_LINK_DAYS: "30", RETENTION_CLEANUP_CONFIRM: confirm });
      expect(res.status, confirm).toBe(2);
      expect(res.stderr).toContain("refusing --apply");
    }
    expect(await testDb.fileShareLink.count()).toBe(1);
  });

  it("a malformed period is refused with exit 2", () => {
    const res = run([], { RETENTION_REVOKED_SHARE_LINK_DAYS: "thirty" });
    expect(res.status).toBe(2);
  });

  it("--apply with the confirmation deletes and audits", async () => {
    const link = await createShareLink({ userId, revokedAt: new Date(Date.now() - 40 * DAY) });
    const res = run(["--apply"], { RETENTION_REVOKED_SHARE_LINK_DAYS: "30", RETENTION_CLEANUP_CONFIRM: "DELETE" });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("deleted 1");
    expect(await testDb.fileShareLink.count()).toBe(0);
    expect(await testDb.auditLog.count({ where: { action: "RETENTION_SHARE_LINK_DELETED", targetId: link.id } })).toBe(1);
  });
});
