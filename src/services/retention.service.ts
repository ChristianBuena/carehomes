import { prisma } from "@/lib/prisma";
import { recordAudit } from "@/services/audit.service";

/**
 * Retention cleanup (scripts/retention-cleanup.ts, docs/DEPLOY.md section 9).
 *
 * Nothing here runs on its own: the script is started by a person or a
 * scheduler, is a dry run by default, and deletes only with --apply plus
 * RETENTION_CLEANUP_CONFIRM=DELETE. Each category is off until its period is
 * set; an empty value means "keep forever".
 *
 *   RETENTION_DELETED_USER_FILES_DAYS   UploadThing files that no database
 *       row refers to any more (left behind when a user, and with it their
 *       MemberFile rows, is deleted; also uploads whose record was never
 *       written). Age = UploadThing upload time.
 *   RETENTION_REVOKED_SHARE_LINK_DAYS   share links revoked this long ago.
 *       The link row goes (with its file list and access log rows); the
 *       shared files themselves stay. Download events stay in the AuditLog.
 *   RETENTION_REJECTED_REBUTTAL_DAYS    the stored document (Cloudinary) and
 *       approved copy of rebuttals rejected this long ago. The rebuttal row,
 *       its text and its moderation history stay.
 */

export const RETENTION_ENV = {
  orphanFileDays: "RETENTION_DELETED_USER_FILES_DAYS",
  revokedShareLinkDays: "RETENTION_REVOKED_SHARE_LINK_DAYS",
  rejectedRebuttalDays: "RETENTION_REJECTED_REBUTTAL_DAYS",
} as const;

export type RetentionConfig = { [K in keyof typeof RETENTION_ENV]: number | null };

export function retentionConfigFromEnv(env: Record<string, string | undefined> = process.env): RetentionConfig {
  const read = (name: string): number | null => {
    const raw = env[name]?.trim();
    if (!raw) return null;
    const days = Number(raw);
    if (!Number.isInteger(days) || days < 1) {
      // A typo must never turn into "delete everything now".
      throw new Error(`${name} must be a whole number of days, 1 or more`);
    }
    return days;
  };
  return {
    orphanFileDays: read(RETENTION_ENV.orphanFileDays),
    revokedShareLinkDays: read(RETENTION_ENV.revokedShareLinkDays),
    rejectedRebuttalDays: read(RETENTION_ENV.rejectedRebuttalDays),
  };
}

export type StoredFile = { key: string; uploadedAt: number; size: number; status: string };

export type RetentionStorage = {
  listStoredMemberFiles(): Promise<StoredFile[]>;
  deleteStoredMemberFiles(keys: string[]): Promise<void>;
  deleteRebuttalDocument(url: string): Promise<void>;
};

export type RetentionCandidate =
  | { kind: "DELETED_USER_FILE"; fileKey: string; uploadedAt: Date; size: number }
  | { kind: "REVOKED_SHARE_LINK"; id: string; revokedAt: Date }
  | { kind: "REJECTED_REBUTTAL_DOCUMENT"; id: string; rejectedAt: Date; documentUrl: string | null; watermarkedUrl: string | null };

export type RetentionPlan = {
  candidates: RetentionCandidate[];
  /** Categories not run, with the reason (not configured, safety refusal). */
  skipped: { category: keyof RetentionConfig; reason: string }[];
};

const DAY_MS = 24 * 60 * 60 * 1000;
const cutoff = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);

async function orphanFiles(days: number, now: Date, storage: RetentionStorage): Promise<RetentionCandidate[] | string> {
  const [stored, rows, templates] = await Promise.all([
    storage.listStoredMemberFiles(),
    prisma.memberFile.findMany({ select: { fileKey: true } }),
    prisma.template.findMany({ select: { fileUrl: true } }),
  ]);
  if (stored.length > 0 && rows.length === 0) {
    // Every stored file would look orphaned: almost certainly the wrong
    // database or the wrong UploadThing account. Refuse rather than guess.
    return "refused: UploadThing has files but the database has no MemberFile rows (wrong database or account?)";
  }
  const known = new Set(rows.map((r) => r.fileKey));
  const referencedByTemplate = (key: string) => templates.some((t) => t.fileUrl.includes(key));
  const before = cutoff(now, days).getTime();
  return stored
    .filter((f) => f.status === "Uploaded" && f.uploadedAt < before && !known.has(f.key) && !referencedByTemplate(f.key))
    .map((f) => ({ kind: "DELETED_USER_FILE" as const, fileKey: f.key, uploadedAt: new Date(f.uploadedAt), size: f.size }));
}

async function revokedShareLinks(days: number, now: Date): Promise<RetentionCandidate[]> {
  const links = await prisma.fileShareLink.findMany({
    where: { revokedAt: { not: null, lt: cutoff(now, days) } },
    select: { id: true, revokedAt: true },
    orderBy: { revokedAt: "asc" },
  });
  return links.map((l) => ({ kind: "REVOKED_SHARE_LINK" as const, id: l.id, revokedAt: l.revokedAt! }));
}

