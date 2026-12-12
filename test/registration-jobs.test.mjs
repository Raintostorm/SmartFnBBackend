import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RegistrationDocumentsService } from '../dist/modules/platform-admin/registration/registration-documents.service.js';
import { RegistrationMaintenanceWorker } from '../dist/modules/platform-admin/registration/registration-maintenance.worker.js';
import { fakeConfig, fakeEmails, table } from './helpers/registration-fakes.mjs';

const DAY = 86_400_000;

function setup({ apps = [], docs = [], mails = [], config = {} } = {}) {
  const applications = table(apps);
  const registrationDocument = table(docs);
  const emailOutbox = table(mails);
  const platformSupportAction = table();
  // `application: { status, closedAt }` relation filter used by the file-deletion job
  const originalFindMany = registrationDocument.findMany;
  registrationDocument.findMany = async ({ where, take }) => {
    const cutoff = where.application.closedAt.lte;
    const closed = new Set(applications.rows.filter((a) => where.application.status.in.includes(a.status) && a.closedAt && a.closedAt <= cutoff).map((a) => a.id));
    return (await originalFindMany({ where: { deletedAt: where.deletedAt }, take: undefined })).filter((d) => closed.has(d.applicationId)).slice(0, take);
  };
  const legacy = { deleteMany: async () => ({ count: 0 }) };
  const tx = { $executeRaw: async () => 1, registrationEmailOtp: legacy, registrationEmailTicket: legacy, registrationApplication: applications, platformSupportAction, emailOutbox };
  const prisma = { ...tx, registrationDocument, $transaction: async (work) => work(tx) };
  const stored = new Map(docs.map((d) => [d.storageKey, true]));
  const storage = { deletePrivate: async (key) => { stored.delete(key); } };
  const emails = fakeEmails();
  const documents = new RegistrationDocumentsService(prisma, storage, fakeConfig());
  const worker = new RegistrationMaintenanceWorker(prisma, fakeConfig(config), emails, documents, { purgeOld: async () => 0 }, { expireApproval: async () => 'SKIPPED' });
  return { worker, applications, registrationDocument, emailOutbox, platformSupportAction, stored, emails };
}

const needsInfo = (id, expires, extra = {}) => ({ id, applicationCode: id, status: 'NEEDS_INFO', needsInfoExpiresAt: expires, trackingTokenHash: 'h', businessName: 'Quán', representativeName: 'An', representativeEmail: `${id}@example.com`, ...extra });

describe('NEEDS_INFO expiry job', () => {
  it('expires only applications whose 7 days are over, closes them and emails once', async () => {
    const { worker, applications, emailOutbox, platformSupportAction } = setup({
      apps: [needsInfo('late', new Date(Date.now() - 1000)), needsInfo('soon', new Date(Date.now() + DAY)), { ...needsInfo('pending', new Date(Date.now() - DAY)), status: 'PENDING' }],
    });
    assert.equal(await worker.expireNeedsInfo(), 1);
    const byId = Object.fromEntries(applications.rows.map((row) => [row.id, row]));
    assert.equal(byId.late.status, 'EXPIRED');
    assert.ok(byId.late.trackingTokenHash, 'kept so the link can say the application expired');
    assert.ok(byId.late.closedAt instanceof Date);
    assert.equal(byId.soon.status, 'NEEDS_INFO');
    assert.equal(byId.pending.status, 'PENDING');
    assert.deepEqual(emailOutbox.rows.map((row) => [row.template, row.recipient]), [['REGISTRATION_EXPIRED', 'late@example.com']]);
    assert.equal(platformSupportAction.rows[0].actorType, 'SYSTEM');
    assert.equal(platformSupportAction.rows[0].action, 'EXPIRE_APPLICATION');
    assert.equal(await worker.expireNeedsInfo(), 0, 'running again changes nothing');
    assert.equal(emailOutbox.rows.length, 1);
  });

  it('does not expire an application the applicant just supplemented (conditional update)', async () => {
    const { worker, applications } = setup({ apps: [needsInfo('race', new Date(Date.now() - 1000))] });
    const original = applications.updateMany;
    applications.updateMany = async (args) => { applications.rows[0].status = 'PENDING'; return original(args); }; // applicant won the race
    assert.equal(await worker.expireNeedsInfo(), 0);
    assert.equal(applications.rows[0].status, 'PENDING');
  });
});

