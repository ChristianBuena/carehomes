-- Additive: one new table, no change to existing data.
-- One row per storage alert sent (80% / 100% of an organization's limit).

-- CreateTable
CREATE TABLE "StorageAlert" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "thresholdPct" INTEGER NOT NULL,
    "limitBytes" BIGINT NOT NULL,
    "usedBytes" BIGINT NOT NULL,
    "recipientCount" INTEGER NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StorageAlert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StorageAlert_organizationId_thresholdPct_limitBytes_key" ON "StorageAlert"("organizationId", "thresholdPct", "limitBytes");

-- AddForeignKey
ALTER TABLE "StorageAlert" ADD CONSTRAINT "StorageAlert_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
