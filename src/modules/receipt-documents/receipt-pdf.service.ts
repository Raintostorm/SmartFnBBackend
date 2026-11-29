import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';
import type { ReceiptFooter } from '../branch-manager/receipt-settings.js';

// Use the same complete font files as the web app. The old Vietnamese-only
// WOFF subset omitted basic Latin glyphs, which PDF viewers showed as boxes.
const regularFont = fileURLToPath(
  new URL('../../../assets/fonts/HarmonyOS_Sans_Regular.ttf', import.meta.url),
);
const boldFont = fileURLToPath(
  new URL('../../../assets/fonts/HarmonyOS_Sans_Bold.ttf', import.meta.url),
);

export interface ReceiptPdfSnapshot {
  orderCode: string;
  /** Số bàn thu ngân gán trước khi in; in to ở đầu phiếu (thay cho số gọi trước đây). */
  tableNumber: number | null;
  paidAt: Date;
  currency: string;
  seller: { name: string; branchName: string; address: string; phone: string | null };
  cashier: string | null;
  items: Array<{
    itemName: string;
    parentId?: string | null;
    lineType?: string;
    id?: string;
    quantity: number;
    unitPrice: { toString(): string };
    selectedOptions: unknown;
    specialInstructions: string | null;
  }>;
  totalAmount: { toString(): string };
  payment: {
    method: string;
    tenderedAmount: { toString(): string } | null;
    changeAmount: { toString(): string } | null;
  } | null;
  /** Phần Store Manager tuỳ biến ở cuối phiếu (BM-08). */
  footer: ReceiptFooter;
  /** Ảnh logo của quán (PNG/JPEG) vẽ trên tên quán; `null` thì không in logo. */
  logo?: Buffer | null;
}

/** Khung logo ở đầu phiếu (pt): rộng hết vùng in 144pt (trang 164pt, lề 10pt), cao tối đa 44pt. */
const LOGO_BOX = { width: 144, height: 44 } as const;

/**
 * Bảng món 2 cột trên vùng in 144pt (x 10 → 154): trái là tên món + số lượng × đơn giá, phải là thành tiền canh phải.
 * Cột phải 46pt đủ cho "1.250.000" ở cỡ 8 đậm; đơn vị ₫ ghi ở tiêu đề cột để số không bị xuống dòng.
 */
const TABLE = { left: 10, leftWidth: 96, right: 108, rightWidth: 46 } as const;

/** Dòng ghi nguồn in ở cuối mọi bill (giống bill dựng trên app thu ngân và bản xem trước trên web). */
export const POWERED_BY = 'Powered by Smart F&B Platform';

/** Nhãn tiếng Việt của hình thức thanh toán (BE lưu mã enum). */
const PAYMENT_LABEL: Record<string, string> = {
  CASH: 'Tiền mặt',
  BANK_TRANSFER: 'Chuyển khoản QR',
  CARD: 'Thẻ',
  E_WALLET: 'Ví điện tử',
  OTHER: 'Khác',
};

type ReceiptItem = ReceiptPdfSnapshot['items'][number];

