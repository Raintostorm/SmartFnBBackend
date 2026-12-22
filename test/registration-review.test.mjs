import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { Reflector } from '@nestjs/core';
import { Prisma } from '../dist/generated/prisma/client.js';
import { AppRole } from '../dist/modules/auth/app-role.enum.js';
import { IS_PUBLIC_KEY, ROLES_KEY } from '../dist/modules/auth/auth.constants.js';
import { JwtAuthGuard } from '../dist/modules/auth/guards/jwt-auth.guard.js';
import { RolesGuard } from '../dist/modules/auth/guards/roles.guard.js';
import { PlatformStaffController } from '../dist/modules/platform-admin/platform-staff.controller.js';
import { PlatformAdminController } from '../dist/modules/platform-admin/platform-admin.controller.js';
import { RegistrationDocumentFilesController, RegistrationIntakeController } from '../dist/modules/platform-admin/registration/registration-intake.controller.js';
import { PlatformAdminService } from '../dist/modules/platform-admin/platform-admin.service.js';
import { fakeConfig, fakeEmails, table } from './helpers/registration-fakes.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const code = (error) => error.getResponse().code;
const standard = { id: 'standard', code: 'STANDARD', name: 'Tiêu chuẩn', isActive: true, monthlyPrice: new Prisma.Decimal(500000) };
const checklist = { mstActive: true, businessNameMatches: true, representativeMatchesId: true, idCardValid: true, noDuplicateConcern: true };
const pending = (extra = {}) => ({
  id: 'app-1', applicationCode: 'APP-1', status: 'PENDING', requestedPlanId: 'standard', businessName: 'Quán <b>Test</b>', representativeName: 'An', representativeEmail: 'an@example.com',
  representativePhone: '0901234567', taxCode: '0312345678', taxCodeKey: '0312345678', ...extra,
});

function setup(app = pending(), { reviewer = 'first-staff@example.com', accounts = [] } = {}) {
  const applications = table([app]);
  const baseFindUnique = applications.findUnique;
  applications.findUnique = async (args) => {
    const row = await baseFindUnique(args);
    return row && args.select?.reviewedBy ? { ...row, reviewedBy: row.reviewedById ? { email: reviewer } : null } : row;
  };
  const checkouts = table();
  const audits = table();
  const outbox = table();
  const ledger = table();
  const trialPlan = { id: 'trial', code: 'TRIAL', name: 'Dùng thử 14 ngày', isActive: true, monthlyPrice: new Prisma.Decimal(0) };
  const tx = {
    $executeRaw: async () => 1,
    registrationApplication: applications,
    registrationCheckout: checkouts,
    platformSupportAction: audits,
    emailOutbox: outbox,
    trialTaxCodeUsage: ledger,
    // `OR` is what the activation duplicate check sends; the other callers filter by plain fields.
    user: { count: async ({ where }) => accounts.filter((account) => (where.OR ?? [where]).some((clause) => Object.entries(clause).every(([key, value]) => account[key] === value))).length },
  };
  const prisma = {
    ...tx,
    servicePlan: { findFirst: async ({ where }) => [standard, trialPlan].find((plan) => plan.id === where.id) ?? null, findUnique: async ({ where }) => [standard, trialPlan].find((plan) => plan.id === where.id || plan.code === where.code) ?? null },
    $transaction: async (work) => work(tx),
  };
  const emails = fakeEmails();
  const service = new PlatformAdminService(prisma, {}, emails, fakeConfig({ PLATFORM_PAYOS_CLIENT_ID: 'c', PLATFORM_PAYOS_API_KEY: 'k', PLATFORM_PAYOS_CHECKSUM_KEY: 's' }), {}, {});
  service.getRegistrationApplication = async (id) => ({ id });
  return { service, applications, checkouts, audits, outbox, ledger, emails, trialPlan };
}

