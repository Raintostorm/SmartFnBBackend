/**
 * Chữ cố định in trên bill và phiếu hoàn theo ngôn ngữ app thu ngân ("vi" | "en"). Chỉ nhãn được dịch; dữ liệu của quán
 * (tên món, tuỳ chọn, tên chi nhánh, địa chỉ, lời nhắn cuối phiếu, ghi chú) giữ nguyên như đã lưu. Tiền ghi kiểu
 * "55.000 ₫" ở cả hai ngôn ngữ cho thống nhất.
 */
export type ReceiptLocale = 'vi' | 'en';

/** Giá trị lạ / thiếu → tiếng Việt (ngôn ngữ mặc định của bill và của mọi PDF có từ trước). */
export function parseReceiptLocale(value: unknown): ReceiptLocale {
  return typeof value === 'string' && value.trim().toLowerCase().startsWith('en') ? 'en' : 'vi';
}

const vi = {
  billTitle: 'HÓA ĐƠN',
  tableNumber: 'SỐ BÀN',
  orderCode: 'Mã đơn',
  time: 'Thời gian',
  station: 'Quầy thu ngân',
  cashier: 'Thu ngân',
  item: 'Món',
  amount: 'Thành tiền (₫)',
  total: 'TỔNG CỘNG',
  payment: 'Thanh toán',
  tendered: 'Tiền khách đưa',
  change: 'Tiền thừa',
  wifiName: 'Tên',
  wifiPassword: 'Mật khẩu',
  wifiQr: 'Quét để vào Wi-Fi',
  reviewQr: 'Quét để đánh giá quán',
  billNotice: 'Phiếu thanh toán nội bộ – không phải hóa đơn điện tử.',
  thanks: 'Cảm ơn quý khách!',
  phone: 'ĐT',
  note: 'Ghi chú',
  extra: 'Thêm',
  refundTitle: 'PHIẾU HOÀN TIỀN',
  refundFull: 'Hoàn toàn bộ đơn',
  refundPartial: 'Hoàn một phần',
  refundCode: 'Mã phiếu',
  callNumber: 'Số gọi',
  paidAt: 'Thanh toán lúc',
  refundedBy: 'Người hoàn',
  approvedBy: 'Người duyệt',
  refundAmount: 'Tiền hoàn (₫)',
  refundTotal: 'TỔNG HOÀN',
  refundMethod: 'Hình thức hoàn',
  paidWith: 'Khách đã trả bằng',
  collected: 'Tổng đã thu',
  refundedToDate: 'Đã hoàn luỹ kế',
  reason: 'Lý do',
  signature: 'Khách ký nhận',
  refundNotice: 'Phiếu hoàn tiền nội bộ – không phải hóa đơn điện tử.',
  refundCashNotice: 'Hoàn bằng tiền mặt tại quầy; bill gốc giữ nguyên.',
  refundFileTitle: 'Phieu hoan',
  cash: 'Tiền mặt',
  payments: {
    CASH: 'Tiền mặt',
    BANK_TRANSFER: 'Chuyển khoản QR',
    CARD: 'Thẻ',
    E_WALLET: 'Ví điện tử',
    OTHER: 'Khác',
  } as Record<string, string>,
  reasons: {
    CHANGE_OF_MIND: 'Khách đổi ý',
    WRONG_ITEM: 'Món sai',
    OUT_OF_STOCK: 'Hết món',
    LONG_WAIT: 'Chờ quá lâu',
    OTHER: 'Khác',
  } as Record<string, string>,
  roles: { CASHIER: 'Thu ngân', MANAGER: 'Store Manager', OWNER: 'Brand Manager' } as Record<string, string>,
};

export type ReceiptLabels = typeof vi;

const en: ReceiptLabels = {
  billTitle: 'RECEIPT',
  tableNumber: 'TABLE NO.',
  orderCode: 'Order',
  time: 'Time',
  station: 'Station',
  cashier: 'Cashier',
  item: 'Item',
  amount: 'Amount (₫)',
  total: 'TOTAL',
  payment: 'Payment',
  tendered: 'Cash received',
  change: 'Change',
  wifiName: 'Network',
  wifiPassword: 'Password',
  wifiQr: 'Scan to join Wi-Fi',
  reviewQr: 'Scan to review us',
  billNotice: 'Internal payment slip – not an e-invoice.',
  thanks: 'Thank you!',
  phone: 'Tel',
  note: 'Note',
  extra: 'Add',
  refundTitle: 'REFUND SLIP',
  refundFull: 'Full refund',
  refundPartial: 'Partial refund',
  refundCode: 'Slip',
  callNumber: 'Call no.',
  paidAt: 'Paid at',
  refundedBy: 'Refunded by',
  approvedBy: 'Approved by',
  refundAmount: 'Refund (₫)',
  refundTotal: 'TOTAL REFUND',
  refundMethod: 'Refund method',
  paidWith: 'Paid with',
  collected: 'Total collected',
  refundedToDate: 'Refunded to date',
  reason: 'Reason',
  signature: 'Customer signature',
  refundNotice: 'Internal refund slip – not an e-invoice.',
  refundCashNotice: 'Refunded in cash at the counter; the original bill stands.',
  refundFileTitle: 'Refund slip',
  cash: 'Cash',
  payments: {
    CASH: 'Cash',
    BANK_TRANSFER: 'QR transfer',
    CARD: 'Card',
    E_WALLET: 'E-wallet',
    OTHER: 'Other',
  },
  reasons: {
    CHANGE_OF_MIND: 'Changed mind',
    WRONG_ITEM: 'Wrong item',
    OUT_OF_STOCK: 'Sold out',
    LONG_WAIT: 'Waited too long',
    OTHER: 'Other',
  },
  roles: { CASHIER: 'Cashier', MANAGER: 'Store Manager', OWNER: 'Brand Manager' },
};

export function receiptLabels(locale: ReceiptLocale = 'vi'): ReceiptLabels {
  return locale === 'en' ? en : vi;
}

/** Giờ in trên phiếu, theo giờ Việt Nam: "12:50:00 6/12/2026" (vi) hoặc "06/12/2026, 12:50:00" (en). */
export function receiptTime(value: Date, locale: ReceiptLocale = 'vi'): string {
  return value.toLocaleString(locale === 'en' ? 'en-GB' : 'vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
}

/**
 * Tên chi nhánh ở đầu phiếu. Tiếng Việt: "Chi nhánh Smart F&B Nguyễn Huệ" (tên đã bắt đầu bằng "Chi nhánh" thì giữ
 * nguyên). Tiếng Anh: "Smart F&B Nguyễn Huệ Branch" (bỏ chữ "Chi nhánh" ở đầu nếu có; tên đã kết thúc bằng "Branch"
 * thì giữ nguyên). Giống `branchLabel` của app thu ngân.
 */
export function branchLabel(name: string | null | undefined, locale: ReceiptLocale = 'vi'): string {
  const value = name?.trim().normalize('NFC') ?? '';
  if (!value) return '';
  const prefixed = /^chi nhánh(\s|$)/i;
  if (locale === 'en') {
    const bare = value.replace(prefixed, '').trim();
    if (!bare) return 'Branch';
    return /(^|\s)branch$/i.test(bare) ? bare : `${bare} Branch`;
  }
  return prefixed.test(value) ? value : `Chi nhánh ${value}`;
}
