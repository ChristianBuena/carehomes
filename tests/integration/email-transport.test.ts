import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

/**
 * Every email path, end to end, through the REAL nodemailer (10.x) and the
 * REAL `@/lib/mailer`. Only the transport is replaced: nodemailer's built-in
 * stream transport composes the full RFC 822 message in memory and never
 * opens a socket, so no mail leaves this machine.
 *
 * Other test files mock `@/lib/mailer` itself, so they would not notice if a
 * nodemailer upgrade broke message composition. This file does.
 */
const { sent, failNext } = vi.hoisted(() => ({
  sent: [] as { envelope: { from: string; to: string[] }; raw: string }[],
  failNext: { value: false },
}));

vi.mock("nodemailer", async (importOriginal) => {
  const real = (await importOriginal<typeof import("nodemailer")>()).default;
  const createTransport = (options: unknown) => {
    // The app asks for Gmail SMTP; prove it still does, then swap in the fake.
    expect(options).toMatchObject({ service: "gmail" });
    const fake = real.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
    return {
      sendMail: async (mail: Parameters<typeof fake.sendMail>[0]) => {
        if (failNext.value) {
          failNext.value = false;
          throw Object.assign(new Error("Invalid login: 535 bad credentials for user@example.com"), {
            code: "EAUTH",
            responseCode: 535,
            command: "AUTH PLAIN",
          });
        }
        const info = await fake.sendMail(mail);
        const envelope = info.envelope as { from: string; to: string[] };
        sent.push({ envelope, raw: (info.message as Buffer).toString("utf8") });
        return info;
      },
    };
  };
  return { default: { ...real, createTransport } };
});

const { mockSubscriptionsRetrieve } = vi.hoisted(() => ({ mockSubscriptionsRetrieve: vi.fn() }));
vi.mock("@/lib/stripe", async () => {
  const Stripe = (await import("stripe")).default;
  const real = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: "2026-05-27.dahlia" });
  return { stripe: { webhooks: real.webhooks, subscriptions: { retrieve: mockSubscriptionsRetrieve } } };
});

import Stripe from "stripe";
import { parseMail } from "../helpers/mail";
import { resetDb, testDb, disconnectDb, createOrg, createMembership, createUser, createFacility, createRebuttal } from "../helpers/db";
import { buildRequest, authCookie } from "../helpers/http";
import { setRequestHeaders, clearRequestContext } from "../helpers/nextRequestContext";
import { sendEmail } from "@/lib/mailer";
import { createMfaOtp, verifyMfaOtp } from "@/services/mfa.service";
import { createTakedownRequest } from "@/services/takedown.service";
import { POST as webhook } from "@/app/api/stripe/webhook/route";
import { POST as moderate } from "@/app/api/moderation/route";

function signedWebhookRequest(payload: object) {
  const body = JSON.stringify(payload);
  const header = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: process.env.STRIPE_WEBHOOK_SECRET! });
  const headers = { "stripe-signature": header, "content-type": "application/json" };
  setRequestHeaders(headers);
  return new Request("http://localhost/api/stripe/webhook", { method: "POST", headers, body });
}

function only(to: string) {
  const mine = sent.filter((m) => m.envelope.to.includes(to));
  expect(mine).toHaveLength(1);
  return parseMail(mine[0].raw);
}

beforeEach(async () => {
  await resetDb();
  sent.length = 0;
  failNext.value = false;
  vi.clearAllMocks();
  clearRequestContext();
});
afterAll(disconnectDb);

