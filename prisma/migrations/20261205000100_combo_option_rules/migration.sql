-- Combo: quy tắc cho mọi nhóm tuỳ chọn của món (cố định / không áp dụng / khách tự chọn), thay cho chỉ "size cố định".
ALTER TABLE "combo_components" ADD COLUMN "option_rules" JSONB NOT NULL DEFAULT '[]';

-- Chuyển size cố định cũ thành quy tắc FIXED trên nhóm size thật của món (mã nhóm bắt đầu bằng SIZE và có lựa chọn đó).
UPDATE "combo_components" AS cc
SET "option_rules" = jsonb_build_array(
  jsonb_build_object('groupCode', s."group_code", 'mode', 'FIXED', 'optionCode', cc."fixed_size_code")
)
FROM (
  SELECT DISTINCT ON (c."id") c."id", g."code" AS "group_code"
  FROM "combo_components" c
  JOIN "combo_component_choices" ch ON ch."component_id" = c."id"
  JOIN "menu_item_option_groups" l ON l."menu_item_id" = ch."menu_item_id"
  JOIN "menu_option_groups" g ON g."id" = l."group_id"
  JOIN "menu_options" o ON o."group_id" = g."id" AND o."code" = c."fixed_size_code"
  WHERE c."fixed_size_code" IS NOT NULL AND upper(g."code") LIKE 'SIZE%'
  ORDER BY c."id", g."code"
) AS s
WHERE s."id" = cc."id";