@Injectable()
export class ReceiptPdfService {
  async render(receipt: ReceiptPdfSnapshot): Promise<Buffer> {
    const { footer } = receipt;
    const qr = footer.reviewUrl ? await QRCode.toBuffer(footer.reviewUrl, { margin: 1 }) : null;
    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: [164, 800], margin: 10, autoFirstPage: true });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.registerFont('Noto', regularFont).registerFont('NotoBold', boldFont);
      if (receipt.logo) this.logo(doc, receipt.logo);
      doc.font('NotoBold').fontSize(12).text(receipt.seller.name, { align: 'center' });
      doc.font('Noto').fontSize(8).text(receipt.seller.branchName, { align: 'center' });
      if (receipt.seller.address) doc.text(receipt.seller.address, { align: 'center' });
      if (receipt.seller.phone) doc.text(`ĐT: ${receipt.seller.phone}`, { align: 'center' });
      this.rule(doc);
      doc.font('NotoBold').fontSize(11).text('PHIẾU THANH TOÁN', { align: 'center' });
      if (receipt.tableNumber !== null) {
        doc.font('Noto').fontSize(9).text('SỐ BÀN', { align: 'center' });
        doc.font('NotoBold').fontSize(24).text(String(receipt.tableNumber), { align: 'center' });
        doc.moveDown(0.2);
      }
      doc.font('Noto').fontSize(8).text(`Mã đơn: ${receipt.orderCode}`);
      doc.text(
        `Thời gian: ${receipt.paidAt.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`,
      );
      if (receipt.cashier) doc.text(`Thu ngân: ${receipt.cashier}`);
      this.rule(doc);
      this.itemsTable(doc, receipt.items);
      this.rule(doc);
      this.pair(doc, 'TỔNG CỘNG', this.money(receipt.totalAmount.toString()), { bold: true, size: 10 });
      if (receipt.payment) {
        this.pair(doc, 'Thanh toán', PAYMENT_LABEL[receipt.payment.method] ?? receipt.payment.method);
        if (receipt.payment.tenderedAmount)
          this.pair(doc, 'Tiền khách đưa', this.money(receipt.payment.tenderedAmount.toString()));
        if (receipt.payment.changeAmount)
          this.pair(doc, 'Tiền thừa', this.money(receipt.payment.changeAmount.toString()));
      }
      if (footer.wifiName || footer.wifiPassword) {
        this.rule(doc);
        doc.font('NotoBold').fontSize(8).text('WIFI', { align: 'center' });
        doc.font('Noto');
        if (footer.wifiName) doc.text(`Tên: ${footer.wifiName}`, { align: 'center' });
        if (footer.wifiPassword) doc.text(`Mật khẩu: ${footer.wifiPassword}`, { align: 'center' });
      }
      if (qr) {
        this.rule(doc);
        // `image` không đẩy con trỏ xuống; đặt `y` ngay dưới ảnh thay vì `moveDown` để không chừa khoảng trắng lớn.
        const qrTop = doc.y + 2;
        doc.image(qr, (164 - 70) / 2, qrTop, { width: 70 });
        doc.y = qrTop + 70 + 2;
        doc.font('Noto').fontSize(7).text('Quét mã để đánh giá quán', { align: 'center' });
      }
      this.rule(doc);
      doc.font('Noto').fontSize(7).text('Phiếu thanh toán nội bộ – không phải hóa đơn điện tử.', {
        align: 'center',
      });
      doc.text(footer.note ?? 'Cảm ơn quý khách!', { align: 'center' });
      // dòng cuối cùng của mọi bill, nhỏ hơn lời nhắn để không lấn phần của quán
      doc.moveDown(0.5).font('Noto').fontSize(6).text(POWERED_BY, { align: 'center' });
      doc.end();
    });
  }

  /**
   * Bảng món: dòng tiêu đề "Món | Thành tiền (₫)", mỗi món một hàng. Cột trái: tên món (đậm), dòng "SL: 2 × 30.000",
   * tuỳ chọn, ghi chú và các món con của combo (thụt lề, không có giá riêng). Cột phải: thành tiền ngang hàng tên món.
   */
  private itemsTable(doc: PDFKit.PDFDocument, items: ReceiptPdfSnapshot['items']) {
    const top = doc.y;
    doc.font('NotoBold').fontSize(8);
    doc.text('Món', TABLE.left, top, { width: TABLE.leftWidth });
    doc.text('Thành tiền (₫)', TABLE.right - 20, top, { width: TABLE.rightWidth + 20, align: 'right' });
    doc.y = Math.max(doc.y, top + 10) + 1;
    this.thinRule(doc);

    const roots = items.filter((item) => !item.parentId);
    roots.forEach((item, index) => {
      const children = items.filter((child) => child.parentId && child.parentId === item.id);
      this.itemRow(doc, item, children);
      if (index < roots.length - 1) this.thinRule(doc, '#ccc');
    });
    doc.x = TABLE.left;
  }

  private itemRow(doc: PDFKit.PDFDocument, item: ReceiptItem, children: ReceiptItem[]) {
    const top = doc.y;
    const unit = Number(item.unitPrice.toString());
    const left = (text: string, indent = 0) =>
      doc.text(text, TABLE.left + indent, doc.y, { width: TABLE.leftWidth - indent });

    doc.font('NotoBold').fontSize(8);
    left(item.itemName);
    doc.font('Noto').fontSize(7);
    left(`SL: ${item.quantity} × ${this.number(unit)}`);
    const options = item.lineType === 'COMBO' ? [] : this.optionLabels(item.selectedOptions);
    if (options.length) left(options.join(', '));
    if (item.specialInstructions) left(`Ghi chú: ${item.specialInstructions}`);
    for (const child of children) {
      left(`+ ${child.quantity} × ${child.itemName}`, 6);
      const childOptions = this.optionLabels(child.selectedOptions);
      if (childOptions.length) left(childOptions.join(', '), 12);
    }
    const leftBottom = doc.y;

    doc.font('NotoBold').fontSize(8);
    doc.text(this.number(unit * item.quantity), TABLE.right, top, {
      width: TABLE.rightWidth,
      align: 'right',
    });
    doc.x = TABLE.left;
    doc.y = Math.max(leftBottom, doc.y) + 2;
  }

  /** Một dòng nhãn bên trái, giá trị canh phải (tổng tiền, thanh toán). */
  private pair(
    doc: PDFKit.PDFDocument,
    label: string,
    value: string,
    style: { bold?: boolean; size?: number } = {},
  ) {
    const top = doc.y;
    doc.font(style.bold ? 'NotoBold' : 'Noto').fontSize(style.size ?? 8);
    doc.text(label, TABLE.left, top, { width: TABLE.leftWidth - 10 });
    const labelBottom = doc.y;
    doc.text(value, TABLE.left + 50, top, { width: 144 - 50, align: 'right' });
    doc.x = TABLE.left;
    doc.y = Math.max(labelBottom, doc.y);
  }

  private thinRule(doc: PDFKit.PDFDocument, color = '#999') {
    doc
      .moveDown(0.15)
      .strokeColor(color)
      .lineWidth(0.5)
      .moveTo(10, doc.y)
      .lineTo(154, doc.y)
      .stroke()
      .lineWidth(1)
      .moveDown(0.25);
  }

  private number(value: number) {
    return value.toLocaleString('vi-VN');
  }

  /** Vẽ logo canh giữa trong khung cố định; ảnh hỏng thì bỏ qua để hoá đơn vẫn in được. */
  private logo(doc: PDFKit.PDFDocument, image: Buffer) {
    const top = doc.y;
    try {
      doc.image(image, doc.page.margins.left, top, {
        fit: [LOGO_BOX.width, LOGO_BOX.height],
        align: 'center',
        valign: 'center',
      });
      doc.y = top + LOGO_BOX.height + 4;
    } catch {
      doc.y = top;
    }
  }

  private rule(doc: PDFKit.PDFDocument) {
    doc
      .moveDown(0.4)
      .strokeColor('#999')
      .moveTo(10, doc.y)
      .lineTo(154, doc.y)
      .stroke()
      .moveDown(0.4);
  }

  private money(value: string | number) {
    return `${Number(value).toLocaleString('vi-VN')} ₫`;
  }

  private optionLabels(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
      .map((item) =>
        item && typeof item === 'object' && 'name' in item
          ? 'kind' in item && item.kind === 'EXTRA' && 'quantity' in item
            ? `+${item.quantity} ${item.name}`
            : String(item.name)
          : null,
      )
      .filter((item): item is string => Boolean(item));
  }
}
