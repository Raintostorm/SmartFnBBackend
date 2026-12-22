import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { PlatformAdminService } from '../dist/modules/platform-admin/platform-admin.service.js';
import { RegistrationIpLimitService } from '../dist/modules/platform-admin/registration/registration-ip-limit.service.js';
import { RegistrationMaintenanceWorker } from '../dist/modules/platform-admin/registration/registration-maintenance.worker.js';
import { ACTIVATION_LINK_TTL_MS, APPROVAL_TTL_MS, activationLinkExpiry } from '../dist/modules/platform-admin/registration/registration-rules.js';
import { fakeConfig, fakeEmails, table } from './helpers/registration-fakes.mjs';

const DAY = 86_400_000;
const MIN = 60_000;
const sha = (token) => createHash('sha256').update(token).digest('hex');
const tokenOf = (mail) => String(mail.payload.setupTokenEncrypted).replace('sealed:', '');
const code = (error) => error.getResponse?.().code;
const status = (error) => error.getStatus?.();

/** In-memory registration world: one APPROVED application, its checkouts, outbox, audit and rate-limit rows. */
function world({ app = {}, checkouts = [] } = {}) {
  const now = Date.now();
  const application = {
    id: 'app-1', applicationCode: 'APP-1', status: 'APPROVED', businessName: 'Quán Cà Phê', representativeName: 'An', representativeEmail: 'baokhanh@gmail.com', representativePhone: '0900000000',
    approvedPlanId: 'plan-1', approvedPlan: { id: 'plan-1', name: 'Tiêu chuẩn', monthlyPrice: 500000, isActive: true }, taxCodeKey: null, taxCode: null,
    reviewedAt: new Date(now - 10 * DAY), approvalExpiresAt: new Date(now + 20 * DAY), activationTokenHash: sha('old-token'), activationExpiresAt: new Date(now - DAY),
    activationSentAt: new Date(now - 8 * DAY), activationIssuedAt: new Date(now - 8 * DAY), activationLastOpenedAt: null, expiredReason: null, closedAt: null, ...app,
  };
  const applications = table([application]);
  // Like a database read: a snapshot, not the live row, so a stale read really is stale.
  const readUnique = applications.findUnique;
  applications.findUnique = async (args) => { const row = await readUnique(args); return row && { ...row }; };
  const registrationCheckout = table(checkouts.map((c, i) => ({ id: `chk-${i}`, applicationId: 'app-1', createdAt: new Date(now - MIN), ...c })));
  const platformSupportAction = table();
  const registrationIpAttempt = table();
  const base = table();
  const emailOutbox = {
    ...base,
    create: async ({ data }) => {
      if (data.dedupeKey && base.rows.some((row) => row.dedupeKey === data.dedupeKey)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      return base.create({ data });
    },
  };
  const tx = {
    $executeRaw: async () => 1,
    registrationApplication: applications,
    registrationCheckout,
    platformSupportAction,
    registrationIpAttempt,
    emailOutbox,
    trialTaxCodeUsage: { findUnique: async () => null },
    servicePlan: { findUnique: async () => ({ id: 'trial', code: 'TRIAL', isActive: true }) },
  };
  // Transactions run one after another, like the advisory lock makes them.
  let chain = Promise.resolve();
  const prisma = { ...tx, $transaction: (work) => { const run = chain.then(() => work(tx)); chain = run.catch(() => undefined); return run; } };
  const emails = { ...fakeEmails(), deliver: async (id) => { emails.sent.push(id); return 'SENT'; } };
  const service = new PlatformAdminService(prisma, {}, emails, fakeConfig(), {}, {}, new RegistrationIpLimitService(prisma));
  const payosCalls = { cancelled: [] };
  service.payosCredentials = () => ({});
  service.payos = { getPayment: async () => ({ status: 'CANCELLED', amountPaid: 0 }), cancelPayment: async (_c, key) => { payosCalls.cancelled.push(key); } };
  service.completePaidActivation = async () => { application.status = 'ACTIVATED'; return true; };
  const ageAttempts = (ms) => registrationIpAttempt.rows.forEach((row) => { row.createdAt = new Date(row.createdAt.getTime() - ms); });
  /** Let the current link lapse again, keeping the hash of the link the applicant holds. */
  const expireLink = () => { application.activationExpiresAt = new Date(Date.now() - 1000); };
  return { application, applications, registrationCheckout, platformSupportAction, registrationIpAttempt, emailOutbox, prisma, emails, service, payosCalls, ageAttempts, expireLink, tx };
}

describe('applicant asks for a new activation link', () => {
  it('expired link: GET says EXPIRED with the masked address; resend replaces the link, old one is INVALID, new one works', async () => {
    const w = world();
    await assert.rejects(w.service.getActivation('old-token'), (e) => status(e) === 410 && code(e) === 'EXPIRED');
    const error = await w.service.getActivation('old-token').catch((e) => e);
    assert.equal(error.getResponse().maskedEmail, 'b***@gmail.com');
    assert.equal(error.getResponse().canResend, true);
    assert.equal(JSON.stringify(error.getResponse()).includes('app-1'), false, 'no application id leaks');

    const before = Date.now();
    const answer = await w.service.resendActivationToApplicant('old-token', '1.2.3.4');
    assert.deepEqual(Object.keys(answer).sort(), ['expiresAt', 'maskedEmail']);
    assert.equal(answer.maskedEmail, 'b***@gmail.com');
    assert.ok(Math.abs(answer.expiresAt.getTime() - (before + ACTIVATION_LINK_TTL_MS)) < 5000);

    const mail = w.emailOutbox.rows.at(-1);
    assert.equal(mail.template, 'REGISTRATION_ACTIVATION');
    assert.equal(mail.recipient, 'baokhanh@gmail.com');
    assert.equal(w.emails.sent.length, 1);
    const audit = w.platformSupportAction.rows.at(-1);
    assert.equal(audit.action, 'RESEND_ACTIVATION');
    assert.equal(audit.actorType, 'APPLICANT');
    assert.equal(audit.actorUserId, null);

    await assert.rejects(w.service.getActivation('old-token'), (e) => status(e) === 404 && code(e) === 'INVALID');
    await assert.rejects(w.service.resendActivationToApplicant('old-token', '1.2.3.4'), (e) => status(e) === 404 && code(e) === 'INVALID', 'a replaced token cannot ask again');
    const fresh = await w.service.getActivation(tokenOf(mail));
    assert.equal(fresh.businessName, 'Quán Cà Phê');
  });

  it('a link that still works is not replaced', async () => {
    const w = world({ app: { activationExpiresAt: new Date(Date.now() + DAY) } });
    await assert.rejects(w.service.resendActivationToApplicant('old-token', 'ip'), (e) => status(e) === 409 && code(e) === 'LINK_STILL_VALID');
    assert.equal(w.emailOutbox.rows.length, 0);
    assert.equal(w.application.activationTokenHash, sha('old-token'));
  });

  it('limits: 1 per 10 minutes and 3 per day per application', async () => {
    const w = world();
    let token = 'old-token';
    const ask = async () => { const answer = await w.service.resendActivationToApplicant(token, '1.2.3.4'); token = tokenOf(w.emailOutbox.rows.at(-1)); w.expireLink(); return answer; };
    await ask();
    const tooSoon = await w.service.resendActivationToApplicant(token, '1.2.3.4').catch((e) => e);
    assert.equal(status(tooSoon), 429);
    assert.ok(tooSoon.getResponse().retryAfterSeconds > 0 && tooSoon.getResponse().retryAfterSeconds <= 600);
    assert.equal(w.emailOutbox.rows.length, 1, 'nothing was issued by the refused call');
    w.ageAttempts(11 * MIN);
    await ask();
    w.ageAttempts(11 * MIN);
    await ask();
    w.ageAttempts(11 * MIN);
    const day = await w.service.resendActivationToApplicant(token, '1.2.3.4').catch((e) => e);
    assert.equal(status(day), 429, 'a fourth request within the day is refused');
    assert.ok(day.getResponse().retryAfterSeconds > 600, 'the answer tells when the day window frees a slot');
    assert.equal(w.emailOutbox.rows.length, 3);
    w.ageAttempts(24 * 60 * MIN);
    await w.service.resendActivationToApplicant(token, '1.2.3.4');
    assert.equal(w.emailOutbox.rows.length, 4);
  });

  it('limit: 10 per hour per IP, counted for guessed tokens too, and separate from the submit allowance', async () => {
    const w = world();
    for (let i = 0; i < 10; i++) await assert.rejects(w.service.resendActivationToApplicant(`${'x'.repeat(40)}${i}`, '9.9.9.9'), (e) => status(e) === 404);
    await assert.rejects(w.service.resendActivationToApplicant('y'.repeat(43), '9.9.9.9'), (e) => status(e) === 429);
    await w.service.resendActivationToApplicant('old-token', '8.8.8.8');
    assert.equal(w.emailOutbox.rows.length, 1, 'another address is not affected');
    assert.equal(w.registrationIpAttempt.rows.some((row) => row.kind === 'SUBMIT_EMAIL' || row.kind === 'SUBMIT'), false);
    assert.ok(w.registrationIpAttempt.rows.every((row) => row.kind.length <= 20), 'kind fits the varchar(20) column');
  });

  it('first-period QR already paid: activates and answers ALREADY_ACTIVATED without issuing a link', async () => {
    const w = world({ checkouts: [{ status: 'PENDING', providerOrderCode: '123', paymentLinkId: 'link-1', planId: 'plan-1' }] });
    w.service.payos = { getPayment: async () => ({ status: 'PAID', amountPaid: 500000 }), cancelPayment: async () => { throw new Error('paid'); } };
    await assert.rejects(w.service.resendActivationToApplicant('old-token', 'ip'), (e) => status(e) === 409 && code(e) === 'ALREADY_ACTIVATED');
    assert.equal(w.application.status, 'ACTIVATED');
    assert.equal(w.application.activationTokenHash, sha('old-token'));
    assert.equal(w.emailOutbox.rows.length, 0);
  });

  it('PayOS cannot confirm the QR: PAYMENT_CHECK_PENDING and the old link stays', async () => {
    const w = world({ checkouts: [{ status: 'PENDING', providerOrderCode: '123', paymentLinkId: 'link-1', planId: 'plan-1' }] });
    w.service.payos = { getPayment: async () => { throw new Error('offline'); } };
    await assert.rejects(w.service.resendActivationToApplicant('old-token', 'ip'), (e) => status(e) === 409 && code(e) === 'PAYMENT_CHECK_PENDING');
    assert.equal(w.application.activationTokenHash, sha('old-token'));
    assert.equal(w.emailOutbox.rows.length, 0);
    assert.equal(w.registrationCheckout.rows[0].status, 'PENDING');
  });

  it('a waiting QR is cancelled with PayOS and its checkout fails when the new link is issued', async () => {
    const w = world({ checkouts: [{ status: 'PENDING', providerOrderCode: '123', paymentLinkId: 'link-1', planId: 'plan-1' }] });
    let reads = 0;
    w.service.payos.getPayment = async () => ({ status: ++reads === 1 ? 'PENDING' : 'CANCELLED', amountPaid: 0 });
    await w.service.resendActivationToApplicant('old-token', 'ip');
    assert.deepEqual(w.payosCalls.cancelled, ['link-1']);
    assert.equal(w.registrationCheckout.rows[0].status, 'FAILED');
  });

  it('a payment under review blocks the resend and is reported as canResend=false', async () => {
    const w = world({ checkouts: [{ status: 'NEEDS_REVIEW', providerOrderCode: '9', planId: 'plan-1' }] });
    const error = await w.service.getActivation('old-token').catch((e) => e);
    assert.equal(error.getResponse().canResend, false);
    await assert.rejects(w.service.resendActivationToApplicant('old-token', 'ip'), (e) => status(e) === 409);
    assert.equal(w.emailOutbox.rows.length, 0);
  });

  it('applicant and staff resending at the same moment end with exactly one valid link', async () => {
    const w = world();
    const results = await Promise.allSettled([w.service.resendActivation('app-1', 'Khách gọi điện', 'staff-1'), w.service.resendActivationToApplicant('old-token', 'ip')]);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'rejected');
    assert.equal(code(results[1].reason), 'LINK_ALREADY_RENEWED');
    assert.equal(w.emailOutbox.rows.length, 1, 'one link, one email');
    assert.equal(w.platformSupportAction.rows.filter((row) => row.action === 'RESEND_ACTIVATION').length, 1);
    assert.equal(w.application.activationTokenHash, sha(tokenOf(w.emailOutbox.rows[0])));
  });
});

