-- Per-plan add-on settings (previously hard-coded: 5 accounts per pack, 4 packs, 10 branches in total).
ALTER TABLE "service_plans"
  ADD COLUMN "max_extra_branches" INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN "extra_account_pack_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "account_pack_size" INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN "max_account_packs" INTEGER NOT NULL DEFAULT 4;

-- Keep today's behaviour for existing plans:
-- total branches stayed within 10, and a pack price of 0 meant packs were not sold.
UPDATE "service_plans"
SET "max_extra_branches" = GREATEST(10 - "max_branches", 0),
    "extra_account_pack_enabled" = ("extra_account_pack_price" > 0);

ALTER TABLE "service_plans"
  ADD CONSTRAINT "service_plans_addon_settings_check"
  CHECK ("max_extra_branches" >= 0 AND "account_pack_size" >= 1 AND "max_account_packs" >= 0);
