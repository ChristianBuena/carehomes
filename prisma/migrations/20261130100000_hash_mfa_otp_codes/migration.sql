-- Login one-time codes are stored hashed (HMAC-SHA256), never in plain text.
--
-- DESTRUCTIVE (by design): every existing MfaOtp row is deleted, because a
-- plain-text code cannot be turned into a keyed hash here. Codes expire after
-- 5 minutes, so the only effect is that anyone in the middle of signing in when
-- this is applied must request a new code. No other table is touched.
-- See docs/MIGRATION_RUNBOOK.md, Part 3.

DELETE FROM "MfaOtp";

ALTER TABLE "MfaOtp" DROP COLUMN "code";
ALTER TABLE "MfaOtp" ADD COLUMN "codeHash" TEXT NOT NULL;
