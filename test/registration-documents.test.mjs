import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { RegistrationDocumentsService } from '../dist/modules/platform-admin/registration/registration-documents.service.js';
import { fakeConfig, table } from './helpers/registration-fakes.mjs';

function setup({ s3Url = null } = {}) {
  const files = new Map();
  const storage = {
    putPrivate: async (key, data, type) => { files.set(key, { data, type }); },
    readPrivate: async (key) => files.get(key).data,
    deletePrivate: async (key) => { files.delete(key); },
    signedPrivateUrl: async () => s3Url,
  };
  const registrationDocument = table();
  const platformSupportAction = table();
  const prisma = { registrationDocument, platformSupportAction };
  return { service: new RegistrationDocumentsService(prisma, storage, fakeConfig()), files, registrationDocument, platformSupportAction };
}
const png = async () => createCanvas(8, 8).encode('png');
const jpeg = async () => createCanvas(8, 8).encode('jpeg', 80);
const upload = (buffer) => ({ buffer, size: buffer.length, originalname: 'cccd.jpg', mimetype: 'image/jpeg' });
const code = (error) => error.getResponse().code;

describe('registration evidence validation', () => {
  it('trusts magic bytes, not the file name or declared type', async () => {
    const { service } = setup();
    await assert.rejects(() => service.prepare('ID_FRONT', upload(Buffer.from('<html><script>alert(1)</script></html>'))), (e) => code(e) === 'DOCUMENT_FORMAT');
    await assert.rejects(() => service.prepare('ID_FRONT', upload(Buffer.from('MZ\x90\x00 fake exe'))), (e) => code(e) === 'DOCUMENT_FORMAT');
    const ok = await service.prepare('ID_FRONT', upload(await png())); // sent as "cccd.jpg / image/jpeg" but really a PNG
    assert.equal(ok.mimeType, 'image/png');
    assert.equal(ok.extension, 'png');
  });

  it('rejects files over 5MB and empty files', async () => {
    const { service } = setup();
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(5 * 1024 * 1024)]);
    await assert.rejects(() => service.prepare('BUSINESS_CERT', upload(big)), (e) => e.getStatus() === 413 && code(e) === 'DOCUMENT_TOO_LARGE');
    await assert.rejects(() => service.prepare('BUSINESS_CERT', upload(Buffer.alloc(0))), (e) => code(e) === 'DOCUMENT_EMPTY');
  });

  it('re-encodes images, so bytes appended after the image are dropped', async () => {
    const { service } = setup();
    for (const [make, mime] of [[png, 'image/png'], [jpeg, 'image/jpeg']]) {
      const clean = await make();
      const dirty = Buffer.concat([clean, Buffer.from('SECRET-TRAILER-PAYLOAD')]);
      const out = await service.prepare('ID_BACK', upload(dirty));
      assert.equal(out.mimeType, mime);
      assert.equal(out.data.includes(Buffer.from('SECRET-TRAILER-PAYLOAD')), false);
    }
  });

  it('rejects a corrupt image that only has the right first bytes', async () => {
    const { service } = setup();
    await assert.rejects(() => service.prepare('ID_BACK', upload(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]))), (e) => code(e) === 'DOCUMENT_FORMAT');
  });

  it('accepts a plain PDF and refuses PDFs with scripts or embedded files', async () => {
    const { service } = setup();
    const pdf = (body) => Buffer.from(`%PDF-1.4\n${body}\n%%EOF\n`);
    const ok = await service.prepare('BUSINESS_CERT', upload(pdf('1 0 obj << /Type /Catalog >> endobj')));
    assert.equal(ok.mimeType, 'application/pdf');
    for (const bad of ['/JavaScript (app.alert(1))', '/JS (x)', '/Launch /Win', '/EmbeddedFile']) {
      await assert.rejects(() => service.prepare('BUSINESS_CERT', upload(pdf(bad))), (e) => code(e) === 'DOCUMENT_UNSAFE', bad);
    }
    await assert.rejects(() => service.prepare('BUSINESS_CERT', upload(Buffer.from('%PDF-1.4 truncated'))), (e) => code(e) === 'DOCUMENT_UNSAFE');
  });

  it('reports missing and unexpected evidence types', async () => {
    const { service } = setup();
    const file = upload(Buffer.from('x'));
    assert.throws(() => service.pickFiles({ ID_FRONT: [file] }, ['BUSINESS_CERT', 'ID_FRONT', 'ID_BACK']), (e) => code(e) === 'DOCUMENT_MISSING' && e.getResponse().missing.join() === 'BUSINESS_CERT,ID_BACK');
    assert.throws(() => service.pickFiles({ ID_FRONT: [file], ID_BACK: [file] }, ['ID_FRONT']), (e) => code(e) === 'DOCUMENT_NOT_REQUESTED');
    assert.equal(service.pickFiles({ ID_FRONT: [file] }, ['ID_FRONT']).size, 1);
  });

  it('stores under random private keys that never contain the original name', async () => {
    const { service, files } = setup();
    const prepared = await service.prepare('ID_FRONT', { ...upload(await png()), originalname: 'Nguyen-Van-A-CCCD.png' });
    const [stored] = await service.store([prepared]);
    assert.match(stored.storageKey, /^registration-documents\/[0-9a-f]{48}\.png$/);
    assert.equal(stored.storageKey.includes('Nguyen'), false);
    assert.equal(files.has(stored.storageKey), true);
    await service.discard([stored]);
    assert.equal(files.size, 0);
  });
});

