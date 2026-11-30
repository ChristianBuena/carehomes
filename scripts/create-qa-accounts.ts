/**
 * Creates QA test accounts for every role (docs/TESTING.md, "QA accounts").
 *
 *   QA_EMAIL_BASE=tester@example.org npx tsx scripts/create-qa-accounts.ts
 *   QA_EMAIL_BASE=tester@example.org npx tsx scripts/create-qa-accounts.ts --reset
 *
 * Idempotent: a second run creates nothing new. It puts every QA organization,
 * membership, account, facility and sample rebuttal back to the state defined
 * in scripts/qa-accounts-config.ts. A password is kept while the one in
 * qa-accounts.local still matches; otherwise a new one is generated.
 *
 * --reset deletes every QA account, QA organization, QA facility and anything
 * those accounts created, then builds everything again with new passwords.
 *
 * Refuses to run (exit 1, before connecting) when NODE_ENV is production or
 * DATABASE_URL is not localhost, a *_test database, or a host listed in
 * QA_ALLOWED_DB_HOSTS. Passwords are written only to qa-accounts.local
 * (gitignored, mode 600) and are never printed.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { readFile, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import bcrypt from "bcryptjs";
import {
  assertSafeQaTarget,
  qaEmail,
  QaConfigError,
  QA_ACCOUNTS,
  QA_FACILITY_SLUG_PREFIX,
  QA_ORGS,
  QA_PASSWORD_FILE,
  QA_REBUTTAL_TITLE_PREFIX,
  QA_UNCLAIMED_FACILITIES,
  readEmailBase,
  type QaOrgKey,
} from "./qa-accounts-config";
import type { PrismaClient } from "../src/generated/prisma/client";
import type { RebuttalStatus } from "../src/generated/prisma/enums";

const ROOT = path.resolve(__dirname, "..");
const PASSWORD_FILE = path.join(ROOT, QA_PASSWORD_FILE);

// ─── Guard: runs before any database client is loaded ─────────────────────

let emailBase: { local: string; domain: string };
try {
  const target = assertSafeQaTarget(process.env);
  emailBase = readEmailBase(process.env);
  console.log(`QA accounts: target database "${target.database}" on ${target.host} (${target.reason}).`);
} catch (e) {
  if (e instanceof QaConfigError) {
    console.error(`QA accounts aborted: ${e.message}`);
    process.exit(1);
  }
  throw e;
}

const reset = process.argv.includes("--reset");
const unknownArgs = process.argv.slice(2).filter((a) => a !== "--reset");
if (unknownArgs.length > 0) {
  console.error(`QA accounts aborted: unknown argument(s): ${unknownArgs.join(" ")}. Only --reset is accepted.`);
  process.exit(1);
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const BCRYPT_ROUNDS = 10; // same as src/lib/auth-utils.ts

function newPassword(): string {
  return randomBytes(18).toString("base64url");
}

function daysFromNow(days: number): Date {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

/** Reads qa-accounts.local into email -> password. Missing file = empty. */
async function readPasswordFile(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let text: string;
  try {
    text = await readFile(PASSWORD_FILE, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [email, password] = line.split("\t");
    if (email && password) out.set(email.trim(), password.trim());
  }
  return out;
}

async function writePasswordFile(entries: Map<string, string>): Promise<void> {
  const lines = [
    "# QA account passwords — LOCAL ONLY, gitignored. Never commit, paste or share.",
    "# Written by scripts/create-qa-accounts.ts. Format: email<TAB>password",
    ...[...entries].map(([email, password]) => `${email}\t${password}`),
    "",
  ];
  await writeFile(PASSWORD_FILE, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
  await chmod(PASSWORD_FILE, 0o600).catch(() => undefined); // not supported on every file system
}

// ─── Reset ──────────────────────────────────────────────────────────────────

async function resetQaData(prisma: PrismaClient, emails: string[]): Promise<void> {
  const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true } });
  const userIds = users.map((u) => u.id);
  const orgs = await prisma.organization.findMany({
    where: { name: { in: QA_ORGS.map((o) => o.name) } },
    select: { id: true },
  });
  const orgIds = orgs.map((o) => o.id);

  await prisma.$transaction([
    // References to QA users that would block deleting them.
    prisma.moderationLog.deleteMany({
      where: { OR: [{ moderatorId: { in: userIds } }, { rebuttal: { userId: { in: userIds } } }] },
    }),
    prisma.rebuttal.updateMany({ where: { moderatedById: { in: userIds } }, data: { moderatedById: null } }),
    prisma.takedownRequest.updateMany({ where: { assignedToId: { in: userIds } }, data: { assignedToId: null } }),
    prisma.takedownRequest.updateMany({ where: { resolvedById: { in: userIds } }, data: { resolvedById: null } }),
    prisma.rebuttal.deleteMany({ where: { userId: { in: userIds } } }),
    prisma.facility.deleteMany({
      where: {
        OR: [{ slug: { startsWith: QA_FACILITY_SLUG_PREFIX } }, { organizationId: { in: orgIds } }],
      },
    }),
    // Cascades: consent logs, member files, share links, downloads, deadlines, access reviews.
    prisma.user.deleteMany({ where: { id: { in: userIds } } }),
    // Cascades: membership.
    prisma.organization.deleteMany({ where: { id: { in: orgIds } } }),
    prisma.mfaOtp.deleteMany({ where: { email: { in: emails } } }),
    prisma.loginAttempt.deleteMany({ where: { email: { in: emails } } }),
  ]);
  console.log(`Reset: removed ${userIds.length} QA account(s) and ${orgIds.length} QA organization(s).`);
}

