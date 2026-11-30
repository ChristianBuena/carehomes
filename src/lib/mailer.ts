import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describeMailError } from "@/lib/log-safe";
import { assertTestOnlySetting } from "@/lib/test-only";
import nodemailer, { type SendMailOptions } from "nodemailer";

type Mailer = { sendMail: (mail: SendMailOptions) => Promise<unknown> };

/**
 * Test-only outbox: with MAIL_OUTBOX_DIR set, nodemailer still composes every
 * message, but it is written to that folder as an .eml file instead of being
 * sent, so browser tests can read the login code. Refused unless DATABASE_URL
 * names a *_test database (src/lib/test-only.ts).
 */
function outboxMailer(dir: string): Mailer {
  assertTestOnlySetting("MAIL_OUTBOX_DIR");
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
  return {
    sendMail: async (mail) => {
      const info = await stream.sendMail(mail);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${Date.now()}-${randomUUID()}.eml`), info.message as Buffer);
      return info;
    },
  };
}

let transporter: Mailer | undefined;
function getTransporter(): Mailer {
  transporter ??= process.env.MAIL_OUTBOX_DIR
    ? outboxMailer(process.env.MAIL_OUTBOX_DIR)
    : nodemailer.createTransport({
        service: "gmail",
        auth: {
          user: process.env.EMAIL_USER,
          pass: process.env.EMAIL_PASS,
        },
      });
  return transporter;
}

export type SendEmailParams = {
  to: string;
  subject: string;
  text: string;
  html?: string;
};

// nodemailer reads `to` as an address LIST ("a@x, b@y", groups, CR/LF folding),
// so a value with a second address in it would add a recipient. Every caller
// sends to exactly one stored address; refuse anything else.
const SINGLE_ADDRESS = /^[^\s@,;:<>()"\\[\]]+@[^\s@,;:<>()"\\[\]]+$/;

export const sendEmail = async ({
  to,
  subject,
  text,
  html,
}: SendEmailParams) => {
  if (!SINGLE_ADDRESS.test(to)) {
    // No address in the message or the log (SOW 11.3 "limit PII").
    throw new Error("[mail] Refused: recipient is not a single email address");
  }
  try {
    await getTransporter().sendMail({
      from: `CareHomesSupportDocs.org <${process.env.EMAIL_USER}>`,
      to,
      subject,
      text,
      html,
    });

    // No recipient address in logs (SOW 11.3 "limit PII").
  } catch (error) {
    console.error("[mail] Send failed:", describeMailError(error));
    throw error;
  }
};
