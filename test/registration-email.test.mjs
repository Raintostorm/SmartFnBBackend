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
    ['REGISTRATION_ACTIVATION_REMINDER', { setupTokenEncrypted: sealed('act-token'), setupPath: '/activate', monthlyPrice: 500000, expiresAt: new Date().toISOString() }],
    ['REGISTRATION_APPROVAL_EXPIRED', { setupPath: '/signup' }],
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

  it('the email-already-in-use mail links to the login page and carries no token', async () => {
    const { html, status } = await render('REGISTRATION_EMAIL_IN_USE', {});
    assert.equal(status, 'SENT');
    assert.ok(html.includes('https://app.example.com/login'));
    assert.match(html, /đã được dùng cho một tài khoản Smart F&amp;B/);
    assert.equal(html.includes('token='), false);
  });

  it('the tracking mail links to the tracking page with the token', async () => {
    const { html } = await render('REGISTRATION_SUBMITTED', { businessName: 'Quán', setupTokenEncrypted: sealed('track-token'), setupPath: '/registration/track' });
    assert.ok(html.includes('https://app.example.com/registration/track?token=track-token'));
  });

  it('the reminder names the plan, price and expiry and links to the activation page with the new token', async () => {
    const { html, status } = await render('REGISTRATION_ACTIVATION_REMINDER', { businessName: 'Quán', planName: 'Tiêu chuẩn', monthlyPrice: 500000, expiresAt: '2026-12-20T03:00:00.000Z', setupTokenEncrypted: sealed('new-token'), setupPath: '/activate' });
    assert.equal(status, 'SENT');
    assert.match(html, /sắp hết hạn/);
    assert.match(html, /Tiêu chuẩn/);
    assert.match(html, /500\.000/);
    assert.match(html, /20\/12\/2026/);
    assert.ok(html.includes('https://app.example.com/activate?token=new-token'));
  });

  it('the activation mail footer says reopening the link gets a new one', async () => {
    const { html } = await render('REGISTRATION_ACTIVATION', { businessName: 'Quán', setupTokenEncrypted: sealed('act-token'), setupPath: '/activate' });
    assert.match(html, /mở lại liên kết này để nhận liên kết mới/);
    assert.equal(html.includes('liên hệ bộ phận hỗ trợ để được cấp lại'), false);
  });

  it('the approval-expired mail points to the sign-up page and carries no token', async () => {
    const { html } = await render('REGISTRATION_APPROVAL_EXPIRED', { businessName: 'Quán', applicationCode: 'APP-1', setupPath: '/signup' });
    assert.ok(html.includes('https://app.example.com/signup'));
    assert.equal(html.includes('token='), false);
    assert.match(html, /quá 30 ngày/);
  });

  it('the approval mail of a trial asks for no payment', async () => {
    const { html } = await render('REGISTRATION_ACTIVATION', { businessName: 'Quán', planName: 'Dùng thử 14 ngày', monthlyPrice: 0, setupTokenEncrypted: sealed('act-token'), setupPath: '/activate', expiresAt: new Date().toISOString() });
    assert.match(html, /Miễn phí 14 ngày/);
    assert.match(html, /không cần thanh toán/);
    assert.doesNotMatch(html, /tháng đầu|Giá mỗi tháng/);
  });

  it('the approval mail shows the monthly price and names both activation options', async () => {
    const { html } = await render('REGISTRATION_ACTIVATION', { businessName: 'Quán', planName: 'Tiêu chuẩn', monthlyPrice: 500000, setupTokenEncrypted: sealed('act-token'), setupPath: '/activate', expiresAt: new Date().toISOString() });
    assert.match(html, /500\.000/);
    assert.match(html, /thanh toán tháng đầu/);
    assert.match(html, /dùng thử miễn phí 14 ngày/);
    assert.ok(html.includes('/activate?token=act-token'));
  });
});