// ─── Main ────────────────────────────────────────────────────────────────────

type Row = { email: string; role: string; plan: string; status: string; organization: string };

async function main(prisma: PrismaClient): Promise<Row[]> {
  const { TIER_FACILITY_LIMITS } = await import("../src/lib/permissions");
  const emails = QA_ACCOUNTS.map((a) => qaEmail(emailBase, a.key));

  if (reset) await resetQaData(prisma, emails);

  // 1. Organizations + memberships
  const orgIdByKey = new Map<QaOrgKey, string>();
  for (const org of QA_ORGS) {
    const existing = await prisma.organization.findFirst({ where: { name: org.name }, select: { id: true } });
    const id = existing?.id ?? (await prisma.organization.create({ data: { name: org.name } })).id;
    orgIdByKey.set(org.key, id);

    const active = org.status === "ACTIVE" || org.status === "PAST_DUE";
    const data = {
      plan: org.plan,
      status: org.status,
      maxFacilities: TIER_FACILITY_LIMITS[org.plan],
      startDate: active ? daysFromNow(-60) : null,
      endDate: active ? daysFromNow(305) : null,
      nextBillingDate: org.status === "ACTIVE" ? daysFromNow(30) : org.status === "PAST_DUE" ? daysFromNow(-3) : null,
      canceledAt: null,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
    };
    await prisma.membership.upsert({
      where: { organizationId: id },
      update: data,
      create: { organizationId: id, ...data },
    });
  }

  // 2. Users (password kept only while qa-accounts.local still matches it)
  const passwords = await readPasswordFile();
  const nextPasswords = new Map<string, string>();
  const userIdByKey = new Map<string, string>();
  let rotated = 0;

  for (const account of QA_ACCOUNTS) {
    const email = qaEmail(emailBase, account.key);
    const organizationId = account.org ? orgIdByKey.get(account.org)! : null;
    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true, password: true } });
    const known = passwords.get(email);
    const keep = existing && known ? await bcrypt.compare(known, existing.password) : false;
    const password = keep && known ? known : newPassword();
    nextPasswords.set(email, password);

    const base = { name: account.name, role: account.role, organizationId };
    if (existing) {
      const user = await prisma.user.update({
        where: { id: existing.id },
        data: keep
          ? base
          : { ...base, password: await bcrypt.hash(password, BCRYPT_ROUNDS), tokenVersion: { increment: 1 } },
        select: { id: true },
      });
      if (!keep) rotated++;
      userIdByKey.set(account.key, user.id);
    } else {
      const user = await prisma.user.create({
        data: { ...base, email, password: await bcrypt.hash(password, BCRYPT_ROUNDS) },
        select: { id: true },
      });
      userIdByKey.set(account.key, user.id);
    }
  }
  // Write passwords as soon as the users exist, so a later failure cannot strand them.
  await writePasswordFile(nextPasswords);
  if (rotated > 0) console.log(`${rotated} existing QA account(s) got a new password (qa-accounts.local did not match).`);

  // 3. Facilities: claimed ones per account, plus a few unclaimed samples
  const cities = ["Sacramento", "San Diego", "Fresno", "Oakland", "Long Beach"];
  const counties = ["Sacramento", "San Diego", "Fresno", "Alameda", "Los Angeles"];
  const facilityIdsByKey = new Map<string, string[]>();
  let n = 0;
  async function upsertFacility(slug: string, name: string, createdById: string | null, organizationId: string | null) {
    const i = n++;
    const data = {
      name,
      address: `${100 + i} QA Test Lane, ${cities[i % cities.length]}, CA`,
      description: "Sample facility created for QA testing. Not a real facility.",
      facilityNumber: `QA${String(900000 + i)}`,
      city: cities[i % cities.length],
      county: counties[i % counties.length],
      capacity: 6 + (i % 5) * 6,
      ccldLink: null,
      deletedAt: null,
      createdById,
      organizationId,
    };
    const f = await prisma.facility.upsert({ where: { slug }, update: data, create: { slug, ...data }, select: { id: true } });
    return f.id;
  }

  for (const account of QA_ACCOUNTS) {
    const ids: string[] = [];
    for (let i = 1; i <= account.facilities; i++) {
      ids.push(
        await upsertFacility(
          `${QA_FACILITY_SLUG_PREFIX}${account.key}-${i}`,
          `QA ${account.name.replace(/^QA /, "")} Care Home ${i}`,
          userIdByKey.get(account.key)!,
          account.org ? orgIdByKey.get(account.org)! : null
        )
      );
    }
    facilityIdsByKey.set(account.key, ids);
  }
  for (let i = 1; i <= QA_UNCLAIMED_FACILITIES; i++) {
    await upsertFacility(`${QA_FACILITY_SLUG_PREFIX}open-${i}`, `QA Unclaimed Care Home ${i}`, null, null);
  }

  // 4. Sample rebuttals by qa-member-b1, one per moderation outcome
  const ownerId = userIdByKey.get("qa-member-b1")!;
  const moderatorId = userIdByKey.get("qa-moderator")!;
  const [f1, f2] = facilityIdsByKey.get("qa-member-b1")!;
  const samples: { title: string; status: RebuttalStatus; facilityId: string; notes: string | null }[] = [
    { title: "Pending rebuttal for moderation", status: "PENDING", facilityId: f1, notes: null },
    { title: "Approved rebuttal", status: "APPROVED", facilityId: f1, notes: "QA sample: approved." },
    { title: "Rejected rebuttal", status: "REJECTED", facilityId: f2, notes: "QA sample: rejected." },
  ];
  for (const s of samples) {
    const title = `${QA_REBUTTAL_TITLE_PREFIX}${s.title}`;
    const moderated = s.status !== "PENDING";
    const data = {
      status: s.status,
      facilityId: s.facilityId,
      deletedAt: null,
      moderatedById: moderated ? moderatorId : null,
      content:
        "QA sample rebuttal. The facility disputes the cited finding and attaches its staff training records " +
        "and the corrected policy. Contains no resident-identifying information.",
    };
    const existing = await prisma.rebuttal.findFirst({ where: { userId: ownerId, title }, select: { id: true } });
    if (existing) {
      await prisma.rebuttal.update({ where: { id: existing.id }, data });
    } else {
      const r = await prisma.rebuttal.create({ data: { ...data, title, userId: ownerId }, select: { id: true } });
      if (moderated) {
        await prisma.moderationLog.create({
          data: { rebuttalId: r.id, moderatorId, fromStatus: "PENDING", toStatus: s.status, notes: s.notes },
        });
      }
    }
  }

  const orgByKey = new Map(QA_ORGS.map((o) => [o.key, o]));
  return QA_ACCOUNTS.map((a) => {
    const org = a.org ? orgByKey.get(a.org)! : null;
    return {
      email: qaEmail(emailBase, a.key),
      role: a.role,
      plan: org?.plan ?? "—",
      status: org?.status ?? "—",
      organization: org?.name ?? "(none)",
    };
  });
}

function printTable(rows: Row[]): void {
  const headers: (keyof Row)[] = ["email", "role", "plan", "status", "organization"];
  const widths = headers.map((h) => Math.max(h.length, ...rows.map((r) => r[h].length)));
  const line = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(" | ")} |`;
  console.log(line(headers));
  console.log(`|${widths.map((w) => "-".repeat(w + 2)).join("|")}|`);
  for (const r of rows) console.log(line(headers.map((h) => r[h])));
}

async function run(): Promise<void> {
  const { PrismaClient } = await import("../src/generated/prisma/client");
  const { PrismaPg } = await import("@prisma/adapter-pg");
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });
  try {
    const rows = await main(prisma);
    console.log("");
    printTable(rows);
    console.log(`\nPasswords: ${QA_PASSWORD_FILE} (gitignored). Sign-in steps: docs/TESTING.md, "QA accounts".`);
  } finally {
    await prisma.$disconnect();
  }
}

run().catch((e: unknown) => {
  // Error message only: never the arguments of a failed query (they can hold a password hash).
  console.error("QA accounts failed:", e instanceof Error ? e.message.split("\n")[0] : String(e));
  process.exit(1);
});
