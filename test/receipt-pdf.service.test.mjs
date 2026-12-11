import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ReceiptPdfService, wifiQrPayload } from '../dist/modules/receipt-documents/receipt-pdf.service.js';
import { ReceiptRasterService } from '../dist/modules/receipt-documents/receipt-raster.service.js';
import { loadReceiptLogo } from '../dist/modules/receipt-documents/receipt-logo.js';
import QRCode from 'qrcode';

const money = (value) => ({ toString: () => String(value) });
const require = createRequire(import.meta.url);
const fontkit = createRequire(require.resolve('pdfkit'))('fontkit');

describe('Cashier archived receipt PDF', () => {
  it('embeds complete regular and bold fonts with Latin, Vietnamese, digits, and đồng glyphs', () => {
    for (const weight of ['Regular', 'Bold']) {
      const path = fileURLToPath(
        new URL(`../assets/fonts/HarmonyOS_Sans_${weight}.ttf`, import.meta.url),
      );
      const font = fontkit.openSync(path);
      for (const character of 'Smart FnB Cà phê Trà sữa 123.000 ₫ Độ') {
        assert.ok(
          font.hasGlyphForCodePoint(character.codePointAt(0)),
          `${weight}: missing ${character}`,
        );
      }
    }
  });

  it('renders a non-empty PDF with Vietnamese receipt data, wifi and review QR', async () => {
    const result = await new ReceiptPdfService().render(sampleReceipt());

    assert.equal(result.subarray(0, 4).toString(), '%PDF');
    assert.ok(result.length > 5_000);
  });

  it('renders the same receipt with English labels when asked, as a different PDF', async () => {
    const service = new ReceiptPdfService();
    const [vi, en] = await Promise.all([service.render(sampleReceipt()), service.render({ ...sampleReceipt(), locale: 'en' })]);
    assert.equal(en.subarray(0, 4).toString(), '%PDF');
    assert.notDeepEqual(en, vi);
  });

  it('renders a receipt without table number or any custom footer', async () => {
    const result = await new ReceiptPdfService().render({
      ...sampleReceipt(),
      tableNumber: null,
      footer: { wifiName: null, wifiPassword: null, reviewUrl: null, note: null },
    });

    assert.equal(result.subarray(0, 4).toString(), '%PDF');
  });

  it('draws the shop logo above the shop name and makes the printed slip taller', async () => {
    const logo = await QRCode.toBuffer('logo', { margin: 1 });
    const pdf = new ReceiptPdfService();
    const raster = new ReceiptRasterService();
    const without = await raster.render(await pdf.render(sampleReceipt()));
    const withLogo = await raster.render(await pdf.render({ ...sampleReceipt(), logo }));

    assert.ok(withLogo.readUInt32BE(20) > without.readUInt32BE(20), 'logo should add height');
  });

  it('prints the cashier station line only when the payment has a station', async () => {
    const pdf = new ReceiptPdfService();
    const raster = new ReceiptRasterService();
    const without = await raster.render(await pdf.render({ ...sampleReceipt(), station: null }));
    const withStation = await raster.render(await pdf.render(sampleReceipt()));

    assert.ok(withStation.readUInt32BE(20) > without.readUInt32BE(20), 'station line should add height');
  });

  it('skips a logo PDFKit cannot draw instead of failing the receipt', async () => {
    const result = await new ReceiptPdfService().render({
      ...sampleReceipt(),
      logo: Buffer.from('not an image'),
    });

    assert.equal(result.subarray(0, 4).toString(), '%PDF');
  });

  it('uses the bundled default logo when the chain has no logo of its own', async () => {
    const logo = await loadReceiptLogo(null);

    assert.ok(logo, 'assets/invoice/logo.png should be bundled');
    assert.deepEqual([...logo.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(await loadReceiptLogo(undefined), logo);
  });

  it('loads only uploaded or https logos and ignores anything else', async () => {
    assert.equal(await loadReceiptLogo('http://example.com/logo.png'), null);
    assert.equal(await loadReceiptLogo('/uploads/branding/missing.png'), null);
    assert.equal(await loadReceiptLogo('/uploads/../secret.png'), null);
  });

  it('rasterizes the stored PDF into a 768px PNG with the blank page tail trimmed', async () => {
    const pdf = await new ReceiptPdfService().render(sampleReceipt());
    const png = await new ReceiptRasterService().render(pdf);

    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    assert.equal(width, 768);
    // PDF cao cố định 800pt (≈ 3746px ở 768px rộng); phần trống cuối trang phải được cắt và không có khoảng trắng lớn quanh mã QR.
    assert.ok(height > 400 && height < 2200, `unexpected trimmed height ${height}`);
    assert.ok(png.length > 5_000);
  });

  it('builds a standard Wi-Fi QR payload with security type and escaped special characters', () => {
    assert.equal(wifiQrPayload('Quan_Guest', 'matkhau123'), 'WIFI:T:WPA;S:Quan_Guest;P:matkhau123;;');
    assert.equal(wifiQrPayload(' Cà phê ', null), 'WIFI:T:nopass;S:Cà phê;;');
    assert.equal(wifiQrPayload('A;B', 'p:a,s"s\\'), 'WIFI:T:WPA;S:A\\;B;P:p\\:a\\,s\\"s\\\\;;');
    assert.equal(wifiQrPayload(null, 'matkhau123'), null);
    assert.equal(wifiQrPayload('   ', 'matkhau123'), null);
  });

  it('places the Wi-Fi and review QR codes side by side so the slip does not grow', async () => {
    const pdf = new ReceiptPdfService();
    const raster = new ReceiptRasterService();
    const height = async (footer) =>
      (await raster.render(await pdf.render({ ...sampleReceipt(), footer: { ...sampleReceipt().footer, ...footer } }))).readUInt32BE(20);
    const both = await height({});
    const reviewOnly = await height({ wifiName: null, wifiPassword: null });

    // hai mã cạnh nhau thấp hơn một mã đơn (62pt so với 70pt), chỉ thêm khối chữ WIFI → không cao hơn hai mã xếp chồng
    assert.ok(both - reviewOnly < 70 * (768 / 164), `wifi QR should not stack: ${both} vs ${reviewOnly}`);
  });
});

function sampleReceipt() {
  return {
    orderCode: 'CTR-001',
    tableNumber: 12,
    paidAt: new Date('2026-10-16T01:00:00.000Z'),
    currency: 'VND',
    seller: {
      name: 'Cà phê Thử Nghiệm',
      branchName: 'Chi nhánh Quận 1',
      address: '1 Nguyễn Huệ, TP.HCM',
      phone: '0900000000',
    },
    station: 'Quầy 1',
    cashier: 'Thu Ngân',
    items: [
      {
        itemName: 'Trà sữa',
        quantity: 2,
        unitPrice: money(30000),
        selectedOptions: [{ name: 'Trân châu' }],
        specialInstructions: 'Ít đá',
      },
    ],
    totalAmount: money(60000),
    payment: { method: 'CASH', tenderedAmount: money(100000), changeAmount: money(40000) },
    footer: {
      wifiName: 'Cà phê Thử Nghiệm',
      wifiPassword: 'matkhau123',
      reviewUrl: 'https://g.page/r/CTestReviewLink/review',
      note: 'Hẹn gặp lại quý khách!',
    },
  };
}
