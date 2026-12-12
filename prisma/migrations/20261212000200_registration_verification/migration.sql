-- v17.4: xác minh hồ sơ đăng ký (loại hình, chi nhánh dự kiến, minh chứng, OTP email, link theo dõi, sổ dùng thử theo MST).
-- Chỉ thêm; không xoá dữ liệu. Hồ sơ cũ có trialRequested được chuyển sang gói Cơ bản (BASIC).

CREATE TYPE "RegistrationBusinessType" AS ENUM ('ENTERPRISE', 'HOUSEHOLD');
CREATE TYPE "RegistrationDocumentType" AS ENUM ('BUSINESS_CERT', 'ID_FRONT', 'ID_BACK');
CREATE TYPE "SupportActorType" AS ENUM ('USER', 'APPLICANT', 'SYSTEM');

ALTER TABLE "registration_applications"
  ADD COLUMN "business_type" "RegistrationBusinessType" NOT NULL DEFAULT 'ENTERPRISE',
  ADD COLUMN "expected_branch_count" INTEGER,
  ADD COLUMN "tax_code_key" VARCHAR(20),
  ADD COLUMN "consent_version" VARCHAR(40),
  ADD COLUMN "consent_at" TIMESTAMPTZ(6),
  ADD COLUMN "consent_ip" VARCHAR(64),
  ADD COLUMN "tracking_token_hash" VARCHAR(64),
  ADD COLUMN "needs_info_types" JSONB,
  ADD COLUMN "needs_info_note" VARCHAR(1000),
  ADD COLUMN "needs_info_at" TIMESTAMPTZ(6),
  ADD COLUMN "needs_info_expires_at" TIMESTAMPTZ(6),
  ADD COLUMN "closed_at" TIMESTAMPTZ(6);

CREATE UNIQUE INDEX "registration_applications_tracking_token_hash_key" ON "registration_applications"("tracking_token_hash");
CREATE INDEX "registration_applications_status_needs_info_expires_at_idx" ON "registration_applications"("status", "needs_info_expires_at");
CREATE INDEX "registration_applications_status_closed_at_idx" ON "registration_applications"("status", "closed_at");

-- Khoá so khớp MST: bỏ ký tự không phải số; 13 số (có hậu tố chi nhánh 3 số) lấy 10 số đầu.
UPDATE "registration_applications"
SET "tax_code_key" = CASE
  WHEN length(regexp_replace(COALESCE("tax_code", ''), '[^0-9]', '', 'g')) = 13 THEN left(regexp_replace("tax_code", '[^0-9]', '', 'g'), 10)
  WHEN length(regexp_replace(COALESCE("tax_code", ''), '[^0-9]', '', 'g')) IN (10, 12) THEN regexp_replace("tax_code", '[^0-9]', '', 'g')
  ELSE NULL
END
WHERE "tax_code" IS NOT NULL;

-- Hồ sơ cũ chọn dùng thử lúc nộp: chuyển về gói Cơ bản (dùng thử nay chỉ chọn ở trang kích hoạt).
UPDATE "registration_applications" SET "requested_plan_id" = (SELECT "id" FROM "service_plans" WHERE "code" = 'BASIC')
WHERE "requested_plan_id" = (SELECT "id" FROM "service_plans" WHERE "code" = 'TRIAL')
  AND EXISTS (SELECT 1 FROM "service_plans" WHERE "code" = 'BASIC');
UPDATE "registration_applications" SET "approved_plan_id" = (SELECT "id" FROM "service_plans" WHERE "code" = 'BASIC')
WHERE "approved_plan_id" = (SELECT "id" FROM "service_plans" WHERE "code" = 'TRIAL')
  AND "status" = 'APPROVED'
  AND EXISTS (SELECT 1 FROM "service_plans" WHERE "code" = 'BASIC');

-- Hồ sơ đã ở trạng thái cuối trước v17.4: mốc đóng hồ sơ.
UPDATE "registration_applications"
SET "closed_at" = COALESCE("activated_at", "reviewed_at", "updated_at")
WHERE "status" IN ('ACTIVATED', 'REJECTED') AND "closed_at" IS NULL;

