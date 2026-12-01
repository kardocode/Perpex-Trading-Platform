-- CreateEnum
CREATE TYPE "Financial_Record_Type" AS ENUM ('DEPOSIT', 'WITHDRAWAL', 'REALIZED_PNL', 'TRADING_FEE', 'FUNDING', 'LIQUIDATION');

-- AlterTable
ALTER TABLE "Position" ADD COLUMN     "portfolioId" TEXT,
ADD COLUMN     "realized_pnl" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "Portfolio" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "account_balance" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "available_balance" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "locked_margin" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "maintenance_margin" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "realized_pnl" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "unrealized_pnl" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total_deposited" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total_withdrawn" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total_fees_paid" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total_funding_paid" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Portfolio_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Financial_Record" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "portfolioId" TEXT NOT NULL,
    "assetId" TEXT,
    "orderId" TEXT,
    "tradeId" TEXT,
    "positionId" TEXT,
    "type" "Financial_Record_Type" NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "balance_after" DOUBLE PRECISION NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Financial_Record_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Portfolio_userId_key" ON "Portfolio"("userId");

-- CreateIndex
CREATE INDEX "Financial_Record_userId_createdAt_idx" ON "Financial_Record"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Financial_Record_portfolioId_createdAt_idx" ON "Financial_Record"("portfolioId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Financial_Record_userId_type_createdAt_idx" ON "Financial_Record"("userId", "type", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Financial_Record_assetId_idx" ON "Financial_Record"("assetId");

-- CreateIndex
CREATE INDEX "Financial_Record_orderId_idx" ON "Financial_Record"("orderId");

-- CreateIndex
CREATE INDEX "Financial_Record_tradeId_idx" ON "Financial_Record"("tradeId");

-- CreateIndex
CREATE INDEX "Financial_Record_positionId_idx" ON "Financial_Record"("positionId");

-- CreateIndex
CREATE INDEX "Position_portfolioId_idx" ON "Position"("portfolioId");

-- AddForeignKey
ALTER TABLE "Position" ADD CONSTRAINT "Position_portfolioId_fkey" FOREIGN KEY ("portfolioId") REFERENCES "Portfolio"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Portfolio" ADD CONSTRAINT "Portfolio_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Financial_Record" ADD CONSTRAINT "Financial_Record_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Financial_Record" ADD CONSTRAINT "Financial_Record_portfolioId_fkey" FOREIGN KEY ("portfolioId") REFERENCES "Portfolio"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Financial_Record" ADD CONSTRAINT "Financial_Record_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Financial_Record" ADD CONSTRAINT "Financial_Record_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Financial_Record" ADD CONSTRAINT "Financial_Record_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "Trade"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Financial_Record" ADD CONSTRAINT "Financial_Record_positionId_fkey" FOREIGN KEY ("positionId") REFERENCES "Position"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill Portfolio records for existing users
INSERT INTO "Portfolio" ("id", "userId", "account_balance", "available_balance", "total_deposited", "createdAt", "updatedAt")
SELECT
    gen_random_uuid()::text,
    u."id",
    u."usdc",
    u."usdc",
    u."total_deposit",
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM "User" u
ON CONFLICT ("userId") DO NOTHING;

-- Backfill portfolioId on existing positions
UPDATE "Position" p
SET "portfolioId" = pf."id"
FROM "Portfolio" pf
WHERE p."userId" = pf."userId"
  AND p."portfolioId" IS NULL;
