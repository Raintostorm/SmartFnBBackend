import { CashDrawerVarianceStatus, Prisma } from '../../generated/prisma/client.js';

type MoneyValue = Prisma.Decimal | number | string;

/**
 * Chính sách két tiền mặt của một chuỗi. Brand Manager đặt trong bảng `cash_drawer_policies`;
 * chuỗi chưa đặt thì dùng `CASH_DRAWER_POLICY`. Tiền tính bằng đồng (VND).
 */
export interface CashDrawerPolicy {
  blindCount: boolean;
  defaultKeep: number;
  cashierSpendLimit: number;
  autoAcceptVariance: number;
  recountThreshold: number;
  minChangeFloat: number;
}

export const CASH_DRAWER_POLICY: Readonly<CashDrawerPolicy> = {
  /** Thu ngân không thấy số dự kiến trước khi đếm. */
  blindCount: true,
  /** Mức để lại trong két gợi ý khi Store Manager khởi tạo két. */
  defaultKeep: 500_000,
  /** Khoản chi ra lớn hơn mức này phải chờ Store Manager duyệt. */
  cashierSpendLimit: 100_000,
  /** Lệch trong khoảng ± này thì tự chấp nhận. */
  autoAcceptVariance: 5_000,
  /** Lần đếm đầu lệch quá ± này thì thu ngân phải đếm lại một lần. */
  recountThreshold: 10_000,
  /** Dự kiến trong két dưới mức này thì báo thu ngân và Store Manager "sắp hết tiền lẻ". */
  minChangeFloat: 200_000,
};

/** Đổi dòng `cash_drawer_policies` (tiền Decimal) sang chính sách dùng trong code. */
export function policyFromRow(row: {
  blindCount: boolean;
  defaultKeep: MoneyValue;
  cashierSpendLimit: MoneyValue;
  autoAcceptVariance: MoneyValue;
  recountThreshold: MoneyValue;
  minChangeFloat: MoneyValue;
}): CashDrawerPolicy {
  return {
    blindCount: row.blindCount,
    defaultKeep: Number(row.defaultKeep),
    cashierSpendLimit: Number(row.cashierSpendLimit),
    autoAcceptVariance: Number(row.autoAcceptVariance),
    recountThreshold: Number(row.recountThreshold),
    minChangeFloat: Number(row.minChangeFloat),
  };
}

/** Mệnh giá tiền mặt Việt Nam đang lưu hành. */
export const DENOMINATIONS = [
  500_000, 200_000, 100_000, 50_000, 20_000, 10_000, 5_000, 2_000, 1_000,
] as const;

export interface DrawerTotals {
  cashSales: Prisma.Decimal;
  cashRefunds: Prisma.Decimal;
  cashIn: Prisma.Decimal;
  cashOut: Prisma.Decimal;
  expected: Prisma.Decimal;
}

/** Dự kiến trong két = đầu kỳ + thu tiền mặt − hoàn tiền mặt + nạp vào − chi ra. */
export function drawerTotals(input: {
  opening: MoneyValue;
  cashSales: MoneyValue[];
  cashRefunds: MoneyValue[];
  cashIn: MoneyValue[];
  cashOut: MoneyValue[];
}): DrawerTotals {
  const sum = (values: MoneyValue[]) =>
    values.reduce<Prisma.Decimal>((total, value) => total.add(value), new Prisma.Decimal(0));
  const cashSales = sum(input.cashSales);
  const cashRefunds = sum(input.cashRefunds);
  const cashIn = sum(input.cashIn);
  const cashOut = sum(input.cashOut);
  const expected = new Prisma.Decimal(input.opening)
    .add(cashSales)
    .sub(cashRefunds)
    .add(cashIn)
    .sub(cashOut);
  return { cashSales, cashRefunds, cashIn, cashOut, expected };
}

export function varianceStatusFor(
  variance: MoneyValue,
  policy: Pick<CashDrawerPolicy, 'autoAcceptVariance'> = CASH_DRAWER_POLICY,
): CashDrawerVarianceStatus {
  return new Prisma.Decimal(variance).abs().lte(policy.autoAcceptVariance)
    ? CashDrawerVarianceStatus.OK
    : CashDrawerVarianceStatus.NEEDS_EXPLANATION;
}

/**
 * Đếm mù: lần đếm đầu lệch quá ngưỡng thì chỉ báo "đếm lại", không nói thừa hay thiếu.
 * Lần thứ hai luôn là kết quả cuối, để thu ngân không dò ra được số dự kiến.
 */
export function needsRecount(
  counted: MoneyValue,
  expected: MoneyValue,
  hasPendingAttempt: boolean,
  policy: Pick<CashDrawerPolicy, 'recountThreshold'> = CASH_DRAWER_POLICY,
): boolean {
  if (hasPendingAttempt) return false;
  return new Prisma.Decimal(counted).sub(expected).abs().gt(policy.recountThreshold);
}

/** Chi tiết mệnh giá hợp lệ: chỉ mệnh giá lưu hành, số tờ nguyên không âm. Trả về tổng tiền. */
export function denominationTotal(denominations: Record<string, number>): number | null {
  let total = 0;
  for (const [key, quantity] of Object.entries(denominations)) {
    const value = Number(key);
    if (!DENOMINATIONS.includes(value as (typeof DENOMINATIONS)[number])) return null;
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 100_000) return null;
    total += value * quantity;
  }
  return total;
}