CREATE TABLE "registration_documents" (
  "id" UUID NOT NULL,
  "application_id" UUID NOT NULL,
  "type" "RegistrationDocumentType" NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "storage_key" VARCHAR(200) NOT NULL,
  "mime_type" VARCHAR(50) NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "checksum" VARCHAR(64) NOT NULL,
  "uploaded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "superseded_at" TIMESTAMPTZ(6),
  "deleted_at" TIMESTAMPTZ(6),
  CONSTRAINT "registration_documents_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "registration_documents_storage_key_key" ON "registration_documents"("storage_key");
CREATE UNIQUE INDEX "registration_documents_application_id_type_version_key" ON "registration_documents"("application_id", "type", "version");
CREATE INDEX "registration_documents_application_id_superseded_at_idx" ON "registration_documents"("application_id", "superseded_at");
ALTER TABLE "registration_documents" ADD CONSTRAINT "registration_documents_application_id_fkey"
  FOREIGN KEY ("application_id") REFERENCES "registration_applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "registration_email_otps" (
  "id" UUID NOT NULL,
  "email" VARCHAR(255) NOT NULL,
  "code_hash" VARCHAR(64) NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "consumed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "registration_email_otps_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "registration_email_otps_email_created_at_idx" ON "registration_email_otps"("email", "created_at");

CREATE TABLE "registration_email_tickets" (
  "id" UUID NOT NULL,
  "email" VARCHAR(255) NOT NULL,
  "token_hash" VARCHAR(64) NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "used_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "registration_email_tickets_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "registration_email_tickets_token_hash_key" ON "registration_email_tickets"("token_hash");
CREATE INDEX "registration_email_tickets_email_created_at_idx" ON "registration_email_tickets"("email", "created_at");

CREATE TABLE "registration_ip_attempts" (
  "id" UUID NOT NULL,
  "ip_address" VARCHAR(64) NOT NULL,
  "kind" VARCHAR(20) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "registration_ip_attempts_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "registration_ip_attempts_ip_address_kind_created_at_idx" ON "registration_ip_attempts"("ip_address", "kind", "created_at");

-- BR-68: sổ dùng thử theo MST (bền, không phụ thuộc doanh nghiệp còn tồn tại hay không).
CREATE TABLE "trial_tax_code_usages" (
  "id" UUID NOT NULL,
  "tax_code_key" VARCHAR(20) NOT NULL,
  "chain_id" UUID,
  "application_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "trial_tax_code_usages_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "trial_tax_code_usages_tax_code_key_key" ON "trial_tax_code_usages"("tax_code_key");

-- Nạp sổ từ mọi doanh nghiệp đã từng dùng thử (kể cả đã xoá mềm).
INSERT INTO "trial_tax_code_usages" ("id", "tax_code_key", "chain_id", "created_at")
SELECT DISTINCT ON (key) gen_random_uuid(), key, chain_id, started_at FROM (
  SELECT rc."id" AS chain_id, bs."trial_started_at" AS started_at,
    CASE
      WHEN length(regexp_replace(COALESCE(rc."tax_code", ''), '[^0-9]', '', 'g')) = 13 THEN left(regexp_replace(rc."tax_code", '[^0-9]', '', 'g'), 10)
      WHEN length(regexp_replace(COALESCE(rc."tax_code", ''), '[^0-9]', '', 'g')) IN (10, 12) THEN regexp_replace(rc."tax_code", '[^0-9]', '', 'g')
      ELSE NULL
    END AS key
  FROM "business_subscriptions" bs
  JOIN "restaurant_chains" rc ON rc."id" = bs."chain_id"
  WHERE bs."trial_started_at" IS NOT NULL
) t WHERE key IS NOT NULL ORDER BY key, started_at;

-- Audit: người thực hiện có thể là người nộp hồ sơ hoặc hệ thống (kích hoạt, webhook, job).
ALTER TABLE "platform_support_actions" ALTER COLUMN "actor_user_id" DROP NOT NULL;
ALTER TABLE "platform_support_actions" ADD COLUMN "actor_type" "SupportActorType" NOT NULL DEFAULT 'USER';