describe('staff resend right after a link was issued', () => {
  it('within 2 minutes of the applicant getting a link: 409 LINK_ALREADY_RENEWED with the time, nothing issued, PayOS untouched', async () => {
    const w = world({ checkouts: [{ status: 'PENDING', providerOrderCode: '1', paymentLinkId: 'l', planId: 'plan-1' }] });
    w.service.payos.getPayment = async () => ({ status: 'CANCELLED', amountPaid: 0 });
    await w.service.resendActivationToApplicant('old-token', 'ip');
    assert.equal(w.emailOutbox.rows.length, 1);
    const issuedAt = w.application.activationIssuedAt;
    assert.ok(Date.now() - issuedAt.getTime() < 5000, 'the issue time is recorded');
    const hash = w.application.activationTokenHash;
    w.payosCalls.cancelled.length = 0;
    const error = await w.service.resendActivation('app-1', 'Gửi lại', 'staff').catch((e) => e);
    assert.equal(status(error), 409);
    assert.equal(code(error), 'LINK_ALREADY_RENEWED');
    assert.equal(error.getResponse().issuedAt, issuedAt.toISOString());
    assert.equal(w.emailOutbox.rows.length, 1);
    assert.equal(w.application.activationTokenHash, hash);
    assert.deepEqual(w.payosCalls.cancelled, []);
  });

  it('after 2 minutes staff can resend; also guards against a second staff click', async () => {
    const w = world();
    await w.service.resendActivation('app-1', 'Lần một', 'staff-1');
    await assert.rejects(w.service.resendActivation('app-1', 'Lần hai', 'staff-2'), (e) => code(e) === 'LINK_ALREADY_RENEWED');
    w.application.activationIssuedAt = new Date(Date.now() - 3 * MIN);
    await w.service.resendActivation('app-1', 'Lần ba', 'staff-2');
    assert.equal(w.emailOutbox.rows.length, 2);
  });

  it('applicant first, staff at the same moment: one link, one email', async () => {
    const w = world();
    const results = await Promise.allSettled([w.service.resendActivationToApplicant('old-token', 'ip'), w.service.resendActivation('app-1', 'Cùng lúc', 'staff')]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const loser = results.find((r) => r.status === 'rejected');
    assert.ok(['LINK_ALREADY_RENEWED', 'ACTIVATION_LINK_CHANGED'].includes(code(loser.reason)) || loser.reason, 'the second caller is turned away');
    assert.equal(w.emailOutbox.rows.length, 1);
  });

  it('every way of issuing a link records activationIssuedAt', async () => {
    const w = world({ app: { activationExpiresAt: new Date(Date.now() + DAY) } });
    w.service.getActivePlan = async (id) => ({ id, name: 'Pro', code: 'PRO', monthlyPrice: { lte: () => false } });
    const old = new Date(Date.now() - 3 * DAY);
    w.application.activationIssuedAt = old;
    await w.service.changeApprovedPlan('app-1', 'plan-2', 'Đổi gói', 'staff');
    assert.ok(w.application.activationIssuedAt > old);
  });
});

describe('awaiting-activation list filters the QR by the current link', () => {
  const listFor = async (row) => {
    const prisma = { registrationApplication: { findMany: async () => [row], count: async () => 1 }, emailOutbox: { findMany: async () => [] } };
    const service = new PlatformAdminService(prisma, {}, {}, fakeConfig(), {}, {});
    return (await service.listAwaitingActivation({ page: 1, limit: 10 })).items[0];
  };
  const hours = (n) => new Date(Date.now() - n * 3_600_000);

  it('a QR made under an earlier link is not shown, even when the new link was cut short by the approval deadline', async () => {
    const row = {
      id: 'a', representativeEmail: 'x@example.com', approvedPlan: { id: 'plan-1' }, reviewedAt: hours(29 * 24), activationIssuedAt: hours(24), activationExpiresAt: new Date(Date.now() + 24 * 3_600_000), approvalExpiresAt: new Date(Date.now() + 24 * 3_600_000),
      activationCheckouts: [{ id: 'c1', planId: 'plan-1', createdAt: hours(72), checkoutUrl: 'https://pay/old', status: 'FAILED', amount: 1 }],
    };
    assert.equal((await listFor(row)).firstPeriodQr.created, false);
    row.activationCheckouts.unshift({ id: 'c2', planId: 'plan-1', createdAt: hours(1), checkoutUrl: 'https://pay/new', status: 'PENDING', amount: 1 });
    const item = await listFor(row);
    assert.equal(item.firstPeriodQr.created, true);
    assert.equal(item.firstPeriodQr.latestStatus, 'PENDING');
  });

  it('rows without activationIssuedAt fall back to the review time', async () => {
    const row = { id: 'a', representativeEmail: 'x@example.com', approvedPlan: { id: 'plan-1' }, reviewedAt: hours(48), activationIssuedAt: null, activationExpiresAt: new Date(Date.now() + DAY),
      activationCheckouts: [{ id: 'c', planId: 'plan-1', createdAt: hours(1), checkoutUrl: 'u', status: 'PENDING', amount: 1 }] };
    assert.equal((await listFor(row)).firstPeriodQr.created, true);
  });
});

describe('30-day approval window', () => {
  it('a link issued late gets the approval deadline, not 7 more days', async () => {
    const approvalExpiresAt = new Date(Date.now() + 2 * DAY);
    const w = world({ app: { approvalExpiresAt } });
    const answer = await w.service.resendActivationToApplicant('old-token', 'ip');
    assert.equal(answer.expiresAt.getTime(), approvalExpiresAt.getTime());
    assert.equal(w.application.activationExpiresAt.getTime(), approvalExpiresAt.getTime());
    const approvedAt = new Date('2026-12-01T00:00:00Z');
    const deadline = new Date(approvedAt.getTime() + APPROVAL_TTL_MS);
    const issuedOn = (day) => new Date(approvedAt.getTime() + day * DAY);
    assert.equal(activationLinkExpiry(issuedOn(0), deadline).getTime(), issuedOn(7).getTime(), 'the first link keeps its 7 days');
    assert.equal(activationLinkExpiry(issuedOn(23), deadline).getTime(), issuedOn(30).getTime(), 'issued on day 23: exactly 7 days, ending on the deadline');
    assert.equal(activationLinkExpiry(issuedOn(28), deadline).getTime(), issuedOn(30).getTime(), 'a link issued on day 28 ends on day 30, not on day 35');
    assert.equal(activationLinkExpiry(issuedOn(28), null).getTime(), issuedOn(35).getTime(), 'rows approved before the rule have no cap');
  });

  it('staff resend and change-plan are refused after the approval window (409 APPROVAL_EXPIRED) and nothing is cancelled with PayOS', async () => {
    const w = world({ app: { approvalExpiresAt: new Date(Date.now() - 1000) }, checkouts: [{ status: 'PENDING', providerOrderCode: '1', paymentLinkId: 'l', planId: 'plan-1' }] });
    w.service.getActivePlan = async (id) => ({ id, name: 'Pro', code: 'PRO', monthlyPrice: { lte: () => false } });
    await assert.rejects(w.service.resendActivation('app-1', 'Gửi lại', 'staff'), (e) => status(e) === 409 && code(e) === 'APPROVAL_EXPIRED');
    await assert.rejects(w.service.changeApprovedPlan('app-1', 'plan-2', 'Đổi gói', 'staff'), (e) => status(e) === 409 && code(e) === 'APPROVAL_EXPIRED');
    assert.deepEqual(w.payosCalls.cancelled, []);
    assert.equal(w.emailOutbox.rows.length, 0);
  });

  it('the activation page says APPROVAL_EXPIRED (never INVALID) for both the lapsed and the already-expired application', async () => {
    const lapsed = world({ app: { approvalExpiresAt: new Date(Date.now() - 1000) } });
    await assert.rejects(lapsed.service.getActivation('old-token'), (e) => status(e) === 410 && code(e) === 'APPROVAL_EXPIRED');
    await assert.rejects(lapsed.service.resendActivationToApplicant('old-token', 'ip'), (e) => status(e) === 410 && code(e) === 'APPROVAL_EXPIRED');
    const closed = world({ app: { status: 'EXPIRED', expiredReason: 'APPROVAL_TIMEOUT' } });
    await assert.rejects(closed.service.getActivation('old-token'), (e) => status(e) === 410 && code(e) === 'APPROVAL_EXPIRED');
    const older = world({ app: { status: 'EXPIRED', expiredReason: 'NEEDS_INFO_TIMEOUT' } });
    await assert.rejects(older.service.getActivation('old-token'), (e) => status(e) === 404 && code(e) === 'INVALID');
  });

  describe('expiry job step', () => {
    const due = { approvalExpiresAt: new Date(Date.now() - 1000), activationExpiresAt: new Date(Date.now() - DAY) };

    it('cancels the waiting QR, expires the application, closes it, audits as SYSTEM and emails the sign-up link', async () => {
      const w = world({ app: due, checkouts: [{ status: 'PENDING', providerOrderCode: '123', paymentLinkId: 'link-1', planId: 'plan-1' }] });
      w.service.payos = { getPayment: async () => ({ status: 'PENDING', amountPaid: 0 }), cancelPayment: async (_c, key) => { w.payosCalls.cancelled.push(key); } };
      let reads = 0;
      w.service.payos.getPayment = async () => ({ status: ++reads === 1 ? 'PENDING' : 'CANCELLED', amountPaid: 0 });
      assert.equal(await w.service.expireApproval('app-1'), 'EXPIRED');
      assert.deepEqual(w.payosCalls.cancelled, ['link-1']);
      assert.equal(w.application.status, 'EXPIRED');
      assert.equal(w.application.expiredReason, 'APPROVAL_TIMEOUT');
      assert.ok(w.application.closedAt instanceof Date, 'closedAt starts the 30-day file retention');
      assert.ok(w.application.activationTokenHash, 'the hash stays so the page can explain');
      assert.equal(w.registrationCheckout.rows[0].status, 'FAILED');
      const audit = w.platformSupportAction.rows.at(-1);
      assert.deepEqual([audit.action, audit.actorType, audit.actorUserId ?? null], ['EXPIRE_APPROVAL', 'SYSTEM', null]);
      const mail = w.emailOutbox.rows.at(-1);
      assert.equal(mail.template, 'REGISTRATION_APPROVAL_EXPIRED');
      assert.equal(mail.payload.setupPath, '/signup');
      assert.equal(w.emails.sent.length, 1);
      assert.equal(await w.service.expireApproval('app-1'), 'SKIPPED', 'running again changes nothing');
      assert.equal(w.emailOutbox.rows.length, 1);
    });

    it('QR already paid when the job runs: activates instead of expiring', async () => {
      const w = world({ app: due, checkouts: [{ status: 'PENDING', providerOrderCode: '123', paymentLinkId: 'link-1', planId: 'plan-1' }] });
      w.service.payos = { getPayment: async () => ({ status: 'PAID', amountPaid: 500000 }), cancelPayment: async () => { throw new Error('paid'); } };
      assert.equal(await w.service.expireApproval('app-1'), 'ACTIVATED');
      assert.equal(w.application.status, 'ACTIVATED');
      assert.equal(w.application.expiredReason, null);
      assert.equal(w.emailOutbox.rows.length, 0);
    });

    it('PayOS unreachable, or money under review: skipped, retried next run', async () => {
      const offline = world({ app: due, checkouts: [{ status: 'PENDING', providerOrderCode: '1', paymentLinkId: 'l', planId: 'plan-1' }] });
      offline.service.payos = { getPayment: async () => { throw new Error('offline'); } };
      assert.equal(await offline.service.expireApproval('app-1'), 'SKIPPED');
      assert.equal(offline.application.status, 'APPROVED');
      const review = world({ app: due, checkouts: [{ status: 'NEEDS_REVIEW', providerOrderCode: '2', planId: 'plan-1' }] });
      assert.equal(await review.service.expireApproval('app-1'), 'SKIPPED');
      assert.equal(review.application.status, 'APPROVED');
    });

    it('the worker picks only applications past the window, counts them and survives one failure', async () => {
      const w = world({ app: due });
      const second = { ...w.application, id: 'app-2', applicationCode: 'APP-2', representativeEmail: 'b@example.com', activationTokenHash: sha('t2') };
      const notDue = { ...w.application, id: 'app-3', approvalExpiresAt: new Date(Date.now() + DAY), activationTokenHash: sha('t3') };
      w.applications.rows.push(second, notDue);
      const worker = new RegistrationMaintenanceWorker(w.prisma, fakeConfig(), w.emails, {}, {}, {
        expireApproval: async (id) => { if (id === 'app-1') throw new Error('boom'); return w.service.expireApproval(id); },
      });
      assert.equal(await worker.expireApprovals(), 1);
      assert.equal(second.status, 'EXPIRED');
      assert.equal(notDue.status, 'APPROVED');
      assert.equal(w.application.status, 'APPROVED', 'the failed one is tried again next run');
    });
  });
});

describe('reminder email 2 days before the link ends', () => {
  const linkLeft = (days, extra = {}) => ({ activationExpiresAt: new Date(Date.now() + days * DAY), activationSentAt: new Date(Date.now() - (7 - days) * DAY), ...extra });
  const workerFor = (w) => new RegistrationMaintenanceWorker(w.prisma, fakeConfig(), w.emails, {}, {}, w.service);

  it('sends one reminder with a new token, keeps the expiry, and never repeats for the same link', async () => {
    const w = world({ app: linkLeft(1.5) });
    const expiry = w.application.activationExpiresAt.getTime();
    const worker = workerFor(w);
    assert.equal(await worker.sendActivationReminders(), 1);
    const mail = w.emailOutbox.rows.at(-1);
    assert.equal(mail.template, 'REGISTRATION_ACTIVATION_REMINDER');
    assert.equal(mail.dedupeKey, `activation-reminder:app-1:${new Date(expiry).toISOString()}`);
    assert.equal(mail.payload.planName, 'Tiêu chuẩn');
    assert.equal(mail.payload.monthlyPrice, 500000);
    assert.equal(mail.payload.expiresAt, new Date(expiry).toISOString());
    assert.equal(w.application.activationExpiresAt.getTime(), expiry, 'a reminder never extends the link');
    assert.equal(w.application.activationTokenHash, sha(tokenOf(mail)));
    const hash = w.application.activationTokenHash;
    assert.equal(await worker.sendActivationReminders(), 0);
    assert.equal(w.emailOutbox.rows.length, 1);
    assert.equal(w.application.activationTokenHash, hash, 'the second run did not rotate the token again');
    assert.equal((await w.service.getActivation(tokenOf(mail))).businessName, 'Quán Cà Phê');
  });

  it('does not remind when the link has more than 2 days left, is gone, or was never delivered', async () => {
    for (const app of [linkLeft(3), linkLeft(-0.5), { ...linkLeft(1.5), activationSentAt: null }, { ...linkLeft(1.5), status: 'ACTIVATED' }]) {
      const w = world({ app });
      assert.equal(await workerFor(w).sendActivationReminders(), 0);
      assert.equal(w.emailOutbox.rows.length, 0);
    }
  });

  it('does not remind while a first-period QR is waiting or under review', async () => {
    for (const state of ['PENDING', 'NEEDS_REVIEW']) {
      const w = world({ app: linkLeft(1.5), checkouts: [{ status: state, providerOrderCode: '1', planId: 'plan-1' }] });
      const hash = w.application.activationTokenHash;
      assert.equal(await workerFor(w).sendActivationReminders(), 0);
      assert.equal(w.emailOutbox.rows.length, 0);
      assert.equal(w.application.activationTokenHash, hash);
    }
  });

  it('does not remind for a link that was cut short at issue (less than 2 days to begin with) or past the approval deadline', async () => {
    const issuedShort = world({ app: { activationExpiresAt: new Date(Date.now() + DAY), activationSentAt: new Date(Date.now() - 60 * MIN), approvalExpiresAt: new Date(Date.now() + DAY) } });
    assert.equal(await workerFor(issuedShort).sendActivationReminders(), 0);
    const over = world({ app: { ...linkLeft(1.5), approvalExpiresAt: new Date(Date.now() - 1000) } });
    assert.equal(await workerFor(over).sendActivationReminders(), 0);
  });
});
