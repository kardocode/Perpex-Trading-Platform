-- AlterTable
ALTER TABLE "Financial_Record" ADD COLUMN "idempotency_key" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Financial_Record_idempotency_key_key" ON "Financial_Record"("idempotency_key");