describe("nodemailer 10 with a fake transport: every email path", () => {
  it("login code: the emailed code is a real, verifiable code, in text and HTML", async () => {
    const email = "login-code@example.com";
    await createMfaOtp(email);

    const mail = only(email);
    expect(mail.headers.subject).toBe("Your CareHomesSupportDocs.org Verification Code");
    expect(mail.headers.from).toMatch(/^"CareHomesSupportDocs\.org" <[^>]+>$/);
    const code = /Your OTP is: (\d{6})/.exec(mail.text)?.[1];
    expect(code).toMatch(/^\d{6}$/);
    expect(mail.html).toContain(code!);
    expect(mail.raw).toMatch(/^Content-Type: multipart\/alternative/m);
    await expect(verifyMfaOtp(email, code!)).resolves.toBe(true);
  });

  it("login code: a transport failure is reported, the code is rolled back, and the log has no address", async () => {
    const email = "fails@example.com";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    failNext.value = true;

    await expect(createMfaOtp(email)).rejects.toThrow("Failed to send OTP email");
    expect(await testDb.mfaOtp.count({ where: { email } })).toBe(0);
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).not.toContain("user@example.com");
    expect(logged).not.toContain(email);
    errors.mockRestore();
  });

  it("welcome / confirmation: checkout.session.completed sends the 'Membership is Active' email", async () => {
    const org = await createOrg();
    const user = await createUser({ organizationId: org.id, role: "MEMBER", name: "Pat Owner" });
    const res = await webhook(
      signedWebhookRequest({
        id: "evt_mail_checkout",
        type: "checkout.session.completed",
        data: { object: { metadata: { orgId: org.id, priceId: process.env.STRIPE_PRICE_B }, customer: "cus_m", subscription: null } },
      })
    );
    expect(res.status).toBe(200);

    const mail = only(user.email);
    expect(mail.headers.subject).toBe("Your CareHomesSupportDocs.org Membership is Active!");
    expect(mail.text).toContain("Hi Pat Owner");
    expect(mail.html).toContain("Membership Activated!");
  });

  it("renewal, payment failed, upcoming renewal and cancellation each send one email", async () => {
    const org = await createOrg();
    await createMembership({ organizationId: org.id, plan: "TIER_B", status: "ACTIVE", stripeSubscriptionId: "sub_mail" });
    const user = await createUser({ organizationId: org.id, role: "MEMBER" });
    mockSubscriptionsRetrieve.mockResolvedValue({ current_period_end: Math.floor(Date.now() / 1000) + 2592000 });

    const events = [
      { type: "invoice.payment_failed", object: { subscription: "sub_mail", attempt_count: 1 }, subject: /payment/i },
      { type: "invoice.payment_succeeded", object: { subscription: "sub_mail", billing_reason: "subscription_cycle" }, subject: /^Your Membership Has Renewed$/ },
      { type: "invoice.upcoming", object: { subscription: "sub_mail", currency: "usd", amount_due: 4900, period_end: 1900000000 }, subject: /^Upcoming Membership Renewal$/ },
      { type: "customer.subscription.deleted", object: { id: "sub_mail" }, subject: /^Your Membership Has Been Canceled$/ },
    ];
    for (const [i, e] of events.entries()) {
      sent.length = 0;
      const res = await webhook(signedWebhookRequest({ id: `evt_mail_${i}`, type: e.type, data: { object: e.object } }));
      expect(res.status, e.type).toBe(200);
      expect(only(user.email).headers.subject, e.type).toMatch(e.subject);
    }
  });

  it("moderation decision emails the member; rebuttal title cannot inject headers", async () => {
    const org = await createOrg();
    const author = await createUser({ organizationId: org.id, role: "MEMBER" });
    const facility = await createFacility({ organizationId: org.id, createdById: author.id });
    const rebuttal = await createRebuttal({
      userId: author.id,
      facilityId: facility.id,
      title: "Title\r\nBcc: attacker@example.com",
    });
    const moderator = await createUser({ role: "MODERATOR", organizationId: null });

    const res = await moderate(
      buildRequest("http://localhost/api/moderation", {
        method: "POST",
        body: { id: rebuttal.id, action: "reject" },
        cookies: await authCookie(moderator),
      })
    );
    expect(res.status).toBe(200);

    const mail = only(author.email);
    expect(sent.flatMap((m) => m.envelope.to)).not.toContain("attacker@example.com");
    // The title is printed in the body; it must never reach the header block.
    expect(mail.headers.bcc).toBeUndefined();
    expect(Object.keys(mail.headers)).not.toContain("bcc");
    expect(mail.headers.to).toBe(author.email);
  });

  it("takedown: acknowledgment to the requester and an alert to every admin and moderator", async () => {
    const admin = await createUser({ role: "ADMIN", organizationId: null });
    const mod = await createUser({ role: "MODERATOR", organizationId: null });
    const req = await createTakedownRequest({
      requesterName: "Requester",
      requesterEmail: "requester@example.com",
      facilityOrRebuttal: "Some Facility",
      reason: "OTHER",
      supportingInfo: "details",
    });

    expect(only("requester@example.com").headers.subject).toContain(req.ticketNumber);
    expect(only(admin.email).headers.subject).toBe(`[URGENT 72h SLA] New Takedown Request ${req.ticketNumber}`);
    expect(only(mod.email).headers.subject).toBe(`[URGENT 72h SLA] New Takedown Request ${req.ticketNumber}`);
  });

  it.each([
    "a@example.com\r\nBcc: attacker@example.com",
    "a@example.com, attacker@example.com",
    "a@example.com;attacker@example.com",
    "Group: attacker@example.com;",
    "Name <attacker@example.com>",
    "",
  ])("sendEmail refuses a recipient that is not one plain address: %j", async (to) => {
    await expect(sendEmail({ to, subject: "s", text: "t" })).rejects.toThrow(
      "recipient is not a single email address"
    );
    expect(sent).toHaveLength(0);
  });

  it("sendEmail still delivers to an ordinary address", async () => {
    await sendEmail({ to: "first.last+tag@sub.example.com", subject: "s", text: "t" });
    expect(sent.map((m) => m.envelope.to)).toEqual([["first.last+tag@sub.example.com"]]);
  });
});

describe("tests/helpers/mail parseMail", () => {
  it("decodes the non-ASCII subjects nodemailer encodes (RFC 2047)", async () => {
    await sendEmail({ to: "a@example.com", subject: "CareHomesSupportDocs.org — Your Rebuttal Has Been Approved", text: "t" });
    const mail = parseMail(sent[0].raw);
    expect(mail.raw).toMatch(/^Subject: =\?UTF-8\?/m);
    expect(mail.headers.subject).toBe("CareHomesSupportDocs.org — Your Rebuttal Has Been Approved");
  });
});
