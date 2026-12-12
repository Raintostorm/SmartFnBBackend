import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

@Injectable()
export class ReceiptStorageService {
  private readonly provider: 'local' | 's3';
  private readonly bucket: string;
  private readonly localRoot: string;
  private readonly s3: S3Client | null;
  private privateS3?: S3Client;

  constructor(private readonly config: ConfigService) {
    const enabled = config.get<boolean>('RECEIPT_PDF_ENABLED', true);
    this.provider = config.get<'local' | 's3'>('RECEIPT_STORAGE_PROVIDER', 'local');
    this.bucket = config.get<string>('RECEIPT_STORAGE_BUCKET', '');
    this.localRoot = resolve(
      process.cwd(),
      config.get<string>('RECEIPT_STORAGE_LOCAL_DIR', 'uploads/receipts'),
    );
    this.s3 =
      enabled && this.provider === 's3'
        ? new S3Client({
            region: config.get<string>('RECEIPT_STORAGE_REGION', 'auto'),
            endpoint: config.get<string>('RECEIPT_STORAGE_ENDPOINT') || undefined,
            forcePathStyle: Boolean(config.get<string>('RECEIPT_STORAGE_ENDPOINT')),
            credentials: {
              accessKeyId: config.getOrThrow<string>('RECEIPT_STORAGE_ACCESS_KEY_ID'),
              secretAccessKey: config.getOrThrow<string>('RECEIPT_STORAGE_SECRET_ACCESS_KEY'),
            },
          })
        : null;
  }

  async put(key: string, data: Buffer): Promise<void> {
    if (this.s3) {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: data,
          ContentType: 'application/pdf',
          CacheControl: 'private, max-age=31536000, immutable',
        }),
      );
      return;
    }
    const path = this.localPath(key);
    await mkdir(dirname(path), { recursive: true });
    // The key includes a content checksum, so concurrent generators write the
    // same immutable bytes. Overwriting avoids turning a harmless race into a
    // failed receipt document on local storage.
    await writeFile(path, data);
  }

  /** Local storage serves files through `localDownloadPath`; S3/R2 returns a 10-minute signed URL. */
  async access(key: string, orderId: string, localDownloadPath = `/api/v1/cashier/orders/${orderId}/receipt-document/download`) {
    if (!this.s3) {
      return {
        downloadUrl: localDownloadPath,
        expiresAt: null,
      };
    }
    const expiresIn = 10 * 60;
    return {
      downloadUrl: await getSignedUrl(
        this.s3,
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        { expiresIn },
      ),
      expiresAt: new Date(Date.now() + expiresIn * 1000),
    };
  }

  async read(key: string): Promise<Buffer> {
    if (!this.s3) {
      try {
        return await readFile(this.localPath(key));
      } catch {
        throw new NotFoundException('Receipt PDF file was not found');
      }
    }
    const result = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!result.Body) throw new NotFoundException('Receipt PDF file was not found');
    return Buffer.from(await result.Body.transformToByteArray());
  }

  /**
   * Private files that are not receipts (registration evidence). The caller owns the key prefix; keys are random,
   * never user-supplied. Object storage is used whenever RECEIPT_STORAGE_PROVIDER=s3, even if receipt PDFs are disabled.
   */
  get usesObjectStorage(): boolean {
    return this.provider === 's3';
  }

  private objectClient(): S3Client | null {
    if (this.provider !== 's3') return null;
    this.privateS3 ??=
      this.s3 ??
      new S3Client({
        region: this.config.get<string>('RECEIPT_STORAGE_REGION', 'auto'),
        endpoint: this.config.get<string>('RECEIPT_STORAGE_ENDPOINT') || undefined,
        forcePathStyle: Boolean(this.config.get<string>('RECEIPT_STORAGE_ENDPOINT')),
        credentials: {
          accessKeyId: this.config.getOrThrow<string>('RECEIPT_STORAGE_ACCESS_KEY_ID'),
          secretAccessKey: this.config.getOrThrow<string>('RECEIPT_STORAGE_SECRET_ACCESS_KEY'),
        },
      });
    return this.privateS3;
  }

  async putPrivate(key: string, data: Buffer, contentType: string): Promise<void> {
    const client = this.objectClient();
    if (client) {
      await client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: contentType, CacheControl: 'private, no-store' }));
      return;
    }
    const path = this.localPath(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data, { flag: 'wx' });
  }

  async readPrivate(key: string): Promise<Buffer> {
    const client = this.objectClient();
    if (!client) {
      try {
        return await readFile(this.localPath(key));
      } catch {
        throw new NotFoundException('File was not found');
      }
    }
    const result = await client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!result.Body) throw new NotFoundException('File was not found');
    return Buffer.from(await result.Body.transformToByteArray());
  }

  async deletePrivate(key: string): Promise<void> {
    const client = this.objectClient();
    if (client) {
      await client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
      return;
    }
    await rm(this.localPath(key), { force: true });
  }

  /** Short-lived signed URL for object storage; null for local storage (the caller then signs its own route). */
  async signedPrivateUrl(key: string, expiresInSeconds: number, contentType: string): Promise<string | null> {
    const client = this.objectClient();
    if (!client) return null;
    return getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key, ResponseContentType: contentType, ResponseContentDisposition: 'inline', ResponseCacheControl: 'private, no-store' }),
      { expiresIn: expiresInSeconds },
    );
  }

  private localPath(key: string) {
    const path = resolve(this.localRoot, key);
    // Separator-agnostic containment check (the old '/'-suffix test rejected every key on Windows).
    const inside = relative(this.localRoot, path);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new NotFoundException('Invalid receipt key');
    return path;
  }
}
