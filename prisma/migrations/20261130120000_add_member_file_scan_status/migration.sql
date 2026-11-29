-- Malware scan state for member files (ClamAV, optional). Additive only:
-- one new enum, three new columns; existing rows become NOT_SCANNED. No row
-- is changed or removed.

-- CreateEnum
CREATE TYPE "FileScanStatus" AS ENUM ('NOT_SCANNED', 'PENDING', 'CLEAN', 'INFECTED', 'ERROR');

-- AlterTable
ALTER TABLE "MemberFile" ADD COLUMN "scanStatus" "FileScanStatus" NOT NULL DEFAULT 'NOT_SCANNED',
ADD COLUMN "scannedAt" TIMESTAMP(3),
ADD COLUMN "scanSignature" TEXT;
