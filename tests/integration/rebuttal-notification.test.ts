/**
 * Both ways of submitting a rebuttal email the moderators, through one shared
 * function (src/services/rebuttal-notification.service.ts):
 *   - the dashboard form: server action submitRebuttal (was: no email at all)
 *   - POST /api/rebuttal
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("@/lib/mailer", () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }));
const mockGetUserFromRequest = vi.fn();
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  getUserFromRequest: () => mockGetUserFromRequest(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { resetDb, testDb, disconnectDb, createOrg, createMembership, createUser, createFacility } from "../helpers/db";
import { buildRequest, authCookie } from "../helpers/http";
import { sendEmail } from "@/lib/mailer";
import { submitRebuttal } from "@/app/actions/rebuttals";
import { POST as submitViaApi } from "@/app/api/rebuttal/route";
import { NEW_REBUTTAL_SUBJECT, newRebuttalEmail } from "@/services/rebuttal-notification.service";

const ROOT = path.resolve(__dirname, "..", "..");

async function setup() {
  const org = await createOrg();
  await createMembership({ organizationId: org.id, plan: "TIER_A", status: "ACTIVE" });
  const member = await createUser({ organizationId: org.id, role: "MEMBER", email: "author@example.com" });
  const facility = await createFacility({ organizationId: org.id, createdById: member.id, name: "Sunrise Care Home" });
  const admin = await createUser({ role: "ADMIN", email: "admin@example.com", name: "Ada Admin" });
  const moderator = await createUser({ role: "MODERATOR", email: "mod@example.com", name: "Mo Moderator" });
  await createUser({ organizationId: org.id, role: "MEMBER", email: "teammate@example.com" });
  return { org, member, facility, admin, moderator };
}

function viaForm(member: { id: string; email: string; organizationId: string | null }, facilityId: string, title: string) {
  mockGetUserFromRequest.mockResolvedValue({ userId: member.id, email: member.email, role: "MEMBER", orgId: member.organizationId ?? "" });
  const fd = new FormData();
  fd.append("title", title);
  fd.append("facilityId", facilityId);
  fd.append("content", "The cited condition was corrected the same day.");
  fd.append("redactionAcknowledged", "on");
  return submitRebuttal(fd);
}

async function viaApi(member: Parameters<typeof authCookie>[0], facilityId: string, title: string) {
  return submitViaApi(
    buildRequest("http://localhost/api/rebuttal", {
      method: "POST",
      body: { title, content: "The cited condition was corrected the same day.", facilityId },
      cookies: await authCookie(member),
    })
  );
}

const sent = () => vi.mocked(sendEmail).mock.calls.map(([p]) => p);
/** The email with the date line removed, so two submissions can be compared. */
const shape = (p: { to: string; subject: string; text: string }) => ({ ...p, text: p.text.replace(/^Submitted: .*$/m, "Submitted: <date>") });

beforeEach(async () => {
  await resetDb();
  vi.clearAllMocks();
  mockGetUserFromRequest.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(disconnectDb);

describe("moderators are emailed about a new rebuttal, whichever way it is submitted", () => {
  it("FIXED: the dashboard form (server action) emails every ADMIN and MODERATOR, and nobody else", async () => {
    const { member, facility } = await setup();
    expect(await viaForm(member, facility.id, "Response to citation 4410")).toEqual({ success: true });

    expect(sent().map((p) => p.to).sort()).toEqual(["admin@example.com", "mod@example.com"]);
    for (const p of sent()) {
      expect(p.subject).toBe(NEW_REBUTTAL_SUBJECT);
      expect(p.text).toContain("Facility: Sunrise Care Home");
      expect(p.text).toContain("Rebuttal Title: Response to citation 4410");
    }
    expect(sent().find((p) => p.to === "admin@example.com")!.text).toMatch(/^Hi Ada Admin,/);
  });

  it("the API route sends the same emails to the same people", async () => {
    const { member, facility } = await setup();
    expect((await viaApi(member, facility.id, "Response to citation 4410")).status).toBe(200);
    expect(sent().map((p) => p.to).sort()).toEqual(["admin@example.com", "mod@example.com"]);
  });

  it("both paths produce identical emails for the same submission (cannot drift apart)", async () => {
    const { member, facility } = await setup();
    await viaForm(member, facility.id, "Same title");
    const fromForm = sent().map(shape).sort((a, b) => a.to.localeCompare(b.to));
    vi.mocked(sendEmail).mockClear();

    await viaApi(member, facility.id, "Same title");
    const fromApi = sent().map(shape).sort((a, b) => a.to.localeCompare(b.to));

    expect(fromForm).toHaveLength(2);
    expect(fromApi.map((p) => ({ ...p, html: undefined }))).toEqual(fromForm.map((p) => ({ ...p, html: undefined })));
  });

  it("a mail outage never fails the submission on either path, and one failed address does not stop the others", async () => {
    const { member, facility } = await setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    vi.mocked(sendEmail).mockRejectedValueOnce(new Error("smtp hiccup"));
    expect(await viaForm(member, facility.id, "Form during outage")).toEqual({ success: true });
    expect(sendEmail).toHaveBeenCalledTimes(2);

    vi.mocked(sendEmail).mockRejectedValue(new Error("smtp down"));
    expect((await viaApi(member, facility.id, "API during outage")).status).toBe(200);

    expect(await testDb.rebuttal.count({ where: { status: "PENDING" } })).toBe(2);
    errors.mockRestore();
  });

  it("a refused submission emails nobody (form and API)", async () => {
    const { facility } = await setup();
    const strangerOrg = await createOrg();
    const stranger = await createUser({ organizationId: strangerOrg.id, role: "MEMBER", email: "stranger@example.com" });

    expect((await viaForm(stranger, facility.id, "Not mine")).success).toBe(false);
    expect((await viaApi(stranger, facility.id, "Not mine")).status).toBe(403);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("the member-supplied title and facility name are escaped in the HTML part", () => {
    const mail = newRebuttalEmail("Ada", { rebuttalTitle: '<img src=x onerror="alert(1)">', facilityName: "A & B <Care>" });
    expect(mail.html).not.toContain("<img");
    expect(mail.html).toContain("&#60;img src=x onerror=&#34;alert(1)&#34;&#62;");
    expect(mail.html).toContain("A &#38; B &#60;Care&#62;");
    // The plain-text part is not HTML, so it keeps the text as typed.
    expect(mail.text).toContain('Rebuttal Title: <img src=x onerror="alert(1)">');
  });

  it("guard: neither submission path sends this email on its own; both call the shared function", () => {
    for (const f of ["src/app/actions/rebuttals.ts", "src/app/api/rebuttal/route.ts"]) {
      const src = fs.readFileSync(path.join(ROOT, f), "utf8");
      expect(src, f).toContain("notifyModeratorsOfNewRebuttal(");
      expect(src, f).not.toMatch(/sendEmail\s*\(/);
      expect(src, f).not.toContain("New Rebuttal Submitted");
    }
  });
});
