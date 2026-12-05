import { BadRequestException, ConflictException } from '@nestjs/common';

/**
 * Quy tắc tuỳ chọn trong combo, cho từng nhóm tuỳ chọn của món (khớp theo mã nhóm):
 * - FIXED: combo luôn dùng `optionCode`, đã gồm trong giá combo (không thu phụ thu của lựa chọn đó).
 * - BLOCKED: không cho chọn nhóm này trong combo (chỉ với nhóm không bắt buộc).
 * - Nhóm không có quy tắc: khách tự chọn, tính phụ thu như món lẻ.
 */
export type ComboOptionRule = { groupCode: string; mode: 'FIXED' | 'BLOCKED'; optionCode?: string | null };

type RuleOption = { id?: string; code: string; isActive: boolean };
type RuleGroup = { id?: string; code: string; isActive: boolean; minSelections: number; options: RuleOption[] };

export const sameCode = (a: string, b: string) => a.trim().toUpperCase() === b.trim().toUpperCase();
const isSizeCode = (code: string) => code.trim().toUpperCase().startsWith('SIZE');

/** Đọc quy tắc đã lưu (cột JSON); dữ liệu hỏng bị bỏ qua. */
export function parseOptionRules(value: unknown): ComboOptionRule[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return [];
    const r = raw as Record<string, unknown>;
    if (typeof r.groupCode !== 'string' || (r.mode !== 'FIXED' && r.mode !== 'BLOCKED')) return [];
    if (r.mode === 'FIXED' && typeof r.optionCode !== 'string') return [];
    return [{ groupCode: r.groupCode, mode: r.mode, ...(r.mode === 'FIXED' ? { optionCode: r.optionCode as string } : {}) }];
  });
}

/** Ứng dụng cũ chỉ đọc `fixedSizeCode`: lấy từ quy tắc FIXED của nhóm size. */
export function legacyFixedSizeCode(rules: ComboOptionRule[]): string | null {
  return rules.find((r) => r.mode === 'FIXED' && isSizeCode(r.groupCode))?.optionCode ?? null;
}

const activeGroup = (groups: RuleGroup[], code: string) => groups.find((g) => g.isActive && sameCode(g.code, code));

/**
 * Chuẩn hoá và kiểm quy tắc của một thành phần khi lưu combo. `itemGroups` = nhóm tuỳ chọn của từng món trong thành phần.
 * Không gửi `optionRules` mà có `fixedSizeCode` (ứng dụng cũ) thì đổi thành quy tắc FIXED trên nhóm size.
 */
export function normalizeOptionRules(
  component: { optionRules?: ComboOptionRule[] | null; fixedSizeCode?: string | null },
  itemGroups: RuleGroup[][],
): ComboOptionRule[] {
  let rules = component.optionRules ?? null;
  if (!rules) {
    if (!component.fixedSizeCode) return [];
    const size = itemGroups[0]?.find(
      (g) => g.isActive && isSizeCode(g.code) && g.options.some((o) => o.isActive && o.code === component.fixedSizeCode),
    );
    if (!size) throw new BadRequestException('Fixed size must exist on every choice');
    rules = [{ groupCode: size.code, mode: 'FIXED', optionCode: component.fixedSizeCode }];
  }
  const seen = new Set<string>();
  return rules.map((rule) => {
    const key = rule.groupCode.trim().toUpperCase();
    if (seen.has(key)) throw new BadRequestException(`Nhóm tuỳ chọn ${rule.groupCode} có hai quy tắc trong cùng thành phần`);
    seen.add(key);
    if (rule.mode === 'FIXED' && !rule.optionCode)
      throw new BadRequestException(`Nhóm ${rule.groupCode}: chọn lựa chọn cố định`);
    let groupCode = rule.groupCode.trim();
    for (const groups of itemGroups) {
      const group = activeGroup(groups, rule.groupCode);
      if (!group) throw new BadRequestException(`Nhóm tuỳ chọn ${rule.groupCode} phải có ở mọi món của thành phần`);
      groupCode = group.code;
      if (rule.mode === 'FIXED' && !group.options.some((o) => o.isActive && o.code === rule.optionCode))
        throw new BadRequestException(`Lựa chọn cố định ${rule.optionCode} phải có ở mọi món của thành phần`);
      if (rule.mode === 'BLOCKED' && group.minSelections > 0)
        throw new BadRequestException(`Nhóm ${group.code} là bắt buộc nên không thể đặt "Không áp dụng"`);
    }
    return rule.mode === 'FIXED' ? { groupCode, mode: 'FIXED' as const, optionCode: rule.optionCode! } : { groupCode, mode: 'BLOCKED' as const };
  });
}

/**
 * Áp quy tắc khi bán: thêm lựa chọn cố định, từ chối lựa chọn khác trong nhóm cố định và mọi lựa chọn của nhóm không áp dụng.
 * `groups` = nhóm đang bật của món được chọn, kèm id lựa chọn. Trả optionIds gửi đi tính giá và id các lựa chọn cố định (không thu phụ thu).
 */
export function applyOptionRules(rules: ComboOptionRule[], groups: Required<RuleGroup>[], optionIds: string[]) {
  const ids = [...optionIds];
  const fixedIds: string[] = [];
  for (const rule of rules) {
    const group = activeGroup(groups, rule.groupCode);
    if (!group) throw new ConflictException(`Nhóm tuỳ chọn ${rule.groupCode} của combo không còn trên món`);
    const inGroup = (id: string) => group.options.some((o) => o.id === id);
    if (rule.mode === 'BLOCKED') {
      if (ids.some(inGroup)) throw new BadRequestException(`Combo không cho chọn ${group.code}`);
      continue;
    }
    const fixed = group.options.find((o) => o.isActive && o.code === rule.optionCode);
    if (!fixed) throw new ConflictException('Lựa chọn cố định của combo không còn bán');
    if (ids.some((id) => inGroup(id) && id !== fixed.id))
      throw new ConflictException(`${group.code} của thành phần combo đã cố định`);
    if (!ids.includes(fixed.id!)) ids.push(fixed.id!);
    fixedIds.push(fixed.id!);
  }
  return { optionIds: ids, fixedIds };
}