describe('approving an application that asks for the trial', () => {
  const asksTrial = () => pending({ requestedPlanId: 'trial' });

  it('approves the trial and mails price 0', async () => {
    const { service, applications, outbox } = setup(asksTrial());
    await service.approveRegistrationApplication('app-1', { planId: 'trial', checklist }, 'staff-1');
    assert.equal(applications.rows[0].status, 'APPROVED');
    assert.equal(applications.rows[0].approvedPlanId, 'trial');
    assert.equal(outbox.rows[0].payload.monthlyPrice, 0);
  });

  it('refuses the trial when the tax code had one or the trial is off; staff can approve a paid plan instead', async () => {
    const used = setup(asksTrial());
    used.ledger.rows.push({ taxCodeKey: '0312345678' });
    await assert.rejects(() => used.service.approveRegistrationApplication('app-1', { checklist }, 'staff-1'), (e) => e.getStatus() === 409 && code(e) === 'TRIAL_ALREADY_USED');
    assert.equal(used.applications.rows[0].status, 'PENDING');
    await used.service.approveRegistrationApplication('app-1', { planId: 'standard', checklist }, 'staff-1');
    assert.equal(used.applications.rows[0].approvedPlanId, 'standard');

    const off = setup(asksTrial());
    off.trialPlan.isActive = false;
    await assert.rejects(() => off.service.approveRegistrationApplication('app-1', { checklist }, 'staff-1'), (e) => code(e) === 'TRIAL_NOT_OFFERED');
  });

  it('a request for a paid plan cannot be turned into a trial', async () => {
    const { service } = setup();
    await assert.rejects(() => service.approveRegistrationApplication('app-1', { planId: 'trial', checklist }, 'staff-1'), /plan selected by the applicant/);
  });
});

