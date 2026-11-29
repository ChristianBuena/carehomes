import { prisma } from "@/lib/prisma";
import type { MembershipPlan } from "@/generated/prisma/enums";

/**
 * Per-organization storage limits for member files (UploadThing).
 *
 * The limit per membership tier comes from the environment, in megabytes:
 *   STORAGE_LIMIT_MB_TIER_A, STORAGE_LIMIT_MB_TIER_B, STORAGE_LIMIT_MB_TIER_C
 * Unset or empty means NO cap for that tier (the numbers are a business
 * decision, not set in code). Plan NONE and users without an organization
 * have no cap. Usage is always measured and shown to admins either way.
 *
 * Usage = sum of MemberFile.fileSize for files not deleted, uploaded by any
 * user of the organization (seats share one quota, like facilities).
 */

const LIMIT_ENV: Record<Exclude<MembershipPlan, "NONE">, string> = {
  TIER_A: "STORAGE_LIMIT_MB_TIER_A",
  TIER_B: "STORAGE_LIMIT_MB_TIER_B",
  TIER_C: "STORAGE_LIMIT_MB_TIER_C",
};

const MB = 1024 * 1024;

export function storageLimitBytes(
  plan: MembershipPlan | null | undefined,
  env: Record<string, string | undefined> = process.env
): number | null {
  if (!plan || plan === "NONE") return null;
  const raw = env[LIMIT_ENV[plan]]?.trim();
  if (!raw) return null;
  const mb = Number(raw);
  if (!Number.isFinite(mb) || mb <= 0) {
    // A typo must not silently remove the cap or block everyone.
    throw new Error(`${LIMIT_ENV[plan]} must be a positive number of megabytes`);
  }
  return Math.floor(mb * MB);
}

export type StorageUsage = {
  scope: "organization" | "user";
  organizationId: string | null;
  plan: MembershipPlan;
  usedBytes: number;
  fileCount: number;
  limitBytes: number | null;
};

/** Usage and limit for the quota the given user uploads into. */
export async function storageUsageForUser(userId: string): Promise<StorageUsage> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { organizationId: true, organization: { select: { membership: { select: { plan: true } } } } },
  });
  const organizationId = user?.organizationId ?? null;
  const plan: MembershipPlan = user?.organization?.membership?.plan ?? "NONE";
  const where = organizationId
    ? { deletedAt: null, user: { organizationId } }
    : { deletedAt: null, userId };
  const agg = await prisma.memberFile.aggregate({ where, _sum: { fileSize: true }, _count: { _all: true } });
  return {
    scope: organizationId ? "organization" : "user",
    organizationId,
    plan,
    usedBytes: agg._sum.fileSize ?? 0,
    fileCount: agg._count._all,
    limitBytes: storageLimitBytes(plan),
  };
}

export class StorageLimitExceededError extends Error {
  constructor(
    public readonly usedBytes: number,
    public readonly incomingBytes: number,
    public readonly limitBytes: number
  ) {
    super(
      `Storage limit reached: ${formatBytes(usedBytes)} of ${formatBytes(limitBytes)} used; ` +
        `this upload needs ${formatBytes(incomingBytes)}. Delete files or ask an administrator.`
    );
    this.name = "StorageLimitExceededError";
  }
}

/**
 * Throws StorageLimitExceededError when the upload would take the user's
 * quota over its limit. Checked before UploadThing accepts the file. Two
 * uploads started at the same moment can each pass and together exceed the
 * limit by at most one upload (16 MB x 10 files).
 */
export async function assertWithinStorageLimit(userId: string, incomingBytes: number): Promise<StorageUsage> {
  const usage = await storageUsageForUser(userId);
  if (usage.limitBytes !== null && usage.usedBytes + incomingBytes > usage.limitBytes) {
    throw new StorageLimitExceededError(usage.usedBytes, incomingBytes, usage.limitBytes);
  }
  return usage;
}

export type OrgStorageRow = {
  organizationId: string | null;
  name: string;
  plan: MembershipPlan;
  usedBytes: number;
  fileCount: number;
  limitBytes: number | null;
  /** usedBytes / limitBytes as a percentage, one decimal; null without a cap. */
  percentUsed: number | null;
};

/** Every organization's usage, largest first, plus one row for users with no organization. */
export async function storageReport(): Promise<OrgStorageRow[]> {
  const [orgs, users, sums] = await Promise.all([
    prisma.organization.findMany({ select: { id: true, name: true, membership: { select: { plan: true } } } }),
    prisma.user.findMany({ select: { id: true, organizationId: true } }),
    prisma.memberFile.groupBy({
      by: ["userId"],
      where: { deletedAt: null },
      _sum: { fileSize: true },
      _count: { _all: true },
    }),
  ]);

  const orgOf = new Map(users.map((u) => [u.id, u.organizationId]));
  const used = new Map<string | null, { bytes: number; files: number }>();
  for (const s of sums) {
    const key = orgOf.get(s.userId) ?? null;
    const cur = used.get(key) ?? { bytes: 0, files: 0 };
    cur.bytes += s._sum.fileSize ?? 0;
    cur.files += s._count._all;
    used.set(key, cur);
  }

  const rows: OrgStorageRow[] = orgs.map((o) => {
    const plan: MembershipPlan = o.membership?.plan ?? "NONE";
    const u = used.get(o.id) ?? { bytes: 0, files: 0 };
    const limitBytes = storageLimitBytes(plan);
    return {
      organizationId: o.id,
      name: o.name,
      plan,
      usedBytes: u.bytes,
      fileCount: u.files,
      limitBytes,
      percentUsed: limitBytes ? Math.round((u.bytes / limitBytes) * 1000) / 10 : null,
    };
  });
  const loose = used.get(null);
  if (loose) {
    rows.push({ organizationId: null, name: "No organization", plan: "NONE", usedBytes: loose.bytes, fileCount: loose.files, limitBytes: null, percentUsed: null });
  }
  return rows.sort((a, b) => b.usedBytes - a.usedBytes || a.name.localeCompare(b.name));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / (1024 * MB)).toFixed(2)} GB`;
}
