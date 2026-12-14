-- CreateEnum
CREATE TYPE "CashDrawerMovementType" AS ENUM ('CASH_IN', 'CASH_OUT');

-- CreateEnum
CREATE TYPE "CashDrawerReason" AS ENUM ('CHANGE_FLOAT', 'OPERATING', 'SAFE_DROP', 'BACKFILL', 'OTHER');

-- CreateEnum
CREATE TYPE "CashDrawerMovementStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "CashDrawerVarianceStatus" AS ENUM ('OK', 'NEEDS_EXPLANATION', 'EXPLAINED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "CashDrawerResolution" AS ENUM ('BACKFILL', 'STAFF_COMPENSATION', 'ACCEPT_LOSS', 'REJECT');

-- AlterTable
ALTER TABLE "cash_ledger_entries" ADD COLUMN     "station_id" UUID;

-- CreateTable
CREATE TABLE "cash_drawers" (
    "id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "station_id" UUID NOT NULL,
    "opening_amount" DECIMAL(14,2) NOT NULL,
    "period_started_at" TIMESTAMPTZ(6) NOT NULL,
    "default_keep" DECIMAL(14,2) NOT NULL,
    "pending_attempt" JSONB,
    "initialized_by_employee_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "cash_drawers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_drawer_movements" (
    "id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "station_id" UUID NOT NULL,
    "type" "CashDrawerMovementType" NOT NULL,
    "reason" "CashDrawerReason" NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "note" VARCHAR(500) NOT NULL,
    "status" "CashDrawerMovementStatus" NOT NULL,
    "requested_by_employee_id" UUID NOT NULL,
    "requested_by_role" VARCHAR(30) NOT NULL,
    "reviewed_by_employee_id" UUID,
    "review_note" VARCHAR(500),
    "reviewed_at" TIMESTAMPTZ(6),
    "effective_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_drawer_movements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_drawer_counts" (
    "id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "station_id" UUID NOT NULL,
    "period_started_at" TIMESTAMPTZ(6) NOT NULL,
    "counted_at" TIMESTAMPTZ(6) NOT NULL,
    "opening_amount" DECIMAL(14,2) NOT NULL,
    "expected_amount" DECIMAL(14,2) NOT NULL,
    "counted_amount" DECIMAL(14,2) NOT NULL,
    "variance" DECIMAL(14,2) NOT NULL,
    "attempts" JSONB NOT NULL,
    "blind_count" BOOLEAN NOT NULL,
    "counted_by_employee_id" UUID NOT NULL,
    "counted_by_role" VARCHAR(30) NOT NULL,
    "kept_amount" DECIMAL(14,2),
    "handover_amount" DECIMAL(14,2),
    "closed_at" TIMESTAMPTZ(6),
    "handover_received_amount" DECIMAL(14,2),
    "handover_received_at" TIMESTAMPTZ(6),
    "handover_received_by_employee_id" UUID,
    "variance_status" "CashDrawerVarianceStatus" NOT NULL,
    "explanation" VARCHAR(500),
    "explained_at" TIMESTAMPTZ(6),
    "resolution" "CashDrawerResolution",
    "resolution_note" VARCHAR(500),
    "resolved_at" TIMESTAMPTZ(6),
    "resolved_by_employee_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_drawer_counts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cash_drawers_station_id_key" ON "cash_drawers"("station_id");

-- CreateIndex
CREATE INDEX "cash_drawers_branch_id_idx" ON "cash_drawers"("branch_id");

-- CreateIndex
CREATE INDEX "cash_drawer_movements_station_id_effective_at_idx" ON "cash_drawer_movements"("station_id", "effective_at");

-- CreateIndex
CREATE INDEX "cash_drawer_movements_branch_id_status_idx" ON "cash_drawer_movements"("branch_id", "status");

-- CreateIndex
CREATE INDEX "cash_drawer_counts_station_id_counted_at_idx" ON "cash_drawer_counts"("station_id", "counted_at");

-- CreateIndex
CREATE INDEX "cash_drawer_counts_branch_id_counted_at_idx" ON "cash_drawer_counts"("branch_id", "counted_at");

-- CreateIndex
CREATE INDEX "cash_ledger_entries_station_id_occurred_at_idx" ON "cash_ledger_entries"("station_id", "occurred_at");

-- AddForeignKey
ALTER TABLE "cash_ledger_entries" ADD CONSTRAINT "cash_ledger_entries_station_id_fkey" FOREIGN KEY ("station_id") REFERENCES "pos_stations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_drawers" ADD CONSTRAINT "cash_drawers_station_id_fkey" FOREIGN KEY ("station_id") REFERENCES "pos_stations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_drawer_movements" ADD CONSTRAINT "cash_drawer_movements_station_id_fkey" FOREIGN KEY ("station_id") REFERENCES "pos_stations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_drawer_counts" ADD CONSTRAINT "cash_drawer_counts_station_id_fkey" FOREIGN KEY ("station_id") REFERENCES "pos_stations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Backfill: sales already know their counter through the payment. Cash refunds keep station_id NULL
-- because the counter that handed the money back was never recorded. Drawer periods start when a
-- Store Manager initializes the drawer, so older rows never enter an expected balance anyway.
ALTER TABLE cash_ledger_entries DISABLE TRIGGER cash_ledger_entries_no_update_delete;
UPDATE cash_ledger_entries e
SET station_id = p.station_id
FROM payments p
WHERE e.payment_id = p.id
  AND e.direction = 'INFLOW'
  AND p.station_id IS NOT NULL;
ALTER TABLE cash_ledger_entries ENABLE TRIGGER cash_ledger_entries_no_update_delete;
