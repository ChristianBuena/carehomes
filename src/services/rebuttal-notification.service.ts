import { prisma } from "@/lib/prisma";
import { sendEmail } from "@/lib/mailer";
import { describeMailError } from "@/lib/log-safe";

/**
 * The one place that tells moderators about a new rebuttal. Both ways of
 * submitting call it, so they cannot drift apart again:
 *   - the dashboard form (server action submitRebuttal, src/app/actions/rebuttals.ts)
 *   - POST /api/rebuttal (src/app/api/rebuttal/route.ts)
 * tests/integration/rebuttal-notification.test.ts checks both, and that
 * neither sends this email on its own.
 *
 * Every ADMIN and MODERATOR account is emailed. It never throws: a mail
 * problem is logged and must not fail the submission, which is already saved.
 */
export const NEW_REBUTTAL_SUBJECT = "CareHomesSupportDocs.org — New Rebuttal Submitted for Review";

export type NewRebuttalNotice = {
  rebuttalTitle: string;
  facilityName: string;
  submittedAt?: Date;
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function newRebuttalEmail(recipientName: string, notice: NewRebuttalNotice) {
  const submitted = (notice.submittedAt ?? new Date()).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const link = `${process.env.NEXT_PUBLIC_APP_URL ?? ""}/dashboard/moderation`;
  const text =
    `Hi ${recipientName},\n\nA new rebuttal has been submitted and requires your review.\n\n` +
    `Facility: ${notice.facilityName}\nRebuttal Title: ${notice.rebuttalTitle}\nSubmitted: ${submitted}\n\n` +
    `Review it here: ${link}\n\n— CareHomesSupportDocs Team`;
  // Title and facility name are member-supplied: escaped in the HTML part.
  const html = `
              <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: #f9fafb; border-radius: 8px;">
                <div style="background: #1d3557; padding: 24px; border-radius: 8px 8px 0 0; text-align: center;">
                  <h1 style="color: #ffffff; margin: 0; font-size: 22px;">CareHomesSupportDocs.org</h1>
                </div>
                <div style="background: #ffffff; padding: 32px; border-radius: 0 0 8px 8px;">
                  <h2 style="color: #1d3557; margin-top: 0;">📋 New Rebuttal Submitted</h2>
                  <p style="color: #374151;">Hi <strong>${esc(recipientName)}</strong>,</p>
                  <p style="color: #374151;">A new rebuttal has been submitted and is waiting for your review.</p>
                  <div style="background: #f0f9ff; border: 1px solid #bae6fd; border-radius: 8px; padding: 16px; margin: 24px 0;">
                    <p style="margin: 0; color: #0369a1;"><strong>Facility:</strong> ${esc(notice.facilityName)}</p>
                    <p style="margin: 8px 0 0; color: #0369a1;"><strong>Rebuttal Title:</strong> ${esc(notice.rebuttalTitle)}</p>
                    <p style="margin: 8px 0 0; color: #0369a1;"><strong>Submitted:</strong> ${esc(submitted)}</p>
                  </div>
                  <p style="color: #374151;">Please log in to the moderation dashboard to review, approve, or reject this submission.</p>
                  <div style="text-align: center; margin: 32px 0;">
                    <a href="${esc(link)}" style="background: #1d3557; color: #ffffff; padding: 12px 32px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Go to Moderation Dashboard</a>
                  </div>
                  <p style="color: #6b7280; font-size: 13px; margin-top: 32px; border-top: 1px solid #e5e7eb; padding-top: 16px;">You are receiving this because you are an Admin or Moderator on CareHomesSupportDocs.org.<br/>— CareHomesSupportDocs Team</p>
                </div>
              </div>
            `;
  return { subject: NEW_REBUTTAL_SUBJECT, text, html };
}

export async function notifyModeratorsOfNewRebuttal(
  notice: NewRebuttalNotice
): Promise<{ recipients: number; failed: number }> {
  try {
    const moderators = await prisma.user.findMany({
      where: { role: { in: ["ADMIN", "MODERATOR"] } },
      select: { email: true, name: true },
    });
    const results = await Promise.allSettled(
      moderators.map((m) => sendEmail({ to: m.email, ...newRebuttalEmail(m.name, notice) }))
    );
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    for (const f of failures) console.error("[rebuttal] Moderator alert failed:", describeMailError(f.reason));
    console.log(`Moderator alert sent to ${moderators.length - failures.length} of ${moderators.length} recipient(s)`);
    return { recipients: moderators.length, failed: failures.length };
  } catch (err) {
    console.error("[rebuttal] Moderator alert failed:", err instanceof Error ? err.message : "error");
    return { recipients: 0, failed: 0 };
  }
}
