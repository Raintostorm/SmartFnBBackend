import { Injectable } from '@nestjs/common';
import { receiptLabels, receiptTime, type ReceiptLocale } from './receipt-labels.js';
import { ReceiptPdfService } from './receipt-pdf.service.js';

type Money = { toString(): string } | number;

/** Everything printed on a refund slip, taken from the frozen refund and order lines (BR-86). */
export interface RefundPdfSnapshot {
  refundId: string;
  orderCode: string;
  callNumber: number | null;
  paidAt: Date | null;
  currency: string;
  seller: { name: string; branchName: string; address: string; phone: string | null };
  /** Logo printed above the seller, same source as the bill (`loadReceiptLogo`); `null` prints no logo. */
  logo?: Buffer | null;
  /** How the customer paid originally; the refund itself is always cash (BR-81). */
  paidWith: 'CASH' | 'QR';
  scope: 'PARTIAL' | 'FULL';
  lines: Array<{
    itemName: string;
    quantity: number;
    unitPrice: Money;
    refundAmount: Money;
    lineType?: string;
    selectedOptions: unknown;
    specialInstructions?: string | null;
    /** Combo components; `quantity` is per ONE combo, options as frozen on the component line. */
    children: Array<{ itemName: string; quantity: number; selectedOptions?: unknown; specialInstructions?: string | null }>;
  }>;
  refundAmount: Money;
  totalCollected: Money;
  totalRefunded: Money;
  reason: string;
  refundedBy: string;
  refundedByRole: string;
  refundedAt: Date;
  approvedBy: string | null;
}

/** "WRONG_ITEM: ghi chú" → "Món sai – ghi chú" / "Wrong item – ghi chú" (codes from CashierRefundDto / CancelPaidOrderDto). */
export function refundReasonText(reason: string, locale: ReceiptLocale = 'vi') {
  const [code, ...rest] = reason.split(':');
  const label = receiptLabels(locale).reasons[code.trim()];
  if (!label) return reason;
  const note = rest.join(':').trim();
  return note ? `${label} – ${note}` : label;
}

type SlipItems = Parameters<ReceiptPdfService['renderRefundSlip']>[0]['items'];

/**
 * Refund slip PDF on 58 mm paper (164 pt, rasterised to 768 px for the POS). Laid out exactly like the bill
 * (`ReceiptPdfService.render`): same header with logo, info block, two-column item table with size badge, bullet
 * options and combo components, label/value total rows and the internal-document footer.
 */
@Injectable()
export class RefundPdfService {
  private readonly layout = new ReceiptPdfService();

  render(slip: RefundPdfSnapshot, locale: ReceiptLocale = 'vi'): Promise<Buffer> {
    const t = receiptLabels(locale);
    const time = (value: Date) => receiptTime(value, locale);
    const money = (value: Money) => `${Number(value.toString()).toLocaleString('vi-VN')} ₫`;

    // dòng gốc + món con như bảng món của bill; món con nhân số combo được hoàn để bill gộp lại đúng số phần / combo
    const items: SlipItems = [];
    const amounts = new Map<string, number>();
    slip.lines.forEach((line, index) => {
      const id = `line-${index}`;
      items.push({
        id,
        itemName: line.itemName,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        lineType: line.lineType,
        selectedOptions: line.selectedOptions,
        specialInstructions: line.specialInstructions ?? null,
      });
      amounts.set(id, Number(line.refundAmount.toString()));
      line.children.forEach((child, childIndex) =>
        items.push({
          id: `${id}-${childIndex}`,
          parentId: id,
          itemName: child.itemName,
          quantity: child.quantity * line.quantity,
          unitPrice: 0,
          selectedOptions: child.selectedOptions ?? [],
          specialInstructions: child.specialInstructions ?? null,
        }),
      );
    });

    return this.layout.renderRefundSlip({
      seller: slip.seller,
      logo: slip.logo,
      locale,
      subtitle: slip.scope === 'FULL' ? t.refundFull : t.refundPartial,
      info: [
        `${t.orderCode}: ${slip.orderCode}`,
        `${t.refundCode}: ${slip.refundId.slice(0, 8).toUpperCase()}`,
        ...(slip.callNumber !== null ? [`${t.callNumber}: ${String(slip.callNumber).padStart(3, '0')}`] : []),
        `${t.time}: ${time(slip.refundedAt)}`,
        ...(slip.paidAt ? [`${t.paidAt}: ${time(slip.paidAt)}`] : []),
        `${t.refundedBy}: ${slip.refundedBy} (${t.roles[slip.refundedByRole] ?? slip.refundedByRole})`,
        ...(slip.approvedBy ? [`${t.approvedBy}: ${slip.approvedBy}`] : []),
      ],
      items,
      amounts,
      total: Number(slip.refundAmount.toString()),
      rows: [
        [t.refundMethod, t.cash],
        [t.paidWith, slip.paidWith === 'QR' ? 'QR (PayOS)' : t.cash],
        [t.collected, money(slip.totalCollected)],
        [t.refundedToDate, money(slip.totalRefunded)],
      ],
      reason: refundReasonText(slip.reason, locale),
      notes: [t.refundNotice, t.refundCashNotice],
      // Fixed metadata: the bytes depend only on the frozen refund and the language, never on when they were rendered.
      metadata: { title: `${t.refundFileTitle} ${slip.orderCode}`, date: slip.refundedAt },
    });
  }
}
