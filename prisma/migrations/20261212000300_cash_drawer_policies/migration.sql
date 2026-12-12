-- Két tiền mặt: chính sách theo chuỗi do Brand Manager đặt, và người xử lý chênh lệch là Brand Manager.
-- AlterTable
ALTER TABLE "cash_drawer_counts" ADD COLUMN     "resolved_by_owner_id" UUID;

-- CreateTable
CREATE TABLE "cash_drawer_policies" (
    "chain_id" UUID NOT NULL,
    "blind_count" BOOLEAN NOT NULL,
    "default_keep" DECIMAL(14,2) NOT NULL,
    "cashier_spend_limit" DECIMAL(14,2) NOT NULL,
    "auto_accept_variance" DECIMAL(14,2) NOT NULL,
    "recount_threshold" DECIMAL(14,2) NOT NULL,
    "updated_by_owner_id" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "cash_drawer_policies_pkey" PRIMARY KEY ("chain_id")
);

-- AddForeignKey
ALTER TABLE "cash_drawer_policies" ADD CONSTRAINT "cash_drawer_policies_chain_id_fkey" FOREIGN KEY ("chain_id") REFERENCES "restaurant_chains"("id") ON DELETE CASCADE ON UPDATE CASCADE;

