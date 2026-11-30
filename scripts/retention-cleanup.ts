/**
 * Retention cleanup. DRY RUN unless told otherwise (docs/DEPLOY.md section 9).
 *
 *   npm run retention:cleanup                       # dry run: lists what is due
 *   RETENTION_CLEANUP_CONFIRM=DELETE npm run retention:cleanup -- --apply
 *
 * Periods come from RETENTION_DELETED_USER_FILES_DAYS,
 * RETENTION_REVOKED_SHARE_LINK_DAYS and RETENTION_REJECTED_REBUTTAL_DAYS
 * (empty = keep forever, category skipped). --apply without the exact
 * confirmation value exits with code 2 before touching anything. Every
 * deletion writes one AuditLog row. Output carries ids and keys only.
 *
 * Exit codes: 0 done, 1 a deletion failed, 2 refused (bad arguments,
 * missing confirmation, malformed period).
 */
import { prisma } from "@/lib/prisma";
import {
  applyRetention,
  describeCandidate,
  planRetention,
  retentionConfigFromEnv,
  type RetentionStorage,
} from "@/services/retention.service";
import {
  deleteRebuttalDocumentFromStorage,
  deleteStoredMemberFiles,
  listStoredMemberFiles,
} from "@/services/file-storage.service";

export const CONFIRM_VALUE = "DELETE";

const storage: RetentionStorage = {
  listStoredMemberFiles,
  deleteStoredMemberFiles,
  deleteRebuttalDocument: deleteRebuttalDocumentFromStorage,
};

async function main(argv: string[]): Promise<number> {
  const unknown = argv.filter((a) => a !== "--apply");
  if (unknown.length) {
    console.error(`retention-cleanup: unknown argument(s): ${unknown.join(" ")}`);
    return 2;
  }
  const apply = argv.includes("--apply");
  if (apply && process.env.RETENTION_CLEANUP_CONFIRM !== CONFIRM_VALUE) {
    console.error(
      `retention-cleanup: refusing --apply: set RETENTION_CLEANUP_CONFIRM=${CONFIRM_VALUE} to confirm deletion. Nothing was changed.`
    );
    return 2;
  }

  let config;
  try {
    config = retentionConfigFromEnv();
  } catch (err) {
    console.error(`retention-cleanup: ${err instanceof Error ? err.message : err}`);
    return 2;
  }

  const plan = await planRetention(config, storage);
  console.log(`retention-cleanup: ${apply ? "APPLY" : "DRY RUN (nothing will be deleted)"}`);
  for (const s of plan.skipped) console.log(`  skipped ${s.category}: ${s.reason}`);
  console.log(`  ${plan.candidates.length} item(s) due`);
  for (const c of plan.candidates) console.log(`    ${describeCandidate(c)}`);

  if (!apply) {
    if (plan.candidates.length) console.log(`  To delete them: RETENTION_CLEANUP_CONFIRM=${CONFIRM_VALUE} npm run retention:cleanup -- --apply`);
    return 0;
  }

  const outcomes = await applyRetention(plan, storage);
  const failed = outcomes.filter((o) => !o.ok);
  console.log(`  deleted ${outcomes.length - failed.length}, failed or skipped ${failed.length}`);
  for (const f of failed) console.log(`    NOT deleted: ${describeCandidate(f.candidate)}: ${f.error}`);
  return failed.length ? 1 : 0;
}

main(process.argv.slice(2))
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error("retention-cleanup: failed:", err instanceof Error ? err.message : err);
    await prisma.$disconnect();
    process.exit(1);
  });
