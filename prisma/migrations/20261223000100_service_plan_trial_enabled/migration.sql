-- Mỗi gói tự bật hoặc tắt "kèm dùng thử 14 ngày"; lượt dùng thử lấy hạn mức và tính năng của chính gói đó.
-- AlterTable
ALTER TABLE "service_plans" ADD COLUMN "trial_enabled" BOOLEAN NOT NULL DEFAULT false;

-- Đặc tả BR-68: mặc định chỉ gói Cơ bản có dùng thử; Platform Admin bật thêm cho gói khác khi cần.
UPDATE "service_plans" SET "trial_enabled" = true WHERE "code" = 'BASIC';
