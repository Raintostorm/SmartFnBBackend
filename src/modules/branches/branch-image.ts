import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { deleteAsset, putAsset } from '../assets/asset-storage.js';

export const BRANCH_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const BRANCH_IMAGE_PUBLIC_PREFIX = '/uploads/branches';

export type BranchImageFile = { buffer: Buffer; mimetype: string; size: number };

/** Validates size and magic bytes (the declared MIME type alone is not trusted). */
export function branchImageExtension(file: BranchImageFile | undefined): 'jpg' | 'png' | 'webp' {
  if (!file?.buffer?.length) throw new BadRequestException('An image file is required');
  if (file.size > BRANCH_IMAGE_MAX_BYTES || file.buffer.length > BRANCH_IMAGE_MAX_BYTES)
    throw new BadRequestException('Branch image must not exceed 5 MB');
  const b = file.buffer;
  if (file.mimetype === 'image/jpeg' && b.length >= 3 && b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (
    file.mimetype === 'image/png' &&
    b.length >= 8 &&
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'png';
  if (
    file.mimetype === 'image/webp' &&
    b.length >= 12 &&
    b.subarray(0, 4).toString('ascii') === 'RIFF' &&
    b.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'webp';
  throw new BadRequestException('Branch image must be a valid JPEG, PNG, or WebP file');
}

/** Removes a previously uploaded branch image; external URLs and unexpected paths are never touched. */
export async function removeBranchImageFile(url: string | null | undefined): Promise<void> {
  if (!url?.startsWith(`${BRANCH_IMAGE_PUBLIC_PREFIX}/`)) return;
  const name = url.slice(BRANCH_IMAGE_PUBLIC_PREFIX.length + 1);
  if (name && basename(name) === name) await deleteAsset(`branches/${name}`).catch(() => undefined);
}

/**
 * Stores a validated image, persists its public URL, then removes the previous uploaded file.
 * The new file is rolled back if persisting fails.
 */
export async function replaceBranchImage<T>(
  branchId: string,
  file: BranchImageFile | undefined,
  previousUrl: string | null,
  persist: (imageUrl: string) => Promise<T>,
): Promise<T> {
  const ext = branchImageExtension(file);
  const fileName = `${branchId}-${randomUUID()}.${ext}`;
  const key = `branches/${fileName}`;
  await putAsset(key, file!.buffer);
  let saved: T;
  try {
    saved = await persist(`${BRANCH_IMAGE_PUBLIC_PREFIX}/${fileName}`);
  } catch (error) {
    await deleteAsset(key).catch(() => undefined);
    throw error;
  }
  await removeBranchImageFile(previousUrl);
  return saved;
}
