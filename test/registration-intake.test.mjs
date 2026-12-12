import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { Prisma } from '../dist/generated/prisma/client.js';
import { RegistrationDocumentsService } from '../dist/modules/platform-admin/registration/registration-documents.service.js';
import { RegistrationIntakeService, SUBMIT_RESPONSE } from '../dist/modules/platform-admin/registration/registration-intake.service.js';
import { RegistrationOtpService } from '../dist/modules/platform-admin/registration/registration-otp.service.js';
import { CONSENT_VERSION } from '../dist/modules/platform-admin/registration/registration-rules.js';
import { TurnstileService } from '../dist/modules/platform-admin/registration/turnstile.service.js';
import { fakeConfig, fakeEmails, table } from './helpers/registration-fakes.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const paid = { id: 'plan-standard', code: 'STANDARD', isActive: true, monthlyPrice: new Prisma.Decimal(500000) };
const trial = { id: 'plan-trial', code: 'TRIAL', isActive: true, monthlyPrice: new Prisma.Decimal(0) };

function setup() {
  const files = new Map();
  const storage = {
    putPrivate: async (key, data, type) => { files.set(key, { data, type }); },
    readPrivate: async (key) => files.get(key).data,
    deletePrivate: async (key) => { files.delete(key); },
    signedPrivateUrl: async () => null,
  };
  const applications = table();
  const registrationDocument = table();
  const originalCreate = applications.create;
  applications.create = async ({ data }) => {
    const row = await originalCreate({ data });
    row.status ??= 'PENDING';
    for (const doc of data.documents?.create ?? []) await registrationDocument.create({ data: { ...doc, applicationId: row.id } });
    return row;
  };
  const tickets = table();
  const outbox = table();
  const audits = table();
  const tx = {
    $executeRaw: async () => 1,
    servicePlan: { findFirst: async ({ where }) => [paid, trial].find((plan) => plan.id === where.id && plan.isActive) ?? null },
    registrationApplication: applications,
    registrationDocument,
    registrationEmailTicket: tickets,
    registrationEmailOtp: table(),
    emailOutbox: outbox,
    platformSupportAction: audits,
  };
  const prisma = { ...tx, $transaction: async (work) => work(tx) };
  const emails = fakeEmails();
  const config = fakeConfig();
  const documents = new RegistrationDocumentsService(prisma, storage, config);
  const otp = new RegistrationOtpService(prisma, emails, config, { hit: async () => {} });
  const hits = [];
  const cancelled = [];
  const service = new RegistrationIntakeService(
    prisma, emails, config, documents, otp,
    { hit: async (ip, kind) => { hits.push(kind); } },
    new TurnstileService(config),
    { cancelRegistration: async (id, actor) => { cancelled.push([id, actor]); return { cancelled: true }; } },
  );
  let ticketCounter = 0;
  const ticketFor = (email) => {
    const ticket = `ticket-${++ticketCounter}-`.padEnd(43, 't');
    tickets.rows.push({ id: `t${ticketCounter}`, email, tokenHash: sha(ticket), expiresAt: new Date(Date.now() + 60_000), usedAt: null, createdAt: new Date() });
    return ticket;
  };
  return { service, applications, registrationDocument, outbox, audits, files, hits, cancelled, emails, ticketFor, tickets };
}

const image = async (type = 'png') => (type === 'png' ? createCanvas(8, 8).encode('png') : createCanvas(8, 8).encode('jpeg', 80));
async function evidence() {
  const file = async (name) => { const buffer = await image(); return [{ buffer, size: buffer.length, originalname: `${name}.png`, mimetype: 'image/png' }]; };
  return { BUSINESS_CERT: await file('gcn'), ID_FRONT: await file('front'), ID_BACK: await file('back') };
}
const form = (ticket, extra = {}) => ({
  businessName: 'Quán Test', businessType: 'ENTERPRISE', taxCode: '0312 345-678', representativeName: 'Nguyễn Văn A', representativeEmail: 'owner@example.com',
  representativePhone: '0901234567', requestedPlanId: paid.id, expectedBranchCount: 3, consent: true, consentVersion: CONSENT_VERSION, emailTicket: ticket, ...extra,
});
const code = (error) => error.getResponse().code;

