import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  addonViolation,
  carryOverAddons,
  computeLimits,
  invoiceLines,
  maxSellableExtraBranches,
} from '../dist/modules/subscription/subscription-limits.js';
import { CreateServicePlanDto } from '../dist/modules/platform-admin/dto/platform-admin.dto.js';
import { PlatformAdminService } from '../dist/modules/platform-admin/platform-admin.service.js';

const base = {
  id: 'basic', code: 'BASIC', name: 'Cơ bản', monthlyPrice: 590000, maxBranches: 3, maxAccounts: 30,
  extraBranchPrice: 250000, extraBranchAccounts: 8, extraAccountPackPrice: 50000, extraBranchEnabled: true,
};

describe('Add-on limits come from each plan (Platform Admin sets them)', () => {
  it('pack size and max packs per plan', () => {
    const plan = { ...base, accountPackSize: 10, maxAccountPacks: 2 };
    assert.equal(computeLimits(plan, { extraBranches: 0, accountPacks: 2 }).accountLimit, 50);
    assert.equal(addonViolation(plan, { extraBranches: 0, accountPacks: 3 }, [plan]).error, 'INVALID_ADDON_QUANTITY');
    assert.equal(invoiceLines(plan, { extraBranches: 0, accountPacks: 1 })[1].description, 'Thêm 10 tài khoản');
  });

  it('max extra branches per plan', () => {
    const plan = { ...base, maxExtraBranches: 2, extraBranchPrice: 1000 };
    assert.equal(maxSellableExtraBranches(plan, [plan]), 2);
    const v = addonViolation(plan, { extraBranches: 3, accountPacks: 0 }, [plan]);
    assert.equal(v.error, 'MAX_BRANCHES_EXCEEDED');
    assert.equal(v.maxExtraBranches, 2);
  });

  it('packs switched off are not sold even with a price; carry-over drops them', () => {
    const off = { ...base, extraAccountPackEnabled: false };
    assert.equal(addonViolation(off, { extraBranches: 0, accountPacks: 1 }, [off]).error, 'ADDON_NOT_SOLD');
    assert.equal(carryOverAddons(base, { extraBranches: 0, accountPacks: 2 }, off, [base, off]).selection.accountPacks, 0);
  });

  it('plans without the new fields keep the old behaviour (5 per pack, 4 packs, 10 branches in total)', () => {
    assert.equal(computeLimits(base, { extraBranches: 0, accountPacks: 1 }).accountLimit, 35);
    assert.equal(addonViolation(base, { extraBranches: 0, accountPacks: 5 }, [base]).error, 'INVALID_ADDON_QUANTITY');
    assert.equal(addonViolation(base, { extraBranches: 8, accountPacks: 0 }, [base]).error, 'MAX_BRANCHES_EXCEEDED');
  });
});

describe('Platform Admin plan form rules', () => {
  const plan = { code: 'PRO', name: 'Pro', monthlyPrice: 900000, maxBranches: 3, maxAccounts: 30, brandingEnabled: false, multiBranchComparisonEnabled: false };
  const service = () => {
    let created;
    const prisma = { servicePlan: { create: async ({ data }) => ((created = data), { id: 'p', ...data }) } };
    return { s: new PlatformAdminService(prisma, {}, {}, {}, {}, {}), created: () => created };
  };

  it('DTO accepts the new settings and rejects a pack of 0 accounts', async () => {
    const ok = plainToInstance(CreateServicePlanDto, { ...plan, maxExtraBranches: 2, extraAccountPackEnabled: true, accountPackSize: 10, maxAccountPacks: 3 });
    assert.deepEqual((await validate(ok, { whitelist: true, forbidNonWhitelisted: true })).map((e) => e.property), []);
    const bad = plainToInstance(CreateServicePlanDto, { ...plan, accountPackSize: 0 });
    assert.ok((await validate(bad)).some((e) => e.property === 'accountPackSize'));
  });

  it('switched-on add-on with price 0 is refused instead of silently not sold', async () => {
    const f = service();
    await assert.rejects(f.s.createServicePlan({ ...plan, extraBranchEnabled: true, extraBranchPrice: 0 }), /giá thêm 1 chi nhánh phải lớn hơn 0/);
    await assert.rejects(f.s.createServicePlan({ ...plan, extraAccountPackEnabled: true, extraAccountPackPrice: 0 }), /giá gói phải lớn hơn 0/);
    await f.s.createServicePlan({ ...plan, extraAccountPackEnabled: false, extraAccountPackPrice: 0, accountPackSize: 10, maxAccountPacks: 2 });
    assert.equal(f.created().accountPackSize, 10);
    assert.equal(f.created().maxAccountPacks, 2);
  });
});

describe('Trial plan is a plan of its own', () => {
  const trial = { id: 'trial', code: 'TRIAL', name: 'Dùng thử 14 ngày', monthlyPrice: 0, maxBranches: 3, maxAccounts: 30, extraBranchEnabled: false, extraAccountPackEnabled: false, isActive: true };
  const service = (existing) => {
    const saved = [];
    const prisma = { servicePlan: { count: async () => 1, findUniqueOrThrow: async () => existing, update: async ({ data }) => (saved.push(data), { ...existing, ...data }) } };
    return { s: new PlatformAdminService(prisma, {}, {}, {}, {}, {}), saved };
  };

  it('admins edit its name, limits, features and sale switch', async () => {
    const f = service(trial);
    const dto = { code: 'TRIAL', name: 'Trải nghiệm', monthlyPrice: 0, maxBranches: 1, maxAccounts: 5, brandingEnabled: false, multiBranchComparisonEnabled: false, extraBranchEnabled: false, extraAccountPackEnabled: false, isActive: false };
    await f.s.updateServicePlan('trial', dto);
    assert.deepEqual(f.saved, [dto]);
  });

  it('keeps its code and stays free', async () => {
    const f = service(trial);
    await assert.rejects(f.s.updateServicePlan('trial', { code: 'FREE' }), /Không đổi được mã/);
    await assert.rejects(f.s.updateServicePlan('trial', { monthlyPrice: 1000 }), /luôn miễn phí/);
    assert.equal(f.saved.length, 0);
  });

  it('saves add-on settings under the same price rules as other plans', async () => {
    const f = service(trial);
    const dto = { extraBranchEnabled: true, extraBranchPrice: 50000, maxExtraBranches: 2, extraAccountPackEnabled: true, extraAccountPackPrice: 5000 };
    await f.s.updateServicePlan('trial', dto);
    assert.deepEqual(f.saved, [dto]);
    await assert.rejects(f.s.updateServicePlan('trial', { extraBranchEnabled: true, extraBranchPrice: 0 }), /lớn hơn 0/);
    assert.equal(f.saved.length, 1);
  });

  it('no other plan can take the TRIAL code', async () => {
    const f = service({ ...base, extraAccountPackEnabled: true });
    await assert.rejects(f.s.updateServicePlan('basic', { code: 'TRIAL' }), /TRIAL/);
    assert.equal(f.saved.length, 0);
  });
});
