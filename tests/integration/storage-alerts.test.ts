/**
 * Storage alerts at 80% and 100% of an organization's limit, emailed to every
 * ADMIN user of that organization, once per threshold. An unset limit still
 * means no cap and no alert.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";

vi.mock("@/lib/mailer", () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));

import { resetDb, testDb, disconnectDb, createOrg, createMembership, createUser, createMemberFile } from "../helpers/db";
import { authCookie } from "../helpers/http";
import { setRequestCookies, clearRequestContext } from "../helpers/nextRequestContext";
import { sendEmail } from "@/lib/mailer";
import { ourFileRouter } from "@/lib/uploadthing";
import { checkStorageAlerts } from "@/services/storage-alert.service";

const MB = 1024 * 1024;

type UploadedFile = { name: string; key: string; ufsUrl: string; size: number; type: string };
type Route = {
  middleware: (opts: Record<string, unknown>) => Promise<{ userId: string }>;
  onUploadComplete: (opts: { metadata: { userId: string }; file: UploadedFile }) => Promise<unknown>;
};
const route = ourFileRouter.memberFileUploader as unknown as Route;
let n = 0;
const uploaded = (size: number): UploadedFile => {
  n += 1;
  const key = `alert-${Date.now()}-${n}`;
  return { name: `f${n}.pdf`, key, ufsUrl: `https://app.ufs.test/f/${key}`, size, type: "application/pdf" };
};

/** An org on TIER_A (limit 10 MB) with two ADMINs and one MEMBER, plus an unrelated admin elsewhere. */
async function setup(opts: { plan?: "NONE" | "TIER_A" | "TIER_B" } = {}) {
  const org = await createOrg({ name: "Sunrise Care" });
  await createMembership({ organizationId: org.id, plan: opts.plan ?? "TIER_A", status: "ACTIVE" });
  const admin1 = await createUser({ organizationId: org.id, role: "ADMIN", email: "admin1@sunrise.test" });
  const admin2 = await createUser({ organizationId: org.id, role: "ADMIN", email: "admin2@sunrise.test" });
  const member = await createUser({ organizationId: org.id, role: "MEMBER", email: "member@sunrise.test" });
  const otherOrg = await createOrg({ name: "Elsewhere" });
  await createUser({ organizationId: otherOrg.id, role: "ADMIN", email: "admin@elsewhere.test" });
  await createUser({ organizationId: null, role: "ADMIN", email: "platform@admin.test" });
  return { org, admin1, admin2, member };
}

const recipients = () => vi.mocked(sendEmail).mock.calls.map(([p]) => p.to).sort();
const subjects = () => [...new Set(vi.mocked(sendEmail).mock.calls.map(([p]) => p.subject))];

