import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';
import type { ReceiptFooter } from '../branch-manager/receipt-settings.js';
import { branchLabel, receiptLabels, receiptTime, type ReceiptLabels, type ReceiptLocale } from './receipt-labels.js';

export { branchLabel } from './receipt-labels.js';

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
  /** Tên quầy thu ngân (POS station) nhận tiền của đơn, lấy từ giao dịch thanh toán thành công; không có thì không in. */
  station?: string | null;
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
  /** Ngôn ngữ chữ cố định trên phiếu (mặc định tiếng Việt) — xem `receipt-labels.ts`. */
  locale?: ReceiptLocale;
}

/** Khung logo ngang ở đầu phiếu (pt): rộng hết vùng in 144pt (trang 164pt, lề 10pt), cao tối đa 44pt. */
const LOGO_BOX = { width: 144, height: 44 } as const;

/**
 * Logo dọc / vuông (vd. logo mặc định của nền tảng) nằm bên trái đầu phiếu, thông tin quán bên phải: khung logo rộng 48pt,
 * cao tối đa 64pt, cách cột chữ 6pt → cột chữ x 64 → 154 (rộng 90pt).
 */
const LOGO_SIDE = { width: 48, height: 64, gap: 6 } as const;

/** Logo rộng hơn mức này (rộng / cao) đặt bên trái sẽ quá nhỏ → vẫn để trên cùng, chữ canh giữa bên dưới. */
const WIDE_LOGO_RATIO = 1.6;

/** Ảnh PDFKit đã đọc (có kích thước gốc, px) — mở một lần để biết tỉ lệ rồi vẽ lại chính ảnh đó. */
type PdfImage = { width: number; height: number };

type ReceiptSeller = ReceiptPdfSnapshot['seller'];

/**
 * Bảng món 2 cột trên vùng in 144pt (x 10 → 154): trái là tên món + số lượng × đơn giá, phải là thành tiền canh phải.
 * Cột phải 46pt đủ cho "1.250.000" ở cỡ 8 đậm; đơn vị ₫ ghi ở tiêu đề cột để số không bị xuống dòng.
 */
const TABLE = { left: 10, leftWidth: 96, right: 108, rightWidth: 46 } as const;

/** Dòng ghi nguồn in ở cuối mọi bill (giống bill dựng trên app thu ngân và bản xem trước trên web). */
export const POWERED_BY = 'Powered by Smart F&B Platform';

/**
 * Nội dung mã QR Wi-Fi (định dạng chuẩn `WIFI:T:…;S:…;P:…;;`): điện thoại quét bằng camera là hiện nút kết nối, như tự
 * chọn mạng rồi nhập mật khẩu. Có mật khẩu thì `T:WPA` (dùng chung cho WPA/WPA2/WPA3 cá nhân), không có thì `T:nopass`
 * — thiếu `T` nhiều máy hiểu là mạng không mật khẩu và kết nối hỏng. Các ký tự \ ; , : " phải thêm \ phía trước.
 * Không có tên Wi-Fi thì không có mã. Giống `wifiQrPayload` của app thu ngân và web.
 */
