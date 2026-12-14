-- Hết hạn duyệt: hồ sơ đã duyệt mà 30 ngày sau vẫn chưa kích hoạt thì hết hạn (APPROVAL_TIMEOUT).
-- Chỉ thêm; không xoá dữ liệu.

CREATE TYPE "RegistrationExpiredReason" AS ENUM ('NEEDS_INFO_TIMEOUT', 'APPROVAL_TIMEOUT');

ALTER TABLE "registration_applications"
  ADD COLUMN "approval_expires_at" TIMESTAMPTZ(6),
  ADD COLUMN "expired_reason" "RegistrationExpiredReason";

CREATE INDEX "registration_applications_status_approval_expires_at_idx" ON "registration_applications"("status", "approval_expires_at");

-- Hồ sơ đang chờ kích hoạt: hạn duyệt = ngày duyệt + 30 ngày, nhưng khách luôn còn ít nhất 7 ngày kể từ khi chạy migration.
UPDATE "registration_applications"
SET "approval_expires_at" = GREATEST(
  COALESCE("reviewed_at", "updated_at") + INTERVAL '30 days',
  CURRENT_TIMESTAMP + INTERVAL '7 days'
)
WHERE "status" = 'APPROVED';

-- Hồ sơ đã hết hạn trước đây chỉ có một nguyên nhân: không bổ sung minh chứng.
UPDATE "registration_applications"
SET "expired_reason" = 'NEEDS_INFO_TIMEOUT'
WHERE "status" = 'EXPIRED';
