/**
 * Run via `tsx` as a subprocess (see fixtures.ts). Playwright's own test
 * transform can't load the generated Prisma client (it uses import.meta,
 * which needs real ESM — Vitest/Vite handles this fine, Playwright's
 * lighter transform does not). Isolating all Prisma access in a tsx
 * subprocess sidesteps that entirely.
 */
import {
  testDb,
  resetDb,
  createOrg,
  createMembership,
  createUser,
  createFacility,
  createRebuttal,
  createMemberFile,
  createShareLink,
} from "../helpers/db";
import { hashPassword } from "@/lib/auth-utils";

async function main() {
  const { op, args } = JSON.parse(process.argv[2]) as { op: string; args?: Record<string, unknown> };
  let result: unknown = null;

  switch (op) {
    case "reset":
      await resetDb();
      break;
    case "createOrg":
      result = await createOrg(args as Parameters<typeof createOrg>[0]);
      break;
    case "createMembership":
      result = await createMembership(args as Parameters<typeof createMembership>[0]);
      break;
    case "createUser":
      result = await createUser(args as Parameters<typeof createUser>[0]);
      break;
    case "createFacility":
      result = await createFacility(args as Parameters<typeof createFacility>[0]);
      break;
    case "createRebuttal":
      result = await createRebuttal(args as Parameters<typeof createRebuttal>[0]);
      break;
    case "createMemberFile":
      result = await createMemberFile(args as Parameters<typeof createMemberFile>[0]);
      break;
    case "createShareLink": {
      const a = args as { userId: string; shareAll?: boolean; fileIds?: string[]; expiresAt?: string | null; revokedAt?: string | null };
      result = await createShareLink({
        ...a,
        expiresAt: a.expiresAt ? new Date(a.expiresAt) : null,
        revokedAt: a.revokedAt ? new Date(a.revokedAt) : null,
      });
      break;
    }
    case "softDeleteFacility":
      result = await testDb.facility.update({
        where: { id: (args as { id: string }).id },
        data: { deletedAt: new Date() },
      });
      break;
    case "setRebuttalStatus": {
      const { id, status } = args as { id: string; status: "PENDING" | "APPROVED" | "REJECTED" | "REQUEST_FIX" };
      result = await testDb.rebuttal.update({ where: { id }, data: { status } });
      break;
    }
    case "setRebuttalDocs": {
      const { id, documentUrl, watermarkedUrl } = args as { id: string; documentUrl: string | null; watermarkedUrl: string | null };
      result = await testDb.rebuttal.update({ where: { id }, data: { documentUrl, watermarkedUrl } });
      break;
    }
    case "listAccessReviews":
      result = await testDb.accessReview.findMany({
        where: { userId: (args as { userId: string }).userId },
        select: { reviewerId: true, decision: true, notes: true },
      });
      break;
    case "listShareLinks":
      result = await testDb.fileShareLink.findMany({
        where: { userId: (args as { userId: string }).userId },
        select: { expiry: true, expiresAt: true },
      });
      break;
    case "revokeShareLink":
      result = await testDb.fileShareLink.update({
        where: { id: (args as { id: string }).id },
        data: { revokedAt: new Date() },
      });
      break;
    case "setRebuttalWatermark": {
      const { id, watermarkStatus, watermarkError } = args as { id: string; watermarkStatus: "APPLIED" | "FAILED" | null; watermarkError: string | null };
      result = await testDb.rebuttal.update({ where: { id }, data: { watermarkStatus, watermarkError } });
      break;
    }
    case "getRebuttalWatermark":
      result = await testDb.rebuttal.findUnique({
        where: { id: (args as { id: string }).id },
        select: { watermarkStatus: true, watermarkError: true },
      });
      break;
    case "countRebuttals":
      result = await testDb.rebuttal.count();
      break;
    case "createUserWithPassword": {
      const a = args as Parameters<typeof createUser>[0] & { password: string };
      result = await createUser({ ...a, password: await hashPassword(a.password) });
      break;
    }
    case "expireOtps":
      result = await testDb.mfaOtp.updateMany({
        where: { email: (args as { email: string }).email },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      break;
    case "getMembership":
      result = await testDb.membership.findUnique({
        where: { organizationId: (args as { organizationId: string }).organizationId },
        select: { plan: true, status: true, maxFacilities: true, stripeCustomerId: true, stripeSubscriptionId: true },
      });
      break;
    case "getRebuttalStatus":
      result = await testDb.rebuttal.findUnique({
        where: { id: (args as { id: string }).id },
        select: { status: true },
      });
      break;
    case "findRebuttalByTitle":
      result = await testDb.rebuttal.findFirst({
        where: { title: (args as { title: string }).title },
        select: { id: true, status: true, facilityId: true },
      });
      break;
    default:
      throw new Error(`unknown op: ${op}`);
  }

  process.stdout.write(JSON.stringify(result ?? null));
  await testDb.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