describe('staff view link (BR-97)', () => {
  const document = { id: '11111111-1111-4111-8111-111111111111', applicationId: 'app-1', type: 'ID_FRONT', version: 2, storageKey: 'registration-documents/a.png', mimeType: 'image/png', deletedAt: null, supersededAt: null };

  it('writes the DOCUMENT_VIEWED audit row and returns a link that expires within 5 minutes', async () => {
    const { service, registrationDocument, platformSupportAction } = setup();
    registrationDocument.rows.push({ ...document });
    const link = await service.createViewLink('app-1', document.id, 'staff-1');
    assert.equal(platformSupportAction.rows.length, 1);
    assert.deepEqual(
      { action: platformSupportAction.rows[0].action, actor: platformSupportAction.rows[0].actorUserId, type: platformSupportAction.rows[0].actorType, app: platformSupportAction.rows[0].applicationId },
      { action: 'DOCUMENT_VIEWED', actor: 'staff-1', type: 'USER', app: 'app-1' },
    );
    assert.equal(platformSupportAction.rows[0].details.documentId, document.id);
    assert.equal(platformSupportAction.rows[0].details.type, 'ID_FRONT');
    assert.ok(link.expiresAt.getTime() - Date.now() <= 5 * 60_000 + 1000);
    assert.match(link.url, /^\/api\/v1\/registration-documents\/files\/11111111-1111-4111-8111-111111111111\?exp=\d+&sig=[0-9a-f]{64}$/);
  });

  it('uses the object-storage signed URL when there is one', async () => {
    const { service, registrationDocument } = setup({ s3Url: 'https://bucket.example/signed' });
    registrationDocument.rows.push({ ...document });
    assert.equal((await service.createViewLink('app-1', document.id, 'staff-1')).url, 'https://bucket.example/signed');
  });

  it('refuses a document of another application, and a deleted one', async () => {
    const { service, registrationDocument, platformSupportAction } = setup();
    registrationDocument.rows.push({ ...document });
    await assert.rejects(() => service.createViewLink('other-app', document.id, 'staff-1'), (e) => e.getStatus() === 404);
    registrationDocument.rows[0].deletedAt = new Date();
    await assert.rejects(() => service.createViewLink('app-1', document.id, 'staff-1'), (e) => e.getStatus() === 410 && code(e) === 'DOCUMENT_DELETED');
    assert.equal(platformSupportAction.rows.length, 0, 'no audit row when nothing was shown');
  });

  it('serves a locally signed link once, and rejects tampering, expiry and a longer lifetime', async () => {
    const { service, registrationDocument, files } = setup();
    registrationDocument.rows.push({ ...document });
    files.set(document.storageKey, { data: Buffer.from('bytes'), type: 'image/png' });
    const url = new URL((await service.createViewLink('app-1', document.id, 'staff-1')).url, 'http://x');
    const exp = Number(url.searchParams.get('exp'));
    const sig = url.searchParams.get('sig');
    assert.equal((await service.readSigned(document.id, exp, sig)).data.toString(), 'bytes');
    await assert.rejects(() => service.readSigned(document.id, exp, sig.replace(/.$/, sig.endsWith('0') ? '1' : '0')), (e) => e.getStatus() === 404);
    await assert.rejects(() => service.readSigned(document.id, exp + 1, sig), (e) => e.getStatus() === 404);
    await assert.rejects(() => service.readSigned('22222222-2222-4222-8222-222222222222', exp, sig), (e) => e.getStatus() === 404);
    await assert.rejects(() => service.readSigned(document.id, exp, 'zz'), (e) => e.getStatus() === 404);
    const past = Math.floor(Date.now() / 1000) - 5;
    await assert.rejects(() => service.readSigned(document.id, past, service.sign(document.id, past)), (e) => e.getStatus() === 404);
    const far = Math.floor(Date.now() / 1000) + 3600;
    await assert.rejects(() => service.readSigned(document.id, far, service.sign(document.id, far)), (e) => e.getStatus() === 404, 'a link valid for an hour is refused');
  });
});

describe('signed file route headers', () => {
  it('serves images sandboxed and PDFs without the sandbox so the viewer can render them', async () => {
    const { RegistrationDocumentFilesController } = await import('../dist/modules/platform-admin/registration/registration-intake.controller.js');
    const send = async (mimeType) => {
      const headers = {};
      const controller = new RegistrationDocumentFilesController({ readSigned: async () => ({ data: Buffer.from('x'), mimeType }) });
      await controller.file('id', 1, 'sig', { setHeader: (k, v) => { headers[k] = v; }, send: () => {} });
      return headers;
    };
    assert.match((await send('image/png'))['Content-Security-Policy'], /sandbox/);
    const pdf = await send('application/pdf');
    assert.doesNotMatch(pdf['Content-Security-Policy'], /sandbox/);
    assert.equal(pdf['X-Content-Type-Options'], 'nosniff');
    assert.equal(pdf['Cache-Control'], 'private, no-store');
  });
});
