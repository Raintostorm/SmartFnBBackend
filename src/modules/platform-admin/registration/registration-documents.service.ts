import { BadRequestException, GoneException, Injectable, Logger, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../../../database/prisma.service.js';
import { ReceiptStorageService } from '../../receipt-documents/receipt-storage.service.js';
import {
  DOCUMENT_RETENTION_MS,
  DOCUMENT_TYPES,
  LOCAL_DOCUMENT_ROUTE,
  MAX_DOCUMENT_BYTES,
  SIGNED_LINK_TTL_SECONDS,
  apiError,
  type RegistrationDocumentTypeName,
} from './registration-rules.js';

/** The slice of a multer file this service needs (no `@types/multer` in the project). */
export interface UploadedFileLike {
  fieldname?: string;
  originalname?: string;
  mimetype?: string;
  size: number;
  buffer: Buffer;
}

export interface PreparedDocument {
  type: RegistrationDocumentTypeName;
  data: Buffer;
  mimeType: 'image/jpeg' | 'image/png' | 'application/pdf';
  extension: 'jpg' | 'png' | 'pdf';
  checksum: string;
}

export interface StoredDocument extends PreparedDocument {
  storageKey: string;
}

const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_IMAGE_SIDE = 12_000;
/** PDF features that run code or carry other files. Not a full sanitiser: PDFs are only ever opened by staff through a signed link. */
const PDF_FORBIDDEN = ['/JavaScript', '/JS', '/Launch', '/EmbeddedFile', '/RichMedia'];

export function detectKind(buffer: Buffer): 'jpeg' | 'png' | 'pdf' | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  return null;
}

@Injectable()
export class RegistrationDocumentsService {
  private readonly logger = new Logger(RegistrationDocumentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ReceiptStorageService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Validates one upload: size, real format by magic bytes (file extension and declared MIME are ignored) and,
   * for images, a decode + re-encode that drops EXIF and any trailing payload.
   */
  async prepare(type: RegistrationDocumentTypeName, file: UploadedFileLike): Promise<PreparedDocument> {
    const bad = (code: string, message: string) => new BadRequestException(apiError(code, message, { documentType: type }));
    if (!file?.buffer || file.size <= 0 || file.buffer.length === 0) throw bad('DOCUMENT_EMPTY', 'File minh chứng đang trống.');
    if (file.size > MAX_DOCUMENT_BYTES || file.buffer.length > MAX_DOCUMENT_BYTES) {
      throw new PayloadTooLargeException(apiError('DOCUMENT_TOO_LARGE', 'Mỗi file minh chứng tối đa 5MB.', { documentType: type }));
    }
    const kind = detectKind(file.buffer);
    if (!kind) throw bad('DOCUMENT_FORMAT', 'Chỉ nhận ảnh JPG, PNG hoặc PDF.');
    if (kind === 'pdf') {
      const text = file.buffer.toString('latin1');
      if (!text.slice(-2048).includes('%%EOF') || PDF_FORBIDDEN.some((token) => text.includes(token))) {
        throw bad('DOCUMENT_UNSAFE', 'File PDF không hợp lệ hoặc chứa nội dung không được phép.');
      }
      return { type, data: file.buffer, mimeType: 'application/pdf', extension: 'pdf', checksum: this.checksum(file.buffer) };
    }
    let data: Buffer;
    try {
      const image = await loadImage(file.buffer);
      if (image.width < 1 || image.height < 1 || image.width > MAX_IMAGE_SIDE || image.height > MAX_IMAGE_SIDE || image.width * image.height > MAX_IMAGE_PIXELS) {
        throw bad('DOCUMENT_DIMENSIONS', 'Kích thước ảnh không hợp lệ.');
      }
      const canvas = createCanvas(image.width, image.height);
      const context = canvas.getContext('2d');
      if (kind === 'jpeg') {
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, image.width, image.height);
      }
      context.drawImage(image, 0, 0);
      data = kind === 'jpeg' ? await canvas.encode('jpeg', 90) : await canvas.encode('png');
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw bad('DOCUMENT_FORMAT', 'Không đọc được file ảnh. Vui lòng chọn file khác.');
    }
    return kind === 'jpeg'
      ? { type, data, mimeType: 'image/jpeg', extension: 'jpg', checksum: this.checksum(data) }
      : { type, data, mimeType: 'image/png', extension: 'png', checksum: this.checksum(data) };
  }

  /** Reads the three evidence fields from a multipart upload. Missing or unexpected fields are reported by type. */
  pickFiles(files: Record<string, UploadedFileLike[] | undefined> | undefined, required: readonly RegistrationDocumentTypeName[]): Map<RegistrationDocumentTypeName, UploadedFileLike> {
    const picked = new Map<RegistrationDocumentTypeName, UploadedFileLike>();
    for (const type of DOCUMENT_TYPES) {
      const file = files?.[type]?.[0];
      if (file) picked.set(type, file);
    }
    const missing = required.filter((type) => !picked.has(type));
    if (missing.length) throw new BadRequestException(apiError('DOCUMENT_MISSING', 'Thiếu file minh chứng bắt buộc.', { missing }));
    const unexpected = [...picked.keys()].filter((type) => !required.includes(type));
    if (unexpected.length) throw new BadRequestException(apiError('DOCUMENT_NOT_REQUESTED', 'Chỉ được nộp đúng loại minh chứng được yêu cầu.', { unexpected }));
    return picked;
  }

  async prepareAll(files: Map<RegistrationDocumentTypeName, UploadedFileLike>): Promise<PreparedDocument[]> {
    const out: PreparedDocument[] = [];
    for (const [type, file] of files) out.push(await this.prepare(type, file));
    return out;
  }