async function rejectedRebuttalDocuments(days: number, now: Date): Promise<RetentionCandidate[]> {
  const before = cutoff(now, days);
  const rows = await prisma.rebuttal.findMany({
    where: {
      status: "REJECTED",
      // Edited since (e.g. resubmitted then rejected again): wait for the newest rejection.
      updatedAt: { lt: before },
      OR: [{ documentUrl: { not: null } }, { watermarkedUrl: { not: null } }],
    },
    select: {
      id: true,
      documentUrl: true,
      watermarkedUrl: true,
      updatedAt: true,
      moderationLogs: { where: { toStatus: "REJECTED" }, orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true } },
    },
  });
  return rows
    .map((r) => ({ ...r, rejectedAt: r.moderationLogs[0]?.createdAt ?? r.updatedAt }))
    .filter((r) => r.rejectedAt < before)
    .map((r) => ({
      kind: "REJECTED_REBUTTAL_DOCUMENT" as const,
      id: r.id,
      rejectedAt: r.rejectedAt,
      documentUrl: r.documentUrl,
      watermarkedUrl: r.watermarkedUrl,
    }));
}

/** Read-only: what would be deleted. Never changes data or storage. */
export async function planRetention(config: RetentionConfig, storage: RetentionStorage, now = new Date()): Promise<RetentionPlan> {
  const plan: RetentionPlan = { candidates: [], skipped: [] };
  const notSet = (category: keyof RetentionConfig) =>
    plan.skipped.push({ category, reason: `${RETENTION_ENV[category]} is not set (keep forever)` });

  if (config.orphanFileDays === null) notSet("orphanFileDays");
  else {
    const found = await orphanFiles(config.orphanFileDays, now, storage);
    if (typeof found === "string") plan.skipped.push({ category: "orphanFileDays", reason: found });
    else plan.candidates.push(...found);
  }

  if (config.revokedShareLinkDays === null) notSet("revokedShareLinkDays");
  else plan.candidates.push(...(await revokedShareLinks(config.revokedShareLinkDays, now)));

  if (config.rejectedRebuttalDays === null) notSet("rejectedRebuttalDays");
  else plan.candidates.push(...(await rejectedRebuttalDocuments(config.rejectedRebuttalDays, now)));

  return plan;
}

export type RetentionOutcome = { candidate: RetentionCandidate; ok: boolean; error?: string };

const ageDays = (from: Date, now: Date) => Math.floor((now.getTime() - from.getTime()) / DAY_MS);

/**
 * Deletes every candidate, one at a time, and writes one AuditLog row per
 * deletion. A failure is reported and the rest continue. Re-checks each
 * database row just before deleting it, so a link un-revoked or a rebuttal
 * moved out of REJECTED since the plan was made is left alone.
 */
export async function applyRetention(plan: RetentionPlan, storage: RetentionStorage, now = new Date()): Promise<RetentionOutcome[]> {
  const out: RetentionOutcome[] = [];
  for (const c of plan.candidates) {
    try {
      if (c.kind === "DELETED_USER_FILE") {
        if (await prisma.memberFile.findUnique({ where: { fileKey: c.fileKey }, select: { id: true } })) {
          throw new Error("skipped: a MemberFile row now refers to this file");
        }
        await storage.deleteStoredMemberFiles([c.fileKey]);
        await recordAudit({
          action: "RETENTION_FILE_DELETED",
          targetType: "StoredFile",
          targetId: c.fileKey,
          metadata: { category: "deleted_user_file", size: c.size, ageDays: ageDays(c.uploadedAt, now) },
        });
      } else if (c.kind === "REVOKED_SHARE_LINK") {
        const res = await prisma.fileShareLink.deleteMany({ where: { id: c.id, revokedAt: { not: null, lte: c.revokedAt } } });
        if (res.count === 0) throw new Error("skipped: the link changed or is gone");
        await recordAudit({
          action: "RETENTION_SHARE_LINK_DELETED",
          targetType: "FileShareLink",
          targetId: c.id,
          metadata: { category: "revoked_share_link", ageDays: ageDays(c.revokedAt, now) },
        });
      } else {
        const still = await prisma.rebuttal.findFirst({ where: { id: c.id, status: "REJECTED" }, select: { id: true } });
        if (!still) throw new Error("skipped: the rebuttal is no longer rejected");
        if (c.documentUrl) await storage.deleteRebuttalDocument(c.documentUrl);
        if (c.watermarkedUrl && !c.watermarkedUrl.startsWith("data:")) await storage.deleteRebuttalDocument(c.watermarkedUrl);
        await prisma.rebuttal.update({
          where: { id: c.id },
          data: { documentUrl: null, watermarkedUrl: null },
        });
        await recordAudit({
          action: "RETENTION_REBUTTAL_DOCUMENT_DELETED",
          targetType: "Rebuttal",
          targetId: c.id,
          metadata: {
            category: "rejected_rebuttal_document",
            document: c.documentUrl !== null,
            approvedCopy: c.watermarkedUrl !== null,
            ageDays: ageDays(c.rejectedAt, now),
          },
        });
      }
      out.push({ candidate: c, ok: true });
    } catch (err) {
      out.push({ candidate: c, ok: false, error: err instanceof Error ? err.message : "error" });
    }
  }
  return out;
}

/** One line per candidate, ids and keys only (no names, emails or URLs). */
export function describeCandidate(c: RetentionCandidate): string {
  if (c.kind === "DELETED_USER_FILE") return `deleted-user file  key=${c.fileKey}  uploaded=${c.uploadedAt.toISOString()}  bytes=${c.size}`;
  if (c.kind === "REVOKED_SHARE_LINK") return `revoked share link id=${c.id}  revoked=${c.revokedAt.toISOString()}`;
  return `rejected rebuttal  id=${c.id}  rejected=${c.rejectedAt.toISOString()}  document=${c.documentUrl ? "yes" : "no"}  approvedCopy=${c.watermarkedUrl ? "yes" : "no"}`;
}
