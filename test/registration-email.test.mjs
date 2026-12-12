import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { EmailOutboxService } from '../dist/modules/email/email-outbox.service.js';
import { fakeConfig, table } from './helpers/registration-fakes.mjs';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const evil = '"><script>alert(1)</script><img src=x onerror=alert(2)>';

async function render(template, payload) {
  const outbox = table([{ id: 'm1', recipient: 'to@example.com', subject: 'S', template, payload, status: 'PENDING', attempts: 0 }]);
  const prisma = {
    emailOutbox: { findUnique: async ({ where }) => outbox.rows.find((r) => r.id === where.id), update: async ({ where, data }) => Object.assign(outbox.rows.find((r) => r.id === where.id), data) },
    user: { updateMany: async () => ({ count: 0 }), findFirst: async () => null },
    registrationApplication: { updateMany: async () => ({ count: 0 }) },
    passwordResetAudit: { create: async () => ({}) },
  };
  const service = new EmailOutboxService(prisma, fakeConfig({ EMAIL_API_KEY: 'key', EMAIL_FROM: 'Smart <no-reply@example.com>', PUBLIC_WEB_URL: 'https://app.example.com' }));
  let html = '';
  globalThis.fetch = async (_url, init) => { html = JSON.parse(init.body).html; return { ok: true, text: async () => '' }; };
  const status = await service.deliver('m1');
  return { html, status, row: outbox.rows[0], service };
}
const sealed = (value) => new EmailOutboxService({}, fakeConfig()).sealSetupToken(value);
const hostile = { businessName: evil, representativeName: evil, employeeName: evil, applicationCode: evil, noteText: evil, rejectionReason: evil, planName: evil };

describe('registration emails', () => {
  for (const [template, extra] of [
    ['REGISTRATION_SUBMITTED', { setupTokenEncrypted: sealed('track-token'), setupPath: '/registration/track' }],
    ['REGISTRATION_NEEDS_INFO', { setupTokenEncrypted: sealed('track-token'), setupPath: '/registration/track', documentTypes: ['ID_FRONT', evil], expiresAt: new Date().toISOString() }],
    ['REGISTRATION_CANCELLED', {}],
    ['REGISTRATION_EXPIRED', {}],
    ['REGISTRATION_APPLICATION_REJECTED', {}],
    ['REGISTRATION_ACTIVATION', { setupTokenEncrypted: sealed('act-token'), setupPath: '/activate', monthlyPrice: 500000, expiresAt: new Date().toISOString() }],
  ]) {
    it(`${template} escapes every user-supplied value`, async () => {
      const { html, status } = await render(template, { ...hostile, ...extra });
      assert.equal(status, 'SENT');
      assert.equal(html.includes('<script>'), false);
      assert.equal(html.includes('<img src=x'), false);
      assert.equal(html.includes('onerror=alert(2)>'), false);
      assert.ok(html.includes('&lt;script&gt;'), 'the text is shown, escaped');
    });
  }

  it('the OTP mail shows the code (escaped) and drops it from the stored payload after sending', async () => {
    const { html, row } = await render('REGISTRATION_OTP', { setupTokenEncrypted: sealed('123456'), expiresAt: new Date().toISOString() });
    assert.ok(html.includes('123456'));
    assert.equal(JSON.stringify(row.payload).includes('123456'), false);
    assert.equal('setupTokenEncrypted' in row.payload, false);
  });

  it('the tracking mail links to the tracking page with the token', async () => {
    const { html } = await render('REGISTRATION_SUBMITTED', { businessName: 'Quán', setupTokenEncrypted: sealed('track-token'), setupPath: '/registration/track' });
    assert.ok(html.includes('https://app.example.com/registration/track?token=track-token'));
  });

  it('the approval mail shows the monthly price and names both activation options', async () => {
    const { html } = await render('REGISTRATION_ACTIVATION', { businessName: 'Quán', planName: 'Tiêu chuẩn', monthlyPrice: 500000, setupTokenEncrypted: sealed('act-token'), setupPath: '/activate', expiresAt: new Date().toISOString() });
    assert.match(html, /500\.000/);
    assert.match(html, /thanh toán tháng đầu/);
    assert.match(html, /dùng thử miễn phí 14 ngày/);
    assert.ok(html.includes('/activate?token=act-token'));
  });
});