beforeEach(async () => {
  await resetDb();
  clearRequestContext();
  vi.clearAllMocks();
  vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "10");
  vi.stubEnv("STORAGE_LIMIT_MB_TIER_B", "");
  vi.stubEnv("STORAGE_LIMIT_MB_TIER_C", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(disconnectDb);

describe("storage alerts", () => {
  it("below 80%: no email, nothing recorded", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 7 * MB });
    expect(await checkStorageAlerts(org.id)).toEqual({ sent: null, recipients: 0, failed: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await testDb.storageAlert.count()).toBe(0);
  });

  it("an unset limit still means no cap: no alert at any usage", async () => {
    const { org, member } = await setup({ plan: "TIER_B" });
    await createMemberFile({ userId: member.id, fileSize: 500 * MB });
    expect((await checkStorageAlerts(org.id)).sent).toBeNull();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("plan NONE has no cap and no alert", async () => {
    const { org, member } = await setup({ plan: "NONE" });
    await createMemberFile({ userId: member.id, fileSize: 50 * MB });
    expect((await checkStorageAlerts(org.id)).sent).toBeNull();
  });

  it("at 80%: every ADMIN of THAT organization is emailed (not members, not other orgs' admins), and it is audited", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 8 * MB });

    expect(await checkStorageAlerts(org.id)).toEqual({ sent: 80, recipients: 2, failed: 0 });
    expect(recipients()).toEqual(["admin1@sunrise.test", "admin2@sunrise.test"]);
    expect(subjects()).toEqual(["CareHomesSupportDocs.org: your organization's file storage is 80% full"]);
    const text = vi.mocked(sendEmail).mock.calls[0][0].text;
    expect(text).toContain("Sunrise Care");
    expect(text).toContain("8.0 MB of 10.0 MB (80%)");

    const audit = await testDb.auditLog.findMany({ where: { action: "STORAGE_ALERT_SENT" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetType: "Organization", targetId: org.id });
    expect(audit[0].metadata).toMatchObject({ threshold: 80, recipients: 2, failed: 0 });
  });

  it("once per threshold: further uploads between 80% and 100% send nothing more", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 8 * MB });
    await checkStorageAlerts(org.id);
    vi.mocked(sendEmail).mockClear();

    await createMemberFile({ userId: member.id, fileSize: 1 * MB });
    expect((await checkStorageAlerts(org.id)).sent).toBeNull();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("at 100%: the 'full' email is sent once, after the 80% one", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 8 * MB });
    await checkStorageAlerts(org.id);
    vi.mocked(sendEmail).mockClear();

    await createMemberFile({ userId: member.id, fileSize: 2 * MB });
    expect((await checkStorageAlerts(org.id)).sent).toBe(100);
    expect(subjects()).toEqual(["CareHomesSupportDocs.org: your organization's file storage is full"]);
    expect(recipients()).toHaveLength(2);

    vi.mocked(sendEmail).mockClear();
    expect((await checkStorageAlerts(org.id)).sent).toBeNull();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("jumping straight past both thresholds sends only the 100% email, and never the 80% one later", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 10 * MB });
    expect((await checkStorageAlerts(org.id)).sent).toBe(100);
    expect(subjects()).toEqual(["CareHomesSupportDocs.org: your organization's file storage is full"]);
    expect((await testDb.storageAlert.findMany()).map((a) => a.thresholdPct).sort()).toEqual([100, 80]);

    vi.mocked(sendEmail).mockClear();
    expect((await checkStorageAlerts(org.id)).sent).toBeNull();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("five checks at the same moment still email each admin exactly once", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 9 * MB });
    const results = await Promise.all(Array.from({ length: 5 }, () => checkStorageAlerts(org.id)));
    expect(results.filter((r) => r.sent === 80)).toHaveLength(1);
    expect(recipients()).toEqual(["admin1@sunrise.test", "admin2@sunrise.test"]);
  });

  it("deleted files do not count towards the threshold", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 9 * MB, deletedAt: new Date() });
    expect((await checkStorageAlerts(org.id)).sent).toBeNull();
  });

  it("a new limit re-arms the alerts", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 8 * MB });
    await checkStorageAlerts(org.id);
    vi.mocked(sendEmail).mockClear();

    vi.stubEnv("STORAGE_LIMIT_MB_TIER_A", "9");
    expect((await checkStorageAlerts(org.id)).sent).toBe(80);
    expect(recipients()).toHaveLength(2);
  });

  it("if every email fails, the alert is not marked sent and the next check retries", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 8 * MB });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(sendEmail).mockRejectedValue(new Error("smtp down"));

    expect(await checkStorageAlerts(org.id)).toEqual({ sent: null, recipients: 2, failed: 2 });
    expect(await testDb.storageAlert.count()).toBe(0);
    expect(await testDb.auditLog.count({ where: { action: "STORAGE_ALERT_SENT" } })).toBe(0);

    vi.mocked(sendEmail).mockReset().mockResolvedValue(undefined);
    expect((await checkStorageAlerts(org.id)).sent).toBe(80);
    errors.mockRestore();
  });

  it("if one of two emails fails, the alert counts as sent and the failure is audited", async () => {
    const { org, member } = await setup();
    await createMemberFile({ userId: member.id, fileSize: 8 * MB });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error("smtp hiccup"));

    expect(await checkStorageAlerts(org.id)).toEqual({ sent: 80, recipients: 2, failed: 1 });
    const audit = await testDb.auditLog.findFirst({ where: { action: "STORAGE_ALERT_SENT" } });
    expect(audit!.metadata).toMatchObject({ failed: 1 });
    errors.mockRestore();
  });

  it("an organization with no ADMIN user: no email, but the alert is recorded and audited with 0 recipients", async () => {
    const org = await createOrg({ name: "No Admin Org" });
    await createMembership({ organizationId: org.id, plan: "TIER_A", status: "ACTIVE" });
    const member = await createUser({ organizationId: org.id, role: "MEMBER" });
    await createMemberFile({ userId: member.id, fileSize: 8 * MB });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await checkStorageAlerts(org.id)).toEqual({ sent: 80, recipients: 0, failed: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("has no ADMIN user"));
    expect(await testDb.auditLog.count({ where: { action: "STORAGE_ALERT_SENT" } })).toBe(1);
    warn.mockRestore();
  });

  it("wired into the upload: the upload that crosses 80% triggers the email; the one before does not", async () => {
    const { member } = await setup();
    setRequestCookies(await authCookie(member));
    const metadata = await route.middleware({ req: new Request("http://localhost/api/uploadthing"), files: [], input: undefined });

    await route.onUploadComplete({ metadata, file: uploaded(7 * MB) });
    expect(sendEmail).not.toHaveBeenCalled();

    await route.onUploadComplete({ metadata, file: uploaded(1 * MB) });
    expect(recipients()).toEqual(["admin1@sunrise.test", "admin2@sunrise.test"]);
  });

  it("a mail outage never fails the upload itself", async () => {
    const { member } = await setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(sendEmail).mockRejectedValue(new Error("smtp down"));
    await expect(route.onUploadComplete({ metadata: { userId: member.id }, file: uploaded(9 * MB) })).resolves.not.toThrow();
    expect(await testDb.memberFile.count()).toBe(1);
    errors.mockRestore();
  });
});