export function wifiQrPayload(name: string | null | undefined, password: string | null | undefined): string | null {
  const ssid = name?.trim();
  if (!ssid) return null;
  const escape = (value: string) => value.replace(/[\\;,:"]/g, (char) => `\\${char}`);
  const secret = password?.trim();
  return secret ? `WIFI:T:WPA;S:${escape(ssid)};P:${escape(secret)};;` : `WIFI:T:nopass;S:${escape(ssid)};;`;
}

/** Mã QR cuối phiếu (Wi-Fi, đánh giá quán): một mã rộng 70pt; hai mã đặt cạnh nhau, mỗi mã 62pt, để phiếu không dài thêm. */
const QR_SIZE = { single: 70, pair: 62 } as const;

type ReceiptItem = ReceiptPdfSnapshot['items'][number];

/**
 * Phiếu hoàn tiền vẽ theo đúng bố cục bill (`render`): cùng đầu phiếu (logo + quán), khối thông tin, bảng món 2 cột
 * (khung size, gạch đầu dòng, combo sau vạch dọc), các dòng tổng nhãn trái / số phải, chân phiếu nội bộ + Powered by.
 * `RefundPdfService` dựng sẵn chữ từ snapshot bất biến của lượt hoàn rồi gọi `renderRefundSlip`.
 */
export interface RefundSlipLayout {
  seller: ReceiptSeller;
  logo?: Buffer | null;
  /** Dòng nhỏ dưới tiêu đề, vd. "Hoàn toàn bộ đơn" (ở chỗ khối SỐ BÀN của bill). */
  subtitle: string;
  /** Khối thông tin canh trái, vd. "Mã đơn: …", "Thời gian: …". */
  info: string[];
  /** Dòng gốc + món con (`parentId`) như bill; số lượng là số phần được hoàn. */
  items: ReceiptItem[];
  /** id dòng gốc → tiền hoàn của dòng (thay cho thành tiền của bill). */
  amounts: Map<string, number>;
  total: number;
  /** Các dòng dưới TỔNG HOÀN, nhãn trái / giá trị phải. */
  rows: Array<[string, string]>;
  reason: string;
  /** Chữ nhỏ cuối phiếu trước dòng Powered by. */
  notes: string[];
  /** Metadata cố định để bytes PDF chỉ phụ thuộc lượt hoàn, không phụ thuộc lúc dựng. */
  metadata: { title: string; date: Date };
  /** Ngôn ngữ chữ cố định trên phiếu (mặc định tiếng Việt). */
  locale?: ReceiptLocale;
}

/** Snapshot một tuỳ chọn / topping trong `selectedOptions` của dòng đơn. */
type OptionSnapshot = {
  name?: string;
  kind?: string;
  groupCode?: string | null;
  groupName?: string | null;
  quantity?: number | string;
};

/** Vùng chữ của một món (rộng hết vùng in), thụt lề món con của combo (sau vạch dọc) và chỗ chấm đầu dòng. */
const ITEM_WIDTH = 144;
const COMBO_INDENT = 7;
const BULLET_INDENT = 6;

@Injectable()
export class ReceiptPdfService {
  async render(receipt: ReceiptPdfSnapshot): Promise<Buffer> {
    const { footer } = receipt;
    const locale = receipt.locale ?? 'vi';
    const t = receiptLabels(locale);
    const wifi = wifiQrPayload(footer.wifiName, footer.wifiPassword);
    const codes = [
      ...(wifi ? [{ image: await QRCode.toBuffer(wifi, { margin: 1 }), label: t.wifiQr }] : []),
      ...(footer.reviewUrl
        ? [{ image: await QRCode.toBuffer(footer.reviewUrl, { margin: 1 }), label: t.reviewQr }]
        : []),
    ];
    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: [164, 800], margin: 10, autoFirstPage: true });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.registerFont('Noto', regularFont).registerFont('NotoBold', boldFont);
      this.header(doc, receipt.seller, receipt.logo, locale);
      this.rule(doc);
      doc.font('NotoBold').fontSize(11).text(t.billTitle, { align: 'center' });
      if (receipt.tableNumber !== null) {
        doc.font('Noto').fontSize(9).text(t.tableNumber, { align: 'center' });
        doc.font('NotoBold').fontSize(24).text(String(receipt.tableNumber), { align: 'center' });
        doc.moveDown(0.2);
      }
      doc.font('Noto').fontSize(8).text(`${t.orderCode}: ${receipt.orderCode}`);
      doc.text(`${t.time}: ${receiptTime(receipt.paidAt, locale)}`);
      if (receipt.station) doc.text(`${t.station}: ${receipt.station}`);
      if (receipt.cashier) doc.text(`${t.cashier}: ${receipt.cashier}`);
      this.rule(doc);
      this.itemsTable(doc, receipt.items, t);
      this.rule(doc);
      this.pair(doc, t.total, this.money(receipt.totalAmount.toString()), { bold: true, size: 10 });
      if (receipt.payment) {
        this.pair(doc, t.payment, t.payments[receipt.payment.method] ?? receipt.payment.method);
        if (receipt.payment.tenderedAmount)
          this.pair(doc, t.tendered, this.money(receipt.payment.tenderedAmount.toString()));
        if (receipt.payment.changeAmount)
          this.pair(doc, t.change, this.money(receipt.payment.changeAmount.toString()));
      }
      if (footer.wifiName || footer.wifiPassword) {
        this.rule(doc);
        doc.font('NotoBold').fontSize(8).text('WIFI', { align: 'center' });
        doc.font('Noto');
        if (footer.wifiName) doc.text(`${t.wifiName}: ${footer.wifiName}`, { align: 'center' });
        if (footer.wifiPassword) doc.text(`${t.wifiPassword}: ${footer.wifiPassword}`, { align: 'center' });
      }
      if (codes.length) {
        this.rule(doc);
        this.qrCodes(doc, codes);
      }
      this.rule(doc);
      doc.font('Noto').fontSize(7).text(t.billNotice, {
        align: 'center',
      });
      doc.text(footer.note ?? t.thanks, { align: 'center' });
      // dòng cuối cùng của mọi bill, nhỏ hơn lời nhắn để không lấn phần của quán
      doc.moveDown(0.5).font('Noto').fontSize(6).text(POWERED_BY, { align: 'center' });
      doc.end();
    });
  }

  /** Phiếu hoàn tiền theo bố cục bill — xem `RefundSlipLayout`. */
  async renderRefundSlip(slip: RefundSlipLayout): Promise<Buffer> {
    const locale = slip.locale ?? 'vi';
    const t = receiptLabels(locale);
    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        size: [164, 800],
        margin: 10,
        autoFirstPage: true,
        info: {
          Title: slip.metadata.title,
          Producer: 'Smart F&B',
          Creator: 'Smart F&B',
          CreationDate: slip.metadata.date,
          ModDate: slip.metadata.date,
        },
      });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.registerFont('Noto', regularFont).registerFont('NotoBold', boldFont);
      this.header(doc, slip.seller, slip.logo, locale);
      this.rule(doc);
      doc.font('NotoBold').fontSize(11).text(t.refundTitle, { align: 'center' });
      doc.font('Noto').fontSize(8).text(slip.subtitle, { align: 'center' });
      doc.moveDown(0.2);
      for (const line of slip.info) doc.text(line);
      this.rule(doc);
      this.itemsTable(doc, slip.items, t, t.refundAmount, slip.amounts);
      this.rule(doc);
      this.pair(doc, t.refundTotal, this.money(slip.total), { bold: true, size: 10 });
      for (const [label, value] of slip.rows) this.pair(doc, label, value);
      this.rule(doc);
      doc.font('Noto').fontSize(8).text(`${t.reason}: ${slip.reason}`);
      doc.moveDown(0.8).text(t.signature, { align: 'center' });
      doc.moveDown(1.6).text('.....................................', { align: 'center' });
      this.rule(doc);
      doc.font('Noto').fontSize(7);
      for (const note of slip.notes) doc.text(note, { align: 'center' });
      doc.moveDown(0.5).font('Noto').fontSize(6).text(POWERED_BY, { align: 'center' });
      doc.end();
    });
  }

  /**
   * Bảng món theo kiểu giỏ hàng / màn hình khách / chi tiết đơn của app (không ảnh) — phải khớp `BillSheet` của app thu
   * ngân (`print-sheets.tsx`) và bản xem trước của Store Manager (`ReceiptSettings.tsx`):
   * - hàng đầu: số phần + tên món đậm ("2× Trà đào cam sả"; 1 phần thì chỉ tên) + khung size (vd. [Kích cỡ M]) bên trái,
   *   thành tiền canh phải;
   * - bên dưới (rộng hết vùng in): tuỳ chọn và topping gạch đầu dòng ("• Đường: Ít", "• Thêm Pudding ×2"); combo liệt kê
   *   món con sau vạch dọc ("2× Trà đào" + khung size + gạch đầu dòng); ghi chú là một dòng gạch đầu dòng "• Ghi chú: Ít ngọt".
   */
  private itemsTable(
    doc: PDFKit.PDFDocument,
    items: ReceiptPdfSnapshot['items'],
    t: ReceiptLabels,
    amountHeader = t.amount,
    /** id dòng gốc → số tiền cột phải; thiếu thì là đơn giá × số lượng (bill). */
    amounts?: Map<string, number>,
  ) {
    const top = doc.y;
    doc.font('NotoBold').fontSize(8);
    doc.text(t.item, TABLE.left, top, { width: TABLE.leftWidth });
    doc.text(amountHeader, TABLE.right - 20, top, { width: TABLE.rightWidth + 20, align: 'right' });
    doc.y = Math.max(doc.y, top + 10) + 1;
    this.thinRule(doc);

    const roots = items.filter((item) => !item.parentId);
    roots.forEach((item, index) => {
      const children = items.filter((child) => child.parentId && child.parentId === item.id);
      this.itemRow(doc, item, children, t, item.id ? amounts?.get(item.id) : undefined);
      if (index < roots.length - 1) this.thinRule(doc, '#ccc');
    });
    doc.x = TABLE.left;
  }

  private itemRow(doc: PDFKit.PDFDocument, item: ReceiptItem, children: ReceiptItem[], t: ReceiptLabels, amount?: number) {
    const top = doc.y;
    const unit = Number(item.unitPrice.toString());
    const combo = children.length > 0 || item.lineType === 'COMBO';
    const options = combo ? { lines: [] } : this.lineOptions(item.selectedOptions, t);

    const name = `${item.quantity > 1 ? `${item.quantity}× ` : ''}${item.itemName}`;
    this.nameWithSize(doc, name, options.size, TABLE.left, TABLE.leftWidth, 8);
    const nameBottom = doc.y;
    doc.font('NotoBold').fontSize(8);
    doc.text(this.number(amount ?? unit * item.quantity), TABLE.right, top, { width: TABLE.rightWidth, align: 'right' });
    doc.y = Math.max(nameBottom, doc.y);

    if (children.length) this.comboParts(doc, item, children, t);
    else this.bullets(doc, options.lines, TABLE.left, 7);
    // ghi chú của cả combo được app gửi kèm món con đầu tiên (để pha chế thấy) → dòng combo lấy từ các món con
    const note = combo
      ? item.specialInstructions?.trim() ||
        [...new Set(children.map((c) => c.specialInstructions?.trim()).filter(Boolean))].join('; ')
      : item.specialInstructions?.trim();
    if (note) this.bullets(doc, [`${t.note}: ${note}`], TABLE.left, 7);
    doc.x = TABLE.left;
    doc.y += 2;
  }

  /** Món con của combo: gộp món giống hệt nhau, số phần tính cho MỘT combo; vạch dọc bên trái gom nhóm. */
  private comboParts(doc: PDFKit.PDFDocument, item: ReceiptItem, children: ReceiptItem[], t: ReceiptLabels) {
    const perCombo = (qty: number) => (item.quantity > 0 && qty % item.quantity === 0 ? qty / item.quantity : qty);
    const parts = new Map<string, { name: string; qty: number; size?: string; lines: string[] }>();
    for (const child of children) {
      const options = this.lineOptions(child.selectedOptions, t);
      const key = [child.itemName, options.size ?? '', ...options.lines].join('|');
      const found = parts.get(key);
      if (found) found.qty += perCombo(child.quantity);
      else parts.set(key, { name: child.itemName, qty: perCombo(child.quantity), ...options });
    }
    const x = TABLE.left + COMBO_INDENT;
    const width = ITEM_WIDTH - COMBO_INDENT;
    const top = doc.y + 1;
    doc.y = top;
    for (const part of parts.values()) {
      this.nameWithSize(doc, `${part.qty > 1 ? `${part.qty}× ` : ''}${part.name}`, part.size, x, width, 7.5);
      this.bullets(doc, part.lines, x, 6.5);
      doc.y += 1;
    }
    doc.save().strokeColor('#000').lineWidth(1).moveTo(TABLE.left + 1.5, top).lineTo(TABLE.left + 1.5, doc.y - 1).stroke().restore();
    doc.x = TABLE.left;
  }

  /**
   * Tên món đậm, khung size ngay sau tên nếu vừa một dòng; tên dài thì khung xuống dòng dưới.
   * Con trỏ dừng ở dưới tên (và khung).
   */
  private nameWithSize(
    doc: PDFKit.PDFDocument,
    name: string,
    size: string | undefined,
    x: number,
    width: number,
    fontSize: number,
  ) {
    const top = doc.y;
    doc.font('NotoBold').fontSize(fontSize);
    const nameWidth = doc.widthOfString(name);
    const lineHeight = doc.currentLineHeight(true);
    doc.text(name, x, top, { width });
    const nameBottom = doc.y;
    if (size) {
      const badgeFont = fontSize - 1.5;
      doc.fontSize(badgeFont);
      const badgeWidth = doc.widthOfString(size) + 4;
      const badgeHeight = doc.currentLineHeight(true) + 1;
      // vừa một dòng với tên (tên không xuống dòng) thì đặt ngay sau tên, không thì xuống dòng dưới tên
      const inline = nameWidth + 3 + badgeWidth <= width;
      const bx = inline ? x + nameWidth + 3 : x;
      const by = inline ? top + (lineHeight - badgeHeight) / 2 : nameBottom + 1;
      doc.save().lineWidth(0.6).strokeColor('#000').roundedRect(bx, by, badgeWidth, badgeHeight, 1.5).stroke().restore();
      doc.text(size, bx + 2, by + 0.5, { lineBreak: false });
      doc.y = inline ? nameBottom : by + badgeHeight + 1;
    } else {
      doc.y = nameBottom;
    }
    doc.x = TABLE.left;
  }

  /** Tuỳ chọn / topping, mỗi cái một dòng có chấm đầu dòng. */
  private bullets(doc: PDFKit.PDFDocument, lines: string[], x: number, fontSize: number) {
    const width = TABLE.left + ITEM_WIDTH - x;
    doc.font('Noto').fontSize(fontSize);
    for (const line of lines) {
      const top = doc.y;
      doc.text('•', x, top, { width: BULLET_INDENT, lineBreak: false });
      doc.text(line, x + BULLET_INDENT, top, { width: width - BULLET_INDENT });
    }
  }

  /**
   * Mã QR cuối phiếu, nhãn dưới từng mã: một mã thì canh giữa; hai mã thì chia đôi vùng in, mỗi mã giữa nửa của nó.
   * `image` không đẩy con trỏ xuống → tự đặt `y` ngay dưới phần thấp nhất.
   */
  private qrCodes(doc: PDFKit.PDFDocument, codes: { image: Buffer; label: string }[]) {
    const left = doc.page.margins.left;
    const column = (doc.page.width - left - doc.page.margins.right) / codes.length;
    const size = codes.length > 1 ? QR_SIZE.pair : QR_SIZE.single;
    const top = doc.y + 2;
    let bottom = top;
    codes.forEach((code, index) => {
      const x = left + column * index;
      doc.image(code.image, x + (column - size) / 2, top, { width: size });
      doc
        .font('Noto')
        .fontSize(codes.length > 1 ? 6.5 : 7)
        .text(code.label, x, top + size + 2, { width: column, align: 'center' });
      bottom = Math.max(bottom, doc.y);
    });
    doc.x = left;
    doc.y = bottom;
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

  /**
   * Đầu phiếu: logo + tên quán, chi nhánh, địa chỉ, SĐT.
   * - Logo dọc / vuông: logo bên trái, thông tin quán canh trái bên phải; hai khối canh giữa nhau theo chiều dọc.
   * - Logo ngang (rộng > 1,6 lần cao): logo trên cùng, chữ canh giữa bên dưới — đặt bên trái sẽ quá nhỏ.
   * - Không có logo / ảnh hỏng: chữ canh giữa.
   */
  private header(doc: PDFKit.PDFDocument, seller: ReceiptSeller, logo: Buffer | null | undefined, locale: ReceiptLocale) {
    const image = logo ? this.openImage(doc, logo) : null;
    if (image && image.width / image.height <= WIDE_LOGO_RATIO) {
      this.sideHeader(doc, seller, image, locale);
      return;
    }
    if (image) this.logo(doc, image);
    doc.font('NotoBold').fontSize(12).text(seller.name, { align: 'center' });
    doc.font('Noto').fontSize(8).text(branchLabel(seller.branchName, locale), { align: 'center' });
    if (seller.address) doc.text(seller.address, { align: 'center' });
    if (seller.phone) doc.text(`${receiptLabels(locale).phone}: ${seller.phone}`, { align: 'center' });
  }

  /** Logo bên trái, thông tin quán bên phải (xem `LOGO_SIDE`). */
  private sideHeader(doc: PDFKit.PDFDocument, seller: ReceiptSeller, image: PdfImage, locale: ReceiptLocale) {
    const left = doc.page.margins.left;
    const textX = left + LOGO_SIDE.width + LOGO_SIDE.gap;
    const textWidth = doc.page.width - doc.page.margins.right - textX;
    const lines = [
      { text: seller.name, font: 'NotoBold', size: 11 },
      { text: branchLabel(seller.branchName, locale), font: 'Noto', size: 8 },
      ...(seller.address ? [{ text: seller.address, font: 'Noto', size: 7 }] : []),
      ...(seller.phone ? [{ text: `${receiptLabels(locale).phone}: ${seller.phone}`, font: 'Noto', size: 7 }] : []),
    ].filter((line) => line.text);
    const lineGap = 1;
    const textHeight =
      lines.reduce(
        (sum, line) => sum + doc.font(line.font).fontSize(line.size).heightOfString(line.text, { width: textWidth }),
        0,
      ) +
      lineGap * Math.max(0, lines.length - 1);
    const scale = Math.min(LOGO_SIDE.width / image.width, LOGO_SIDE.height / image.height);
    const logoWidth = image.width * scale;
    const logoHeight = image.height * scale;
    const top = doc.y;
    const blockHeight = Math.max(logoHeight, textHeight);
    try {
      doc.image(image as unknown as Buffer, left + (LOGO_SIDE.width - logoWidth) / 2, top + (blockHeight - logoHeight) / 2, {
        width: logoWidth,
        height: logoHeight,
      });
    } catch {
      // ảnh hỏng: bỏ logo, phiếu vẫn in được
    }
    let y = top + (blockHeight - textHeight) / 2;
    for (const line of lines) {
      doc.font(line.font).fontSize(line.size).text(line.text, textX, y, { width: textWidth });
      y = doc.y + lineGap;
    }
    // `text(…, x, y)` dời con trỏ ngang sang cột chữ → trả về lề trái cho phần còn lại của phiếu
    doc.x = left;
    doc.y = top + blockHeight + 2;
  }

  /** Đọc ảnh logo (PNG/JPEG) để lấy kích thước; ảnh hỏng thì `null` để phiếu in không có logo. */
  private openImage(doc: PDFKit.PDFDocument, data: Buffer): PdfImage | null {
    try {
      const image = (doc as unknown as { openImage(src: Buffer): PdfImage }).openImage(data);
      return image.width > 0 && image.height > 0 ? image : null;
    } catch {
      return null;
    }
  }

  /** Vẽ logo ngang canh giữa trong khung cố định; ảnh hỏng thì bỏ qua để hoá đơn vẫn in được. */
  private logo(doc: PDFKit.PDFDocument, image: PdfImage) {
    const top = doc.y;
    try {
      doc.image(image as unknown as Buffer, doc.page.margins.left, top, {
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

  /**
   * Snapshot tuỳ chọn của dòng đơn → khung size + các dòng gạch đầu dòng, giống giỏ hàng của app: size (nhóm mã SIZE)
   * thành "Kích cỡ M"; tuỳ chọn khác kèm tên nhóm "Đường: Ít"; topping "Thêm Pudding ×2" xếp sau cùng.
   */
  private lineOptions(value: unknown, t: ReceiptLabels): { size?: string; lines: string[] } {
    if (!Array.isArray(value)) return { lines: [] };
    const snapshots = value.filter((x): x is OptionSnapshot => Boolean(x) && typeof x === 'object' && 'name' in x);
    const isExtra = (o: OptionSnapshot) => o.kind === 'EXTRA' || String(o.groupCode ?? '').toUpperCase() === 'EXTRA';
    const isSize = (o: OptionSnapshot) => !isExtra(o) && String(o.groupCode ?? '').toLowerCase() === 'size';
    const size = snapshots.find(isSize);
    const qty = (o: OptionSnapshot) => Number(o.quantity ?? 1);
    return {
      size: size ? [size.groupName, size.name].filter(Boolean).join(' ') : undefined,
      lines: [
        ...snapshots
          .filter((o) => !isExtra(o) && !isSize(o))
          .map((o) => (o.groupName ? `${o.groupName}: ${o.name}` : String(o.name))),
        ...snapshots.filter(isExtra).map((o) => `${t.extra} ${o.name}${qty(o) > 1 ? ` ×${qty(o)}` : ''}`),
      ],
    };
  }
}
