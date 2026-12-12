-- Két tiền mặt: mức tiền lẻ tối thiểu; dự kiến trong két dưới mức này thì báo sắp hết tiền lẻ.
-- AlterTable
ALTER TABLE "cash_drawer_policies" ADD COLUMN     "min_change_float" DECIMAL(14,2) NOT NULL DEFAULT 200000;

