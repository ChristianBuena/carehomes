import { vi } from "vitest";
import { sendEmail } from "@/lib/mailer";

/**
 * The login code is stored hashed, so tests read it where a real user does:
 * from the (mocked) email. Requires the test file to vi.mock("@/lib/mailer").
 */
export function lastOtpEmailedTo(email: string): string {
  const calls = vi.mocked(sendEmail).mock.calls.filter(([p]) => p.to === email);
  const code = /Your OTP is: (\d{6})/.exec(calls.at(-1)?.[0].text ?? "")?.[1];
  if (!code) throw new Error(`no OTP email was sent to ${email}`);
  return code;
}
