import { readAsset } from '../assets/asset-storage.js';

/** Logo lớn hơn mức này không đáng để kéo về chỉ để in lên giấy nhiệt 58mm. */
const MAX_LOGO_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 5_000;

const isPng = (data: Buffer) =>
  data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const isJpeg = (data: Buffer) => data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;

/**
 * Tải logo của chuỗi để vẽ lên đầu hoá đơn PDF. `logoUrl` là ảnh đã tải lên (`/uploads/branding/...`, đọc thẳng từ kho
 * lưu trữ) hoặc URL https do Owner nhập. PDFKit chỉ vẽ được PNG/JPEG; ảnh khác, ảnh quá lớn hay lỗi mạng đều trả `null`
 * để hoá đơn vẫn in được, chỉ không có logo.
 */
export async function loadReceiptLogo(logoUrl: string | null | undefined): Promise<Buffer | null> {
  if (!logoUrl) return null;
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
