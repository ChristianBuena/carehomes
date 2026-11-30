import { prisma } from "@/lib/prisma";
import { sendEmail } from "@/lib/mailer";
import { describeMailError } from "@/lib/log-safe";
import { recordAudit } from "@/services/audit.service";
import { formatBytes, storageLimitBytes } from "@/services/storage.service";
import type { MembershipPlan } from "@/generated/prisma/enums";

/**
 * Storage alerts: when an organization's member files reach 80% and 100% of
 * its limit, every ADMIN user of that organization is emailed, once per
 * threshold.
 *
 * - No limit (STORAGE_LIMIT_MB_* unset, plan NONE, no organization): no alert.
 * - "Once" is enforced by the StorageAlert table's unique key
 *   (organization, threshold, limit), so concurrent uploads send one email.
 *   A different limit re-arms both thresholds; usage going down does not.
 * - Jumping straight past both thresholds sends the 100% email only, and the
 *   80% one is marked as done.
 * - If every email to the recipients fails, the claim is released so the next
 *   upload tries again. An organization with no ADMIN user gets no email; the
 *   alert is still recorded and audited with recipients 0.
 */
export const STORAGE_ALERT_THRESHOLDS = [80, 100] as const;
export type StorageAlertThreshold = (typeof STORAGE_ALERT_THRESHOLDS)[number];

export type StorageAlertResult = {
  /** The threshold emailed about, if any. */
  sent: StorageAlertThreshold | null;
  recipients: number;
  failed: number;
};

const NONE: StorageAlertResult = { sent: null, recipients: 0, failed: 0 };

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2002";
}

async function orgUsage(organizationId: string) {
  const [org, agg] = await Promise.all([
    prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true, membership: { select: { plan: true } } },
    }),
    prisma.memberFile.aggregate({
      where: { deletedAt: null, user: { organizationId } },
      _sum: { fileSize: true },
    }),
  ]);
  if (!org) return null;
  const plan: MembershipPlan = org.membership?.plan ?? "NONE";
  return { name: org.name, plan, usedBytes: agg._sum.fileSize ?? 0, limitBytes: storageLimitBytes(plan) };
}

function alertEmail(threshold: StorageAlertThreshold, orgName: string, usedBytes: number, limitBytes: number, percent: number) {
  const usage = `${formatBytes(usedBytes)} of ${formatBytes(limitBytes)} (${percent}%)`;
  const subject =
    threshold === 100
      ? "CareHomesSupportDocs.org: your organization's file storage is full"
      : "CareHomesSupportDocs.org: your organization's file storage is 80% full";
  const action =
    threshold === 100
      ? "New uploads are refused until files are deleted or the storage limit is raised."
      : "Uploads will be refused once the limit is reached. Delete files you no longer need, or contact support about a larger plan.";
  const link = `${process.env.NEXT_PUBLIC_APP_URL ?? ""}/dashboard/files`;
  const text = `Hello,\n\nFile storage for ${orgName} is at ${usage}.\n\n${action}\n\nManage files: ${link}\n\n— CareHomesSupportDocs.org`;
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<p>Hello,</p><p>File storage for <strong>${esc(orgName)}</strong> is at <strong>${esc(usage)}</strong>.</p><p>${esc(action)}</p><p><a href="${esc(link)}">Manage files</a></p><p>— CareHomesSupportDocs.org</p>`;
  return { subject, text, html };
}

/**
 * Checks one organization's usage and sends the alert for the highest
 * threshold newly reached. Safe to call after every upload; never throws for
 * mail problems (logged), but does throw for a malformed STORAGE_LIMIT_MB_*.
 */
export async function checkStorageAlerts(organizationId: string): Promise<StorageAlertResult> {
  const usage = await orgUsage(organizationId);
  if (!usage || usage.limitBytes === null) return NONE;

  const { usedBytes, limitBytes } = usage;
  const percent = Math.round((usedBytes / limitBytes) * 1000) / 10;
  const reached = STORAGE_ALERT_THRESHOLDS.filter((t) => usedBytes >= (limitBytes * t) / 100);
  if (reached.length === 0) return NONE;

  const recipients = await prisma.user.findMany({
    where: { organizationId, role: "ADMIN" },
    select: { email: true },
  });

  // Claim every reached threshold; only the one that inserts a row sends.
  const claimed: { id: string; threshold: StorageAlertThreshold }[] = [];
  for (const threshold of reached) {
    try {
      const row = await prisma.storageAlert.create({
        data: {
          organizationId,
          thresholdPct: threshold,
          limitBytes: BigInt(limitBytes),
          usedBytes: BigInt(usedBytes),
          recipientCount: recipients.length,
        },
        select: { id: true },
      });
      claimed.push({ id: row.id, threshold });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
  if (claimed.length === 0) return NONE;

  const top = claimed[claimed.length - 1].threshold;
  const mail = alertEmail(top, usage.name, usedBytes, limitBytes, percent);
  let failed = 0;
  for (const r of recipients) {
    try {
      await sendEmail({ to: r.email, ...mail });
    } catch (err) {
      failed += 1;
      console.error("[storage-alert] Send failed:", describeMailError(err));
    }
  }

  if (recipients.length > 0 && failed === recipients.length) {
    // Nobody was told: release the claims so the next upload retries.
    await prisma.storageAlert.deleteMany({ where: { id: { in: claimed.map((c) => c.id) } } });
    return { sent: null, recipients: recipients.length, failed };
  }

  if (recipients.length === 0) {
    console.warn(`[storage-alert] Organization ${organizationId} reached ${top}% of its storage limit but has no ADMIN user to notify`);
  }

  await recordAudit({
    action: "STORAGE_ALERT_SENT",
    targetType: "Organization",
    targetId: organizationId,
    metadata: { threshold: top, percentUsed: percent, usedBytes, limitBytes, recipients: recipients.length, failed },
  });

  return { sent: top, recipients: recipients.length, failed };
}
