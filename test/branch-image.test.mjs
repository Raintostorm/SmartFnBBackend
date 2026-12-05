import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const uploadRoot = await mkdtemp(join(tmpdir(), 'branch-image-'));
process.env.UPLOAD_DIR = uploadRoot;

const { branchImageExtension, BRANCH_IMAGE_MAX_BYTES } = await import(
  '../dist/modules/branches/branch-image.js'
);
const { BranchesService } = await import('../dist/modules/branches/branches.service.js');
const { AppRole } = await import('../dist/modules/auth/app-role.enum.js');

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32),
]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.alloc(4),
  Buffer.from('WEBP', 'ascii'),
  Buffer.alloc(32),
]);
const file = (buffer, mimetype) => ({ buffer, mimetype, size: buffer.length });
const owner = { sub: 'owner-1', role: AppRole.OWNER };
const localFile = (url) => join(uploadRoot, url.replace(/^\/uploads\//, ''));

function makeService(initialImageUrl = null) {
  const state = { imageUrl: initialImageUrl, exists: true };
  const prisma = {
    branch: {
      findFirst: async () => (state.exists ? { imageUrl: state.imageUrl } : null),
      update: async ({ data }) => {
        state.imageUrl = data.imageUrl;
        return { id: 'branch-1', imageUrl: state.imageUrl };
      },
    },
  };
  const branchAccess = { assertCanManageBranch: async () => undefined };
  return { state, service: new BranchesService(prisma, branchAccess, {}) };
}

describe('branch image validation', () => {
  it('accepts JPEG, PNG and WebP by magic bytes', () => {
    assert.equal(branchImageExtension(file(JPEG, 'image/jpeg')), 'jpg');
    assert.equal(branchImageExtension(file(PNG, 'image/png')), 'png');
    assert.equal(branchImageExtension(file(WEBP, 'image/webp')), 'webp');
  });

  it('rejects missing files, spoofed MIME types and oversized files', () => {
    assert.throws(() => branchImageExtension(undefined), /image file is required/);
    assert.throws(() => branchImageExtension(file(PNG, 'image/jpeg')), /valid JPEG, PNG, or WebP/);
    assert.throws(() => branchImageExtension(file(Buffer.from('<svg/>'), 'image/svg+xml')), /valid JPEG/);
    const big = Buffer.concat([JPEG, Buffer.alloc(BRANCH_IMAGE_MAX_BYTES)]);
    assert.throws(() => branchImageExtension(file(big, 'image/jpeg')), /5 MB/);
  });
});

describe('branch image upload and removal', () => {
  after(() => rm(uploadRoot, { recursive: true, force: true }));

  it('stores the file under /uploads/branches and saves its URL', async () => {
    const { service, state } = makeService();
    await service.uploadBranchImage('branch-1', file(JPEG, 'image/jpeg'), owner);
    assert.match(state.imageUrl, /^\/uploads\/branches\/branch-1-[0-9a-f-]+\.jpg$/);
    assert.ok(existsSync(localFile(state.imageUrl)));
  });

  it('replacing removes the previous uploaded file but keeps the new one', async () => {
    const { service, state } = makeService();
    await service.uploadBranchImage('branch-1', file(JPEG, 'image/jpeg'), owner);
    const first = state.imageUrl;
    await service.uploadBranchImage('branch-1', file(PNG, 'image/png'), owner);
    assert.notEqual(state.imageUrl, first);
    assert.ok(!existsSync(localFile(first)));
    assert.ok(existsSync(localFile(state.imageUrl)));
  });

  it('removing clears the URL and deletes the uploaded file; external URLs are left alone', async () => {
    const { service, state } = makeService();
    await service.uploadBranchImage('branch-1', file(WEBP, 'image/webp'), owner);
    const url = state.imageUrl;
    await service.removeBranchImage('branch-1', owner);
    assert.equal(state.imageUrl, null);
    assert.ok(!existsSync(localFile(url)));

    const external = makeService('https://cdn.example.com/shop.jpg');
    await external.service.removeBranchImage('branch-1', owner);
    assert.equal(external.state.imageUrl, null);
  });

  it('returns 404 for a missing branch and writes nothing for a bad file', async () => {
    const missing = makeService();
    missing.state.exists = false;
    await assert.rejects(
      missing.service.uploadBranchImage('branch-1', file(JPEG, 'image/jpeg'), owner),
      /Branch not found/,
    );
    await assert.rejects(missing.service.removeBranchImage('branch-1', owner), /Branch not found/);

    const bad = makeService();
    await assert.rejects(
      bad.service.uploadBranchImage('branch-1', file(Buffer.from('nope'), 'image/png'), owner),
      /valid JPEG, PNG, or WebP/,
    );
    assert.equal(bad.state.imageUrl, null);
  });
});