describe('evidence file deletion job (30 days after a final state)', () => {
  const doc = (id, applicationId, extra = {}) => ({ id, applicationId, storageKey: `registration-documents/${id}.png`, deletedAt: null, ...extra });

  it('deletes the files, keeps the metadata and sets deletedAt', async () => {
    const { worker, registrationDocument, stored } = setup({
      apps: [
        { id: 'old-rejected', status: 'REJECTED', closedAt: new Date(Date.now() - 31 * DAY) },
        { id: 'old-activated', status: 'ACTIVATED', closedAt: new Date(Date.now() - 45 * DAY) },
        { id: 'recent', status: 'CANCELLED', closedAt: new Date(Date.now() - 10 * DAY) },
        { id: 'open', status: 'PENDING', closedAt: null },
      ],
      docs: [doc('d1', 'old-rejected'), doc('d2', 'old-activated'), doc('d3', 'recent'), doc('d4', 'open')],
    });
    assert.equal(await worker.documents.deleteExpiredFiles(), 2);
    assert.deepEqual([...stored.keys()].sort(), ['registration-documents/d3.png', 'registration-documents/d4.png']);
    assert.equal(registrationDocument.rows.length, 4, 'metadata rows stay');
    const byId = Object.fromEntries(registrationDocument.rows.map((row) => [row.id, row]));
    assert.ok(byId.d1.deletedAt instanceof Date);
    assert.ok(byId.d2.deletedAt instanceof Date);
    assert.equal(byId.d3.deletedAt, null);
    assert.equal(byId.d4.deletedAt, null);
    assert.equal(await worker.documents.deleteExpiredFiles(), 0, 'already deleted files are not touched again');
  });

  it('keeps going when one file cannot be removed', async () => {
    const { worker, registrationDocument } = setup({
      apps: [{ id: 'a', status: 'REJECTED', closedAt: new Date(Date.now() - 40 * DAY) }],
      docs: [doc('bad', 'a'), doc('good', 'a')],
    });
    worker.documents.storage.deletePrivate = async (key) => { if (key.includes('bad')) throw new Error('storage down'); };
    assert.equal(await worker.documents.deleteExpiredFiles(), 1);
    assert.equal(registrationDocument.rows.find((row) => row.id === 'bad').deletedAt, null, 'retried on the next run');
  });
});

describe('registration email retry', () => {
  const mail = (id, template, extra = {}) => ({ id, template, status: 'FAILED', attempts: 1, updatedAt: new Date(Date.now() - 10 * 60_000), createdAt: new Date(), ...extra });

  it('re-sends registration emails that are due, never OTP, never beyond 5 attempts', async () => {
    const { worker, emails } = setup({
      config: { EMAIL_API_KEY: 'key' },
      mails: [
        mail('activation', 'REGISTRATION_ACTIVATION'),
        mail('owner', 'OWNER_ACCOUNT_CREATED', { status: 'PENDING', attempts: 0, updatedAt: new Date(Date.now() - 3 * 60_000) }),
        mail('legacy-otp', 'REGISTRATION_OTP'),
        mail('exhausted', 'REGISTRATION_SUBMITTED', { attempts: 5 }),
        mail('too-soon', 'REGISTRATION_NEEDS_INFO', { attempts: 2, updatedAt: new Date(Date.now() - 60_000) }),
        mail('sent', 'REGISTRATION_CANCELLED', { status: 'SENT' }),
        mail('other', 'SUBSCRIPTION_NOTICE'),
      ],
    });
    assert.equal(await worker.retryEmails(), 2);
    assert.deepEqual(emails.sent.sort(), ['activation', 'owner']);
  });

  it('does nothing without a mail provider', async () => {
    const { worker, emails } = setup({ mails: [mail('activation', 'REGISTRATION_ACTIVATION')] });
    assert.equal(await worker.retryEmails(), 0);
    assert.deepEqual(emails.sent, []);
  });

  it('runOnce runs every task and reports counts', async () => {
    const { worker } = setup({ config: { EMAIL_API_KEY: 'key' } });
    assert.deepEqual(await worker.runOnce(), { expired: 0, approvalsExpired: 0, remindersSent: 0, filesDeleted: 0, emailsRetried: 0 });
  });

  it('re-sends the reminder and approval-expiry emails like the other registration emails', async () => {
    const { RETRYABLE_REGISTRATION_TEMPLATES } = await import('../dist/modules/platform-admin/registration/registration-maintenance.worker.js');
    assert.ok(RETRYABLE_REGISTRATION_TEMPLATES.includes('REGISTRATION_ACTIVATION_REMINDER'));
    assert.ok(RETRYABLE_REGISTRATION_TEMPLATES.includes('REGISTRATION_APPROVAL_EXPIRED'));
  });
});
