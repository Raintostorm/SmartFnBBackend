-- Bill / phiếu hoàn in theo ngôn ngữ app thu ngân: mỗi ngôn ngữ ("vi" | "en") một PDF bất biến riêng.
-- PDF đã có trước đây là tiếng Việt.
ALTER TABLE "receipt_documents" ADD COLUMN "locale" VARCHAR(5) NOT NULL DEFAULT 'vi';
DROP INDEX "receipt_documents_order_id_version_key";
CREATE UNIQUE INDEX "receipt_documents_order_id_version_locale_key" ON "receipt_documents"("order_id", "version", "locale");

ALTER TABLE "refund_documents" ADD COLUMN "locale" VARCHAR(5) NOT NULL DEFAULT 'vi';
DROP INDEX "refund_documents_refund_id_key";
CREATE UNIQUE INDEX "refund_documents_refund_id_locale_key" ON "refund_documents"("refund_id", "locale");