describe('submitting an application', () => {
  it('stores the normalised application, three private documents and the consent, then queues the tracking email', async () => {
    const { service, applications, registrationDocument, outbox, ticketFor, tickets, hits, files, audits } = setup();
    const result = await service.submit(form(ticketFor('owner@example.com')), await evidence(), '4.4.4.4');
    assert.deepEqual(result, SUBMIT_RESPONSE);
    assert.deepEqual(hits, ['SUBMIT']);
    const [app] = applications.rows;
    assert.equal(app.taxCode, '0312345678');
    assert.equal(app.taxCodeKey, '0312345678');
    assert.equal(app.businessType, 'ENTERPRISE');
    assert.equal(app.expectedBranchCount, 3);
    assert.equal(app.requestedPlanId, paid.id);
    assert.equal(app.consentVersion, CONSENT_VERSION);
    assert.equal(app.consentIp, '4.4.4.4');
    assert.ok(app.consentAt instanceof Date);
    assert.match(app.trackingTokenHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(registrationDocument.rows.map((row) => row.type).sort(), ['BUSINESS_CERT', 'ID_BACK', 'ID_FRONT']);
    assert.equal(files.size, 3);
    for (const row of registrationDocument.rows) assert.equal(row.storageKey.includes('gcn') || row.storageKey.includes('front'), false);
    assert.equal(tickets.rows[0].usedAt instanceof Date, true, 'ticket is burned');
    assert.equal(outbox.rows.length, 1);
    assert.equal(outbox.rows[0].template, 'REGISTRATION_SUBMITTED');
    assert.equal(sha(outbox.rows[0].payload.setupTokenEncrypted.replace('sealed:', '')), app.trackingTokenHash, 'the emailed token matches the stored hash');
    assert.equal(audits.rows[0].actorType, 'APPLICANT');
  });

  it('refuses a missing, reused, expired or foreign ticket and keeps no files', async () => {
    const { service, applications, files, ticketFor, tickets } = setup();
    await assert.rejects(async () => service.submit(form('x'.repeat(43)), await evidence()), (e) => code(e) === 'EMAIL_TICKET_INVALID');
    const foreign = ticketFor('someone-else@example.com');
    await assert.rejects(async () => service.submit(form(foreign), await evidence()), (e) => code(e) === 'EMAIL_TICKET_INVALID');
    const ticket = ticketFor('owner@example.com');
    await service.submit(form(ticket), await evidence());
    await assert.rejects(async () => service.submit(form(ticket, { representativeEmail: 'owner@example.com' }), await evidence()), (e) => code(e) === 'EMAIL_TICKET_INVALID', 'one use only');
    const expired = ticketFor('late@example.com');
    tickets.rows.at(-1).expiresAt = new Date(Date.now() - 1);
    await assert.rejects(async () => service.submit(form(expired, { representativeEmail: 'late@example.com' }), await evidence()), (e) => code(e) === 'EMAIL_TICKET_INVALID');
    assert.equal(applications.rows.length, 1);
    assert.equal(files.size, 3, 'only the one successful application keeps files');
  });

  it('requires all three documents and rejects bad files before anything is stored', async () => {
    const { service, applications, files, ticketFor } = setup();
    const all = await evidence();
    await assert.rejects(async () => service.submit(form(ticketFor('owner@example.com')), { ...all, ID_BACK: undefined }), (e) => code(e) === 'DOCUMENT_MISSING');
    const text = Buffer.from('not an image');
    await assert.rejects(async () => service.submit(form(ticketFor('owner@example.com')), { ...all, ID_BACK: [{ buffer: text, size: text.length }] }), (e) => code(e) === 'DOCUMENT_FORMAT');
    assert.equal(applications.rows.length, 0);
    assert.equal(files.size, 0);
  });

  it('checks the tax code by business type', async () => {
    const { service, applications, ticketFor } = setup();
    await assert.rejects(async () => service.submit(form(ticketFor('owner@example.com'), { taxCode: '012345678901' }), await evidence()), (e) => code(e) === 'TAX_CODE_INVALID');
    await service.submit(form(ticketFor('owner@example.com'), { businessType: 'HOUSEHOLD', taxCode: '012345678901' }), await evidence());
    assert.equal(applications.rows[0].businessType, 'HOUSEHOLD');
    assert.equal(applications.rows[0].taxCodeKey, '012345678901');
  });

  it('only accepts a paid active plan and the current consent version', async () => {
    const { service, ticketFor } = setup();
    await assert.rejects(async () => service.submit(form(ticketFor('owner@example.com'), { requestedPlanId: trial.id }), await evidence()), (e) => code(e) === 'PLAN_INVALID');
    await assert.rejects(async () => service.submit(form(ticketFor('owner@example.com'), { requestedPlanId: 'missing' }), await evidence()), (e) => code(e) === 'PLAN_INVALID');
    await assert.rejects(async () => service.submit(form(ticketFor('owner@example.com'), { consentVersion: 'old' }), await evidence()), (e) => code(e) === 'CONSENT_VERSION_MISMATCH');
  });

  it('answers a repeat submission for an open application exactly like a new one, rotating the tracking link and keeping no new files', async () => {
    const { service, applications, outbox, files, ticketFor } = setup();
    const first = await service.submit(form(ticketFor('owner@example.com')), await evidence());
    const firstHash = applications.rows[0].trackingTokenHash;
    const second = await service.submit(form(ticketFor('owner@example.com'), { businessName: 'Another name' }), await evidence());
    assert.deepEqual(second, first);
    assert.equal(applications.rows.length, 1, 'no second application');
    assert.equal(applications.rows[0].businessName, 'Quán Test');
    assert.notEqual(applications.rows[0].trackingTokenHash, firstHash, 'the old link no longer works');
    assert.equal(sha(outbox.rows.at(-1).payload.setupTokenEncrypted.replace('sealed:', '')), applications.rows[0].trackingTokenHash);
    assert.equal(outbox.rows.length, 2);
    assert.equal(files.size, 3, 'the repeat upload was not kept');
    for (const status of ['NEEDS_INFO', 'APPROVED']) {
      applications.rows[0].status = status;
      assert.deepEqual(await service.submit(form(ticketFor('owner@example.com')), await evidence()), first);
      assert.equal(applications.rows.length, 1);
    }
  });

  it('lets the same email apply again once the previous application is closed', async () => {
    const { service, applications, ticketFor } = setup();
    await service.submit(form(ticketFor('owner@example.com')), await evidence());
    for (const status of ['REJECTED', 'CANCELLED', 'EXPIRED']) {
      applications.rows.at(-1).status = status;
      await service.submit(form(ticketFor('owner@example.com')), await evidence());
    }
    assert.equal(applications.rows.length, 4);
  });
});

describe('applicant tracking link', () => {
  async function submitted() {
    const ctx = setup();
    await ctx.service.submit(form(ctx.ticketFor('owner@example.com')), await evidence());
    const token = ctx.emails && ctx.outbox.rows[0].payload.setupTokenEncrypted.replace('sealed:', '');
    return { ...ctx, token, app: ctx.applications.rows[0] };
  }

  it('shows basic data and the evidence types, never files, links or storage keys', async () => {
    const { service, token } = await submitted();
    const view = await service.getTracking(token);
    assert.equal(view.status, 'PENDING');
    assert.equal(view.representativeEmail, 'o***@example.com');
    assert.deepEqual(view.documents.map((d) => d.type).sort(), ['BUSINESS_CERT', 'ID_BACK', 'ID_FRONT']);
    const text = JSON.stringify(view);
    assert.equal(/storageKey|registration-documents|https?:|checksum|url/i.test(text), false);
    assert.equal(view.canSupplement, false);
  });

  it('is invalid for unknown tokens and for every final state', async () => {
    const { service, token, app } = await submitted();
    await assert.rejects(() => service.getTracking('z'.repeat(43)), (e) => code(e) === 'INVALID');
    for (const status of ['REJECTED', 'ACTIVATED', 'CANCELLED', 'EXPIRED']) {
      app.status = status;
      await assert.rejects(() => service.getTracking(token), (e) => e.getStatus() === 410 && code(e) === 'TRACKING_CLOSED' && e.getResponse().status === status, status);
    }
  });

  it('refuses a supplement unless the application is NEEDS_INFO', async () => {
    const { service, token, app } = await submitted();
    const files = { ID_FRONT: (await evidence()).ID_FRONT };
    for (const status of ['PENDING', 'APPROVED']) {
      app.status = status;
      await assert.rejects(() => service.supplement(token, files), (e) => e.getStatus() === 409 && code(e) === 'NOT_NEEDS_INFO', status);
    }
    app.status = 'NEEDS_INFO';
    app.needsInfoTypes = ['ID_FRONT'];
    app.needsInfoExpiresAt = new Date(Date.now() - 1000);
    await assert.rejects(() => service.supplement(token, files), (e) => code(e) === 'NOT_NEEDS_INFO', 'past the 7-day window');
  });

  it('replaces exactly the requested types with a new version and goes back to PENDING', async () => {
    const { service, token, app, registrationDocument, files, audits } = await submitted();
    app.status = 'NEEDS_INFO';
    app.needsInfoTypes = ['ID_FRONT'];
    app.needsInfoNote = 'Ảnh mờ';
    app.needsInfoExpiresAt = new Date(Date.now() + 86_400_000);
    const all = await evidence();
    await assert.rejects(() => service.supplement(token, { ID_FRONT: all.ID_FRONT, ID_BACK: all.ID_BACK }), (e) => code(e) === 'DOCUMENT_NOT_REQUESTED');
    await assert.rejects(() => service.supplement(token, {}), (e) => code(e) === 'DOCUMENT_MISSING');
    assert.equal(app.status, 'NEEDS_INFO');
    assert.equal(files.size, 3, 'rejected attempts left no stray files');
    const view = await service.getTracking(token);
    assert.equal(view.canSupplement, true);
    assert.deepEqual(view.needsInfo.documentTypes, ['ID_FRONT']);
    assert.deepEqual(await service.supplement(token, { ID_FRONT: all.ID_FRONT }), { submitted: true, status: 'PENDING' });
    assert.equal(app.status, 'PENDING');
    assert.equal(app.needsInfoExpiresAt, null);
    const fronts = registrationDocument.rows.filter((row) => row.type === 'ID_FRONT');
    assert.deepEqual(fronts.map((row) => [row.version, row.supersededAt instanceof Date]), [[1, true], [2, false]]);
    assert.equal(registrationDocument.rows.filter((row) => row.type === 'ID_BACK').length, 1, 'untouched types keep their version');
    assert.equal(audits.rows.at(-1).action, 'SUPPLEMENT_SUBMITTED');
    assert.equal(audits.rows.at(-1).actorType, 'APPLICANT');
  });

  it('hands cancellation to the platform service with the applicant as actor', async () => {
    const { service, token, app, cancelled } = await submitted();
    await service.cancel(token);
    assert.deepEqual(cancelled, [[app.id, { type: 'APPLICANT' }]]);
    await assert.rejects(() => service.cancel('q'.repeat(43)), (e) => code(e) === 'INVALID');
  });
});

describe('legacy PENDING application without evidence', () => {
  it('lets staff ask for all three types, then the applicant supplies them as version 1', async () => {
    const { service, applications, registrationDocument, files } = setup();
    // An application created before evidence existed: no documents, no tracking link yet.
    applications.rows.push({ id: 'legacy-1', applicationCode: 'REG-OLD', status: 'PENDING', businessName: 'Quán Cũ', businessType: 'ENTERPRISE', taxCode: '0312345678', representativeName: 'An', representativeEmail: 'old@example.com', createdAt: new Date(), trackingTokenHash: null, requestedPlan: null });
    const { createHash } = await import('node:crypto');
    const token = 'legacy-token-'.padEnd(43, 'x');
    // What requestRegistrationInfo stores: all three types, a fresh link, a 7-day window.
    Object.assign(applications.rows[0], { status: 'NEEDS_INFO', needsInfoTypes: ['BUSINESS_CERT', 'ID_FRONT', 'ID_BACK'], needsInfoNote: 'Bổ sung hồ sơ', needsInfoExpiresAt: new Date(Date.now() + 86_400_000), trackingTokenHash: createHash('sha256').update(token).digest('hex') });
    const view = await service.getTracking(token);
    assert.deepEqual(view.documents, []);
    assert.equal(view.canSupplement, true);
    assert.deepEqual(view.needsInfo.documentTypes, ['BUSINESS_CERT', 'ID_FRONT', 'ID_BACK']);
    const onlyFront = { ID_FRONT: (await evidence()).ID_FRONT };
    await assert.rejects(() => service.supplement(token, onlyFront), (e) => code(e) === 'DOCUMENT_MISSING', 'all three are required');
    assert.deepEqual(await service.supplement(token, await evidence()), { submitted: true, status: 'PENDING' });
    assert.deepEqual(registrationDocument.rows.map((row) => [row.type, row.version]).sort(), [['BUSINESS_CERT', 1], ['ID_BACK', 1], ['ID_FRONT', 1]]);
    assert.equal(files.size, 3);
  });
});
