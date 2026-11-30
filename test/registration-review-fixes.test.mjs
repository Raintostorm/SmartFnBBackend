import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreateServicePlanDto,
  SubmitRegistrationApplicationDto,
  UpdateServicePlanDto,
} from '../dist/modules/platform-admin/dto/platform-admin.dto.js';
import { PlatformAdminService } from '../dist/modules/platform-admin/platform-admin.service.js';

const opts = { whitelist: true, forbidNonWhitelisted: true };
const errorsOn = async (Dto, body, field) =>
  (await validate(plainToInstance(Dto, body), opts)).filter((e) => e.property === field);

describe('GU01-04: registration tax code format', () => {
  const base = {
    businessName: 'Quan Test',
    representativeName: 'Nguyen Van An',
    representativeEmail: 'an@example.com',
    representativePhone: '0901234567',
    trialRequested: true,
  };
  for (const bad of ['12345', '031234567', '03123456789', '0312345678-01', '03123A5678', '0312345678 001'])
    it(`rejects "${bad}"`, async () => {
      assert.equal((await errorsOn(SubmitRegistrationApplicationDto, { ...base, taxCode: bad }, 'taxCode')).length, 1);
    });
  for (const good of ['0312345678', '0312345678-001', '0312345678001', ' 0312345678 '])
    it(`accepts "${good}"`, async () => {
      assert.deepEqual(await errorsOn(SubmitRegistrationApplicationDto, { ...base, taxCode: good }, 'taxCode'), []);
    });
});

describe('PA04-04: create a plan that is not on sale', () => {
  const plan = {
    code: 'TEST',
    name: '[TEST] Goi kiem thu',
    monthlyPrice: 1000,
    maxBranches: 1,
    maxAccounts: 5,
    multiBranchComparisonEnabled: false,
  };
  it('CreateServicePlanDto accepts isActive (and still defaults when omitted)', async () => {
    const fields = (await validate(plainToInstance(CreateServicePlanDto, { ...plan, isActive: false }), opts)).map((e) => e.property);
    assert.equal(fields.includes('isActive'), false);
    assert.deepEqual(await errorsOn(UpdateServicePlanDto, { isActive: false }, 'isActive'), []);
    assert.equal((await errorsOn(CreateServicePlanDto, { ...plan, isActive: 'no' }, 'isActive')).length, 1);
  });
  it('createServicePlan stores isActive=false', async () => {
    let data;
    const prisma = { servicePlan: { create: async (args) => ((data = args.data), { id: 'p', ...args.data }) } };
    const service = new PlatformAdminService(prisma, {}, {}, {}, {}, {});
    const created = await service.createServicePlan({ ...plan, isActive: false });
    assert.equal(data.isActive, false);
    assert.equal(created.isActive, false);
  });
});

describe('PA01-02: duplicate tax code warning on application detail', () => {
  const application = { id: 'app-b', taxCode: '0312345678-001', approvedChainId: null };
  function serviceWith(rows) {
    const calls = [];
    const prisma = {
      registrationApplication: { findUnique: async () => ({ ...application }) },
      $queryRaw: async (strings, ...values) => {
        calls.push({ sql: strings.join('?'), values });
        return strings.join('').includes('registration_applications') ? rows.applications : rows.businesses;
      },
    };
    return { service: new PlatformAdminService(prisma, {}, {}, {}, {}, {}), calls };
  }

  it('returns other applications and businesses with the same digits, excluding itself', async () => {
    const appA = { id: 'app-a', applicationCode: 'REG-A', businessName: 'A', status: 'APPROVED', createdAt: new Date() };
    const biz = { id: 'chain', code: 'BIZ-1', name: 'A', status: 'ACTIVE' };
    const { service, calls } = serviceWith({ applications: [appA], businesses: [biz] });
    const detail = await service.getRegistrationApplication('app-b');
    assert.deepEqual(detail.taxCodeMatches, { applications: [appA], businesses: [biz] });
    assert.equal(calls.length, 2);
    for (const c of calls) assert.ok(c.values.includes('0312345678001'), 'compares digits only');
    assert.ok(calls[0].values.includes('app-b'), 'excludes the application itself');
  });

  it('skips the lookup when the application has no tax code', async () => {
    application.taxCode = null;
    const { service, calls } = serviceWith({ applications: [], businesses: [] });
    const detail = await service.getRegistrationApplication('app-b');
    assert.deepEqual(detail.taxCodeMatches, { applications: [], businesses: [] });
    assert.equal(calls.length, 0);
    application.taxCode = '0312345678-001';
  });
});
