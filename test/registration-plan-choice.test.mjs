import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Prisma } from '../dist/generated/prisma/client.js';
import { PlatformAdminService } from '../dist/modules/platform-admin/platform-admin.service.js';

const basic = { id: 'basic', code: 'BASIC', name: 'Basic', isActive: true, monthlyPrice: new Prisma.Decimal(300000), maxBranches: 2, maxAccounts: 10 };
const trial = { ...basic, id: 'trial', code: 'TRIAL', name: 'Dùng thử 14 ngày', monthlyPrice: new Prisma.Decimal(0) };
const checklist = { mstActive: true, businessNameMatches: true, representativeMatchesId: true, idCardValid: true, noDuplicateConcern: true };

function service(prisma) {
  return new PlatformAdminService(prisma, {}, {}, {}, {}, {});
}

it('does not let approval replace the plan chosen by the applicant', async () => {
  const prisma = { registrationApplication: { findUnique: async () => ({ id: 'application-1', status: 'PENDING', requestedPlanId: 'basic' }) } };
  await assert.rejects(() => service(prisma).approveRegistrationApplication('application-1', { planId: 'other-plan', checklist }, 'admin-1'), /plan selected by the applicant/);
});

it('does not approve the free trial plan: the trial is only chosen on the activation page', async () => {
  const prisma = {
    registrationApplication: { findUnique: async () => ({ id: 'application-1', status: 'PENDING', requestedPlanId: 'trial' }) },
    servicePlan: { findFirst: async () => trial },
  };
  await assert.rejects(() => service(prisma).approveRegistrationApplication('application-1', { checklist }, 'admin-1'), /paid plan/);
});

it('does not start a PayOS checkout when the approved plan is free', async () => {
  const prisma = { registrationApplication: { findUnique: async () => ({ id: 'application-1', status: 'APPROVED', requestedPlanId: 'trial', approvedPlan: trial, activationTokenHash: 'token-hash', activationExpiresAt: new Date(Date.now() + 86_400_000) }) } };
  await assert.rejects(() => service(prisma).createActivationCheckout('token'), /Approved paid plan is unavailable/);
});

it('lets an application with a paid plan choose the trial on the activation page (no legacy plan coupling)', async () => {
  // activateTrial no longer requires the trial to have been requested at submission; it fails later for other reasons only.
  let reachedTransaction = false;
  const prisma = {
    registrationApplication: { findUnique: async () => ({ id: 'application-1', status: 'APPROVED', requestedPlanId: 'basic', approvedPlan: basic, approvedPlanId: 'basic', activationTokenHash: 'x', activationExpiresAt: new Date(Date.now() + 86_400_000) }) },
    servicePlan: { findUnique: async () => basic, upsert: async () => trial },
    $transaction: async () => { reachedTransaction = true; throw new Error('stop'); },
  };
  await assert.rejects(() => service(prisma).activateTrial('token'), /stop/);
  assert.equal(reachedTransaction, true);
});
