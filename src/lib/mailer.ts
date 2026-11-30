import { describeMailError } from "@/lib/log-safe";
import nodemailer from "nodemailer";

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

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
    await transporter.sendMail({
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