  /** Writes files to private storage under random keys (no original file name anywhere). */
  async store(documents: PreparedDocument[]): Promise<StoredDocument[]> {
    const stored: StoredDocument[] = [];
    try {
      for (const document of documents) {
        const storageKey = `registration-documents/${randomBytes(24).toString('hex')}.${document.extension}`;
        await this.storage.putPrivate(storageKey, document.data, document.mimeType);
        stored.push({ ...document, storageKey });
      }
    } catch (error) {
      await this.discard(stored);
      throw error;
    }
    return stored;
  }

  async discard(stored: Array<{ storageKey: string }>): Promise<void> {
    for (const file of stored) await this.storage.deletePrivate(file.storageKey).catch(() => undefined);
  }

  /** Metadata of the current (not superseded) documents. Never contains a file URL. */
  async listCurrent(applicationId: string) {
    const rows = await this.prisma.registrationDocument.findMany({
      where: { applicationId, supersededAt: null },
      orderBy: { type: 'asc' },
      select: { id: true, type: true, version: true, mimeType: true, sizeBytes: true, uploadedAt: true, deletedAt: true },
    });
    return rows.map((row) => ({ ...row, deleted: row.deletedAt !== null }));
  }

  /**
   * Staff only (the controller enforces the role). Writes the DOCUMENT_VIEWED audit row first, then returns a link
   * that expires within five minutes.
   */
  async createViewLink(applicationId: string, documentId: string, actorUserId: string) {
    const document = await this.prisma.registrationDocument.findFirst({ where: { id: documentId, applicationId } });
    if (!document) throw new NotFoundException(apiError('DOCUMENT_NOT_FOUND', 'Không tìm thấy minh chứng.'));
    if (document.deletedAt) throw new GoneException(apiError('DOCUMENT_DELETED', 'Minh chứng đã bị xoá theo thời hạn lưu trữ.'));
    await this.prisma.platformSupportAction.create({
      data: {
        actorUserId,
        actorType: 'USER',
        applicationId,
        action: 'DOCUMENT_VIEWED',
        note: 'Xem minh chứng hồ sơ đăng ký',
        details: { documentId: document.id, type: document.type, version: document.version, superseded: document.supersededAt !== null },
      },
    });
    const expiresAt = new Date(Date.now() + SIGNED_LINK_TTL_SECONDS * 1000);
    const remote = await this.storage.signedPrivateUrl(document.storageKey, SIGNED_LINK_TTL_SECONDS, document.mimeType);
    const url = remote ?? this.localSignedPath(document.id, Math.floor(expiresAt.getTime() / 1000));
    return { url, expiresAt, mimeType: document.mimeType, local: remote === null };
  }

  localSignedPath(documentId: string, expiresAtSeconds: number): string {
    const prefix = this.config.get<string>('API_PREFIX', 'api/v1').replace(/^\/+|\/+$/g, '');
    return `/${prefix}/${LOCAL_DOCUMENT_ROUTE}/${documentId}?exp=${expiresAtSeconds}&sig=${this.sign(documentId, expiresAtSeconds)}`;
  }

  /** Validates a locally signed link and returns the file. */
  async readSigned(documentId: string, expiresAtSeconds: number, signature: string) {
    const now = Math.floor(Date.now() / 1000);
    const expected = Buffer.from(this.sign(documentId, expiresAtSeconds), 'hex');
    const actual = Buffer.from(/^[0-9a-f]{64}$/.test(signature) ? signature : '0'.repeat(64), 'hex');
    if (
      !Number.isInteger(expiresAtSeconds) ||
      expiresAtSeconds <= now ||
      expiresAtSeconds - now > SIGNED_LINK_TTL_SECONDS + 5 ||
      expected.length !== actual.length ||
      !timingSafeEqual(expected, actual)
    ) {
      throw new NotFoundException(apiError('LINK_INVALID', 'Liên kết không hợp lệ hoặc đã hết hạn.'));
    }
    const document = await this.prisma.registrationDocument.findUnique({ where: { id: documentId } });
    if (!document || document.deletedAt) throw new NotFoundException(apiError('LINK_INVALID', 'Liên kết không hợp lệ hoặc đã hết hạn.'));
    return { data: await this.storage.readPrivate(document.storageKey), mimeType: document.mimeType };
  }

  private sign(documentId: string, expiresAtSeconds: number): string {
    return createHmac('sha256', this.config.getOrThrow<string>('JWT_REFRESH_SECRET')).update(`registration-doc:${documentId}:${expiresAtSeconds}`).digest('hex');
  }

  private checksum(data: Buffer): string {
    return createHash('sha256').update(data).digest('hex');
  }

  /** Maintenance: files of applications closed more than 30 days ago are deleted; the metadata row stays with deletedAt set. */
  async deleteExpiredFiles(batchSize = 100): Promise<number> {
    const cutoff = new Date(Date.now() - DOCUMENT_RETENTION_MS);
    const rows = await this.prisma.registrationDocument.findMany({
      where: {
        deletedAt: null,
        application: { status: { in: ['REJECTED', 'CANCELLED', 'EXPIRED', 'ACTIVATED'] }, closedAt: { lte: cutoff } },
      },
      select: { id: true, storageKey: true },
      take: batchSize,
    });
    let deleted = 0;
    for (const row of rows) {
      try {
        await this.storage.deletePrivate(row.storageKey);
        await this.prisma.registrationDocument.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
        deleted += 1;
      } catch (error) {
        this.logger.warn(`Could not delete registration document ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return deleted;
  }
}