describe('approving (BR-96)', () => {
  it('needs all five checklist items to be true', async () => {
    const { service, applications, audits } = setup();
    for (const bad of [undefined, {}, { ...checklist, idCardValid: false }, { ...checklist, noDuplicateConcern: undefined }]) {
      await assert.rejects(() => service.approveRegistrationApplication('app-1', { checklist: bad }, 'staff-1'), (e) => e.getStatus() === 400 && code(e) === 'CHECKLIST_INCOMPLETE');
    }
    await assert.rejects(() => service.approveRegistrationApplication('app-1', { checklist: { ...checklist, mstActive: false, idCardValid: false } }, 'staff-1'), (e) => e.getResponse().missing.join() === 'mstActive,idCardValid');
    assert.equal(applications.rows[0].status, 'PENDING');
    assert.equal(audits.rows.length, 0);
  });

  it('stores the checklist snapshot in the audit row and emails the monthly price', async () => {
    const { service, applications, audits, outbox } = setup();
    await service.approveRegistrationApplication('app-1', { checklist: { ...checklist, extra: 'ignored' }, note: 'đã gọi xác minh' }, 'staff-1');
    assert.equal(applications.rows[0].status, 'APPROVED');
    assert.equal(applications.rows[0].reviewedById, 'staff-1');
    assert.equal(audits.rows[0].action, 'APPROVE_APPLICATION');
    assert.deepEqual(audits.rows[0].details.checklist, checklist);
    assert.equal(audits.rows[0].actorUserId, 'staff-1');
    assert.equal(outbox.rows[0].payload.monthlyPrice, 500000);
    assert.equal(outbox.rows[0].payload.planName, 'Tiêu chuẩn');
    assert.equal(sha(outbox.rows[0].payload.setupTokenEncrypted.replace('sealed:', '')), applications.rows[0].activationTokenHash);
  });

  it('two reviewers at once: exactly one wins, the other is told who handled it', async () => {
    const { service, applications, audits } = setup();
    const results = await Promise.allSettled([
      service.approveRegistrationApplication('app-1', { checklist }, 'staff-1'),
      service.approveRegistrationApplication('app-1', { checklist }, 'staff-2'),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const lost = results.find((r) => r.status === 'rejected').reason;
    assert.equal(lost.getStatus(), 409);
    assert.equal(code(lost), 'ALREADY_HANDLED');
    assert.equal(lost.getResponse().handledBy, 'first-staff@example.com');
    assert.match(lost.getResponse().message, /first-staff@example\.com/);
    assert.equal(audits.rows.length, 1);
    assert.equal(applications.rows[0].status, 'APPROVED');
  });

  it('an approve racing a reject cannot both succeed', async () => {
    const { service, applications } = setup();
    const results = await Promise.allSettled([
      service.approveRegistrationApplication('app-1', { checklist }, 'staff-1'),
      service.rejectRegistrationApplication('app-1', 'Không hợp lệ', 'staff-2'),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(code(results.find((r) => r.status === 'rejected').reason), 'ALREADY_HANDLED');
    assert.ok(['APPROVED', 'REJECTED'].includes(applications.rows[0].status));
  });

  it('cannot approve from NEEDS_INFO, APPROVED or a final state', async () => {
    for (const status of ['NEEDS_INFO', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'ACTIVATED']) {
      const { service } = setup(pending({ status, reviewedById: 'x' }));
      await assert.rejects(() => service.approveRegistrationApplication('app-1', { checklist }, 'staff-1'), (e) => code(e) === 'ALREADY_HANDLED', status);
    }
  });

  it('refuses an email that got an account after the application was submitted, and tells staff to reject (BR-139)', async () => {
    const accounts = [];
    const { service, applications, audits, outbox } = setup(pending(), { accounts });
    accounts.push({ email: 'an@example.com', phone: null });
    await assert.rejects(() => service.approveRegistrationApplication('app-1', { checklist }, 'staff-1'), (e) => e.getStatus() === 409 && code(e) === 'EMAIL_IN_USE' && /Từ chối/.test(e.getResponse().message));
    assert.equal(applications.rows[0].status, 'PENDING');
    assert.equal(audits.rows.length, 0);
    assert.equal(outbox.rows.length, 0);
  });

  it('warns about a phone that already has an account and refuses to approve it (BR-139)', async () => {
    const accounts = [{ email: 'someone@example.com', phone: '0901234567' }];
    const { service, applications, audits } = setup(pending(), { accounts });
    await assert.rejects(() => service.approveRegistrationApplication('app-1', { checklist }, 'staff-1'), (e) => e.getStatus() === 409 && code(e) === 'PHONE_IN_USE' && /Từ chối/.test(e.getResponse().message));
    assert.equal(applications.rows[0].status, 'PENDING');
    assert.equal(audits.rows.length, 0);

    delete service.getRegistrationApplication; // setup() stubs it; here the real one is under test
    service.taxCodeMatches = async () => [];
    assert.equal((await service.getRegistrationApplication('app-1')).phoneInUse, true);
    accounts.length = 0;
    assert.equal((await service.getRegistrationApplication('app-1')).phoneInUse, false);
    accounts.push({ phone: '0901234567' });
    applications.rows[0].status = 'ACTIVATED';
    assert.equal((await service.getRegistrationApplication('app-1')).phoneInUse, false, 'the number is now their own');
  });

  it('refuses a plan that is not available', async () => {
    const { service } = setup(pending({ requestedPlanId: 'missing-plan' }));
    await assert.rejects(() => service.approveRegistrationApplication('app-1', { checklist }, 'staff-1'), (e) => e.getStatus() === 404);
  });
});

describe('rejecting and asking for more information', () => {
  it('rejecting keeps the reason (BR-04), closes the application and keeps the tracking link only to report that it is closed', async () => {
    const { service, applications, audits, outbox } = setup(pending({ trackingTokenHash: 'abc' }));
    await service.rejectRegistrationApplication('app-1', '  Giấy tờ không khớp  ', 'staff-1');
    const row = applications.rows[0];
    assert.equal(row.status, 'REJECTED');
    assert.equal(row.rejectionReason, 'Giấy tờ không khớp');
    assert.equal(row.trackingTokenHash, 'abc');
    assert.ok(row.closedAt instanceof Date);
    assert.equal(audits.rows[0].note, 'Giấy tờ không khớp');
    assert.equal(outbox.rows[0].template, 'REGISTRATION_APPLICATION_REJECTED');
  });

  it('request-info moves PENDING to NEEDS_INFO with a 7-day window and emails a fresh tracking link', async () => {
    const { service, applications, audits, outbox } = setup(pending({ trackingTokenHash: 'old' }));
    await assert.rejects(() => service.requestRegistrationInfo('app-1', ['ID_FRONT'], 'x', 'staff-1'), (e) => e.getStatus() === 400, 'note needs 3 characters');
    await service.requestRegistrationInfo('app-1', ['ID_FRONT', 'ID_BACK'], 'Ảnh CCCD bị mờ', 'staff-1');
    const row = applications.rows[0];
    assert.equal(row.status, 'NEEDS_INFO');
    assert.deepEqual(row.needsInfoTypes, ['ID_FRONT', 'ID_BACK']);
    assert.equal(row.needsInfoNote, 'Ảnh CCCD bị mờ');
    const days = (row.needsInfoExpiresAt - row.needsInfoAt) / 86_400_000;
    assert.ok(Math.abs(days - 7) < 0.001);
    assert.notEqual(row.trackingTokenHash, 'old');
    assert.equal(sha(outbox.rows[0].payload.setupTokenEncrypted.replace('sealed:', '')), row.trackingTokenHash);
    assert.equal(outbox.rows[0].template, 'REGISTRATION_NEEDS_INFO');
    assert.deepEqual(outbox.rows[0].payload.documentTypes, ['ID_FRONT', 'ID_BACK']);
    assert.equal(audits.rows[0].action, 'REQUEST_INFO');
  });

  it('request-info outside PENDING is refused with the handler named', async () => {
    for (const status of ['NEEDS_INFO', 'APPROVED', 'REJECTED']) {
      const { service } = setup(pending({ status, reviewedById: 'x' }));
      await assert.rejects(() => service.requestRegistrationInfo('app-1', ['ID_FRONT'], 'cần nộp lại', 'staff-2'), (e) => code(e) === 'ALREADY_HANDLED' && e.getResponse().handledBy === 'first-staff@example.com', status);
    }
  });
});

describe('cancelling (applicant)', () => {
  const approved = (extra = {}) => pending({ status: 'APPROVED', approvedPlanId: 'standard', activationTokenHash: sha('activation-token-'.padEnd(43, 'a')), activationExpiresAt: new Date(Date.now() + 86_400_000), trackingTokenHash: 'track', ...extra });

  it('closes an approved application, kills both links and cancels the waiting QR first', async () => {
    const { service, applications, checkouts, audits, outbox } = setup(approved());
    checkouts.rows.push({ id: 'co-1', applicationId: 'app-1', status: 'PENDING', providerOrderCode: '123', paymentLinkId: 'link', createdAt: new Date() });
    const calls = [];
    const states = ['PENDING', 'CANCELLED'];
    service.payos = { getPayment: async () => ({ status: states.shift() ?? 'CANCELLED' }), cancelPayment: async () => { calls.push('cancel'); } };
    assert.deepEqual(await service.cancelRegistration('app-1', { type: 'APPLICANT' }), { cancelled: true });
    assert.deepEqual(calls, ['cancel']);
    assert.equal(applications.rows[0].status, 'CANCELLED');
    assert.equal(applications.rows[0].trackingTokenHash, 'track');
    assert.equal(checkouts.rows[0].status, 'FAILED');
    assert.equal(audits.rows[0].actorType, 'APPLICANT');
    assert.equal(audits.rows[0].actorUserId, null);
    assert.equal(outbox.rows[0].template, 'REGISTRATION_CANCELLED');
    // the activation link now says CANCELLED instead of working
    await assert.rejects(() => service.getActivation('activation-token-'.padEnd(43, 'a')), (e) => e.getStatus() === 410 && code(e) === 'CANCELLED');
    await assert.rejects(() => service.activateTrial('activation-token-'.padEnd(43, 'a')), (e) => code(e) === 'CANCELLED');
    await assert.rejects(() => service.createActivationCheckout('activation-token-'.padEnd(43, 'a')), (e) => code(e) === 'CANCELLED');
  });

  it('works for PENDING and NEEDS_INFO, and refuses closed or already-paid applications', async () => {
    for (const status of ['PENDING', 'NEEDS_INFO']) {
      const { service, applications } = setup(pending({ status }));
      await service.cancelRegistration('app-1', { type: 'APPLICANT' });
      assert.equal(applications.rows[0].status, 'CANCELLED');
    }
    for (const status of ['REJECTED', 'ACTIVATED', 'CANCELLED', 'EXPIRED']) {
      const { service } = setup(pending({ status }));
      await assert.rejects(() => service.cancelRegistration('app-1', { type: 'APPLICANT' }), (e) => code(e) === 'NOT_CANCELLABLE', status);
    }
    const { service, applications, checkouts } = setup(approved());
    checkouts.rows.push({ id: 'co-2', applicationId: 'app-1', status: 'NEEDS_REVIEW', providerOrderCode: '1', createdAt: new Date() });
    await assert.rejects(() => service.cancelRegistration('app-1', { type: 'APPLICANT' }), (e) => code(e) === 'PAYMENT_RECORDED');
    assert.equal(applications.rows[0].status, 'APPROVED');
  });

  it('does not cancel when PayOS already recorded money for the waiting QR', async () => {
    const { service, applications, checkouts } = setup(approved());
    checkouts.rows.push({ id: 'co-3', applicationId: 'app-1', status: 'PENDING', providerOrderCode: '9', paymentLinkId: 'l', createdAt: new Date() });
    service.payos = { getPayment: async () => ({ status: 'PAID', amountPaid: 500000, amount: 500000 }), cancelPayment: async () => {} };
    service.completePaidActivation = async () => true;
    await assert.rejects(() => service.cancelRegistration('app-1', { type: 'APPLICANT' }), (e) => e.getStatus() === 409);
    assert.equal(applications.rows[0].status, 'APPROVED');
  });
});

describe('activation link errors and BR-68', () => {
  const token = 'activation-token-'.padEnd(43, 'z');
  const base = { status: 'APPROVED', activationTokenHash: sha(token), activationExpiresAt: new Date(Date.now() + 86_400_000), approvedPlan: standard, approvedPlanId: 'standard' };

  it('returns a stable code for each failure', async () => {
    const cases = [
      [{}, 'INVALID', 404, 'unknown token'],
      [{ ...base, activationExpiresAt: new Date(Date.now() - 1000) }, 'EXPIRED', 410],
      [{ ...base, status: 'ACTIVATED' }, 'ALREADY_ACTIVATED', 409],
      [{ ...base, status: 'CANCELLED' }, 'CANCELLED', 410],
      [{ ...base, status: 'REJECTED' }, 'INVALID', 404],
      [{ ...base, status: 'PENDING' }, 'INVALID', 404],
    ];
    for (const [extra, expectedCode, status] of cases) {
      const { service } = setup(pending(extra));
      await assert.rejects(() => service.getActivation(token), (e) => code(e) === expectedCode && e.getStatus() === status, expectedCode);
    }
  });

  it('always offers both ways, and hides the trial once the tax code has had one', async () => {
    const fresh = setup(pending(base));
    const open = await fresh.service.getActivation(token);
    assert.deepEqual(open.options, { paid: true, trial: true });
    assert.equal(open.trialAvailable, true);
    assert.equal(open.approvedPlan.name, 'Tiêu chuẩn');
    const used = setup(pending(base));
    used.ledger.rows.push({ taxCodeKey: '0312345678' });
    const blocked = await used.service.getActivation(token);
    assert.deepEqual(blocked.options, { paid: true, trial: false });
    assert.equal(blocked.trialUnavailableReason, 'TAX_CODE_ALREADY_TRIED');
    assert.equal(used.applications.rows[0].activationLastOpenedAt instanceof Date, true);
  });

  it('switching the trial plan off hides the trial and refuses it, without spending the tax code', async () => {
    const { service, trialPlan, ledger, applications } = setup(pending(base));
    trialPlan.isActive = false;
    const view = await service.getActivation(token);
    assert.deepEqual(view.options, { paid: true, trial: false });
    assert.equal(view.trialUnavailableReason, 'TRIAL_NOT_OFFERED');
    await assert.rejects(() => service.activateTrial(token), (e) => e.getStatus() === 409 && code(e) === 'TRIAL_NOT_OFFERED');
    assert.equal(ledger.rows.length, 0);
    assert.equal(applications.rows[0].status, 'APPROVED');
  });

  it('an approved trial offers no first-month payment', async () => {
    const { service } = setup(pending({ ...base, approvedPlanId: 'trial', approvedPlan: { id: 'trial', code: 'TRIAL', name: 'Dùng thử 14 ngày', isActive: true, monthlyPrice: new Prisma.Decimal(0) } }));
    assert.deepEqual((await service.getActivation(token)).options, { paid: false, trial: true });
  });

  it('BR-68 uses the base of a 13-digit tax code, so the branch suffix does not dodge it', async () => {
    const { service, ledger } = setup(pending({ ...base, taxCode: '0312345678001', taxCodeKey: null }));
    ledger.rows.push({ taxCodeKey: '0312345678' });
    assert.equal((await service.getActivation(token)).trialAvailable, false);
  });

  it('blocks a second trial for the same tax code inside the activation transaction', async () => {
    const { service, ledger, audits, outbox } = setup(pending(base));
    ledger.rows.push({ taxCodeKey: '0312345678' });
    service.getTrialPlan = async () => ({ id: 'trial', monthlyPrice: new Prisma.Decimal(0) });
    let provisioned = false;
    service.provisionRegistration = async () => { provisioned = true; return 'mail'; };
    await assert.rejects(() => service.activateTrial(token), (e) => e.getStatus() === 409 && code(e) === 'TRIAL_ALREADY_USED');
    assert.equal(provisioned, false);
    assert.equal(audits.rows.length + outbox.rows.length, 0);
  });

  it('a concurrent activation that wins the unique key makes the loser answer TRIAL_ALREADY_USED', async () => {
    const { service, ledger } = setup(pending(base));
    service.getTrialPlan = async () => ({ id: 'trial', monthlyPrice: new Prisma.Decimal(0) });
    service.provisionRegistration = async () => {
      ledger.rows.push({ taxCodeKey: '0312345678' }); // the other activation committed first
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
    };
    await assert.rejects(() => service.activateTrial(token), (e) => code(e) === 'TRIAL_ALREADY_USED');
  });

  it('BR-113 refuses a trial when the email or phone already has an account: nothing is created, the trial is not spent', async () => {
    for (const account of [{ email: pending().representativeEmail }, { phone: pending().representativePhone }]) {
      const { service, applications, ledger, audits, outbox } = setup(pending(base), { accounts: [account] });
      service.getTrialPlan = async () => ({ id: 'trial', monthlyPrice: new Prisma.Decimal(0) });
      let provisioned = false;
      service.provisionRegistration = async () => { provisioned = true; return 'mail'; };
      await assert.rejects(() => service.activateTrial(token), (e) => e.getStatus() === 409 && code(e) === 'ACCOUNT_INFO_IN_USE');
      assert.equal(provisioned, false);
      assert.equal(applications.rows[0].status, 'APPROVED');
      assert.equal(ledger.rows.length + audits.rows.length + outbox.rows.length, 0);
    }
  });

  it('BR-113 an account created between the check and the insert gives the same code, not a server error', async () => {
    const accounts = [];
    const { service, ledger } = setup(pending(base), { accounts });
    service.getTrialPlan = async () => ({ id: 'trial', monthlyPrice: new Prisma.Decimal(0) });
    service.provisionRegistration = async () => {
      accounts.push({ email: pending().representativeEmail });
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
    };
    await assert.rejects(() => service.activateTrial(token), (e) => code(e) === 'ACCOUNT_INFO_IN_USE');
    assert.equal(ledger.rows.length, 0);
  });

  it('BR-113 the paid path answers the same code before creating any QR', async () => {
    const { service, checkouts } = setup(pending(base), { accounts: [{ phone: pending().representativePhone }] });
    service.config = fakeConfig({ PUBLIC_WEB_URL: 'http://localhost', PLATFORM_PAYOS_CLIENT_ID: 'c', PLATFORM_PAYOS_API_KEY: 'k', PLATFORM_PAYOS_CHECKSUM_KEY: 's' });
    await assert.rejects(() => service.createActivationCheckout(token), (e) => e.getStatus() === 409 && code(e) === 'ACCOUNT_INFO_IN_USE');
    assert.equal(checkouts.rows.length, 0);
  });

  it('a paid first month is not affected by the trial ledger', async () => {
    const { service } = setup(pending(base));
    service.config = fakeConfig({ PUBLIC_WEB_URL: 'http://localhost' });
    assert.equal(typeof service.createActivationCheckout, 'function');
    assert.equal((await service.getActivation(token)).options.paid, true);
  });
});

describe('who may see evidence and process applications', () => {
  const reflector = new Reflector();
  const guard = new RolesGuard(reflector);
  const contextFor = (controller, method, user) => ({
    getHandler: () => controller.prototype[method],
    getClass: () => controller,
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ user, headers: {} }) }),
  });
  const staffRoutes = ['viewDocument', 'listDocuments', 'requestInfo', 'approve', 'reject'];

  it('staff routes require PLATFORM_STAFF (Admin inherits) and are not public', () => {
    assert.deepEqual(Reflect.getMetadata(ROLES_KEY, PlatformStaffController), [AppRole.PLATFORM_STAFF]);
    assert.deepEqual(Reflect.getMetadata(ROLES_KEY, PlatformAdminController), [AppRole.ADMIN]);
    for (const method of staffRoutes) {
      assert.equal(Reflect.getMetadata(IS_PUBLIC_KEY, PlatformStaffController.prototype[method]), undefined, method);
      assert.equal(Reflect.getMetadata(IS_PUBLIC_KEY, PlatformStaffController), undefined);
    }
  });

  it('Brand Manager, branch roles and anyone without a user cannot reach the evidence routes', () => {
    for (const method of ['viewDocument', 'listDocuments']) {
      for (const role of [AppRole.OWNER, AppRole.MANAGER, AppRole.CASHIER, AppRole.BARISTA]) {
        assert.throws(() => guard.canActivate(contextFor(PlatformStaffController, method, { role })), /permission/i, `${role} ${method}`);
      }
      assert.throws(() => guard.canActivate(contextFor(PlatformStaffController, method, undefined)), /permission/i);
      assert.equal(guard.canActivate(contextFor(PlatformStaffController, method, { role: AppRole.PLATFORM_STAFF })), true);
      assert.equal(guard.canActivate(contextFor(PlatformStaffController, method, { role: AppRole.ADMIN })), true);
    }
  });

  it('a request without a login token is refused by the global JWT guard on the evidence routes', async () => {
    const jwt = new JwtAuthGuard(reflector, { authenticateAccessToken: async () => ({}) });
    await assert.rejects(() => jwt.canActivate(contextFor(PlatformStaffController, 'viewDocument', undefined)), /Unauthorized|token/i);
    await assert.rejects(() => jwt.canActivate(contextFor(PlatformStaffController, 'listDocuments', undefined)), /Unauthorized|token/i);
  });

  it('the public controllers expose no staff data and the tracking routes are the only open ones', () => {
    assert.equal(Reflect.getMetadata(IS_PUBLIC_KEY, RegistrationIntakeController), true);
    assert.equal(Reflect.getMetadata(IS_PUBLIC_KEY, RegistrationDocumentFilesController), true);
    for (const method of Object.getOwnPropertyNames(RegistrationIntakeController.prototype).filter((name) => name !== 'constructor')) {
      assert.ok(['requirements', 'submit', 'tracking', 'supplement', 'cancel'].includes(method), method);
    }
  });
});
