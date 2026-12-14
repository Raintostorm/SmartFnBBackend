-- Mốc cấp link kích hoạt hiện tại: dùng để lọc QR theo đúng link và chặn nhân viên gửi lại ngay sau một lần cấp.
-- Chỉ thêm cột; hồ sơ cũ: lúc cấp = max(hạn link - 7 ngày, ngày duyệt).
ALTER TABLE "registration_applications" ADD COLUMN "activation_issued_at" TIMESTAMPTZ(6);

UPDATE "registration_applications"
SET "activation_issued_at" = GREATEST("activation_expires_at" - INTERVAL '7 days', "reviewed_at")
WHERE "activation_expires_at" IS NOT NULL;
