import { readFile } from 'node:fs/promises';
import { readAsset } from '../assets/asset-storage.js';

/** Logo lớn hơn mức này không đáng để kéo về chỉ để in lên giấy nhiệt 58mm. */
const MAX_LOGO_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 5_000;

const isPng = (data: Buffer) =>
  data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const isJpeg = (data: Buffer) => data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;

/** Logo mặc định của nền tảng, đóng gói trong <app root>/assets/invoice (Dockerfile chép cả thư mục assets/). */
const DEFAULT_LOGO = new URL('../../../assets/invoice/logo.png', import.meta.url);
let defaultLogo: Promise<Buffer | null> | undefined;

/** Đọc logo mặc định một lần rồi giữ lại; thiếu tệp thì hoá đơn không có logo thay vì lỗi. */
export function loadDefaultReceiptLogo(): Promise<Buffer | null> {
  defaultLogo ??= readFile(DEFAULT_LOGO).then(
    (data) => (isPng(data) || isJpeg(data) ? data : null),
    () => null,
  );
  return defaultLogo;
}

/**
 * Tải logo để vẽ lên đầu hoá đơn PDF. Chuỗi chưa đặt logo riêng (nhận diện mặc định) → logo mặc định của nền tảng.
 * `logoUrl` là ảnh đã tải lên (`/uploads/branding/...`, đọc thẳng từ kho lưu trữ) hoặc URL https do Owner nhập. PDFKit chỉ
 * vẽ được PNG/JPEG; logo riêng hỏng, quá lớn hay lỗi mạng thì trả `null` (không thay bằng logo nền tảng để khỏi in nhầm
 * nhận diện) và hoá đơn vẫn in được, chỉ không có logo.
 */
export async function loadReceiptLogo(logoUrl: string | null | undefined): Promise<Buffer | null> {
  if (!logoUrl) return loadDefaultReceiptLogo();
  try {
    let data: Buffer;
    if (logoUrl.startsWith('/uploads/')) {
      data = (await readAsset(logoUrl.slice('/uploads/'.length))).data;
    } else if (logoUrl.startsWith('https://')) {
      const response = await fetch(logoUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) return null;
      const declared = Number(response.headers.get('content-length') ?? 0);
      if (declared > MAX_LOGO_BYTES) return null;
      data = Buffer.from(await response.arrayBuffer());
    } else {
      return null;
    }
    if (data.length > MAX_LOGO_BYTES) return null;
    return isPng(data) || isJpeg(data) ? data : null;
  } catch {
    return null;
  }
}
