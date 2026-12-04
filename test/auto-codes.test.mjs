import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { codeFromName, randomCode, uniqueCode } from '../dist/common/auto-code.js';
import { CreateBranchDto } from '../dist/modules/branches/dto/branch.dto.js';
import { CreateMenuItemDto, CreateMenuOptionDto, CreateMenuOptionGroupDto } from '../dist/modules/menu/dto/menu.dto.js';
import { BranchesService } from '../dist/modules/branches/branches.service.js';
import { MenuService } from '../dist/modules/menu/menu.service.js';

const owner = { id: 'u', ownerId: 'o', role: 'OWNER' };
const opts = { whitelist: true, forbidNonWhitelisted: true };

describe('code helpers', () => {
  it('codeFromName strips Vietnamese marks and keeps well-known names', () => {
    assert.equal(codeFromName('Topping', 'X'), 'TOPPING');
    assert.equal(codeFromName('Mức đường', 'X'), 'MUC-DUONG');
    assert.equal(codeFromName('Size ly (L)', 'X'), 'SIZE-LY-L');
    assert.equal(codeFromName('  !!  ', 'GROUP'), 'GROUP');
  });
  it('uniqueCode appends -2, -3 … when taken', () => {
    assert.equal(uniqueCode('SIZE', []), 'SIZE');
    assert.equal(uniqueCode('SIZE', ['size', 'SIZE-2']), 'SIZE-3');
  });
  it('randomCode has the prefix and 6 hex characters', () => {
    assert.match(randomCode('CN'), /^CN-[0-9A-F]{6}$/);
  });
});

describe('DTOs no longer require a typed code', () => {
  it('branch, option group and option validate without code', async () => {
    const branch = plainToInstance(CreateBranchDto, { name: 'Chi nhánh 1', addressLine1: '1 Lê Lợi', city: 'Hồ Chí Minh' });
    assert.equal((await validate(branch, opts)).some((e) => e.property === 'code'), false);
    const group = plainToInstance(CreateMenuOptionGroupDto, { name: 'Size' });
    assert.equal((await validate(group, opts)).some((e) => e.property === 'code'), false);
    const option = plainToInstance(CreateMenuOptionDto, { name: 'L', priceDelta: 5000 });
    assert.equal((await validate(option, opts)).some((e) => e.property === 'code'), false);
  });
});

describe('Branch creation generates the branch code', () => {
  function service(existingCodes = []) {
    let created;
    const counts = [];
    const branch = {
      count: async ({ where }) => (counts.push(where), existingCodes.includes(where.code) ? 1 : 0),
      create: async (args) => ((created = args), { id: 'b1', ...args.data }),
    };
    const s = new BranchesService(
      { restaurantChain: { count: async () => 1 }, branch, $transaction: async (work) => work({ branch }) },
      { assertCanManageChain: async () => undefined },
      { getActivePlan: async () => ({}), assertCanAdd: async () => async () => undefined },
    );
    return { s, created: () => created, counts };
  }
  const dto = { name: 'Chi nhánh 1', addressLine1: '1 Lê Lợi', city: 'Hồ Chí Minh' };

  it('omitted code → CN-XXXXXX, checked against all branches (unique platform-wide)', async () => {
    const f = service();
    await f.s.createBranch('chain', dto, owner);
    assert.match(f.created().data.code, /^CN-[0-9A-F]{6}$/);
    assert.deepEqual(Object.keys(f.counts.at(-1)), ['code'], 'generated code is checked without the deletedAt filter');
  });

  it('a code sent by an older client is still honoured', async () => {
    const f = service();
    await f.s.createBranch('chain', { ...dto, code: 'HCM-D1' }, owner);
    assert.equal(f.created().data.code, 'HCM-D1');
  });
});

describe('Option groups and options get codes from their names', () => {
  function menu({ groupCodes = [], optionCodes = [] } = {}) {
    const created = {};
    const tx = {
      menuOptionGroup: {
        findMany: async () => groupCodes.map((code) => ({ code })),
        create: async ({ data }) => ((created.group = data), { id: 'g1', ...data }),
        findFirst: async () => ({ id: 'g1', chainId: 'chain' }),
      },
      menuOption: {
        findMany: async () => optionCodes.map((code) => ({ code })),
        create: async ({ data }) => ((created.option = data), { id: 'o1', ...data }),
      },
      chainAuditLog: { create: async ({ data }) => data },
    };
    const prisma = { ...tx, $transaction: async (work) => work(tx) };
    const s = new MenuService(prisma, { assertCanManageChain: async () => undefined }, { branch: () => undefined });
    return { s, created };
  }

  it('group "Topping" → TOPPING (reports still recognise toppings); duplicate name → TOPPING-2', async () => {
    const a = menu();
    await a.s.createOptionGroup('chain', { name: 'Topping' }, owner);
    assert.equal(a.created.group.code, 'TOPPING');
    const b = menu({ groupCodes: ['TOPPING'] });
    await b.s.createOptionGroup('chain', { name: 'Topping' }, owner);
    assert.equal(b.created.group.code, 'TOPPING-2');
  });

  it('option "Ít đường" → IT-DUONG, unique inside its group', async () => {
    const f = menu({ optionCodes: ['IT-DUONG'] });
    await f.s.createOption('chain', 'g1', { name: 'Ít đường', priceDelta: 0 }, owner);
    assert.equal(f.created.option.code, 'IT-DUONG-2');
  });
});

describe('Menu items get a SKU from their name', () => {
  it('omitted SKU → slug of the name, unique across the platform', async () => {
    let created;
    const prisma = {
      menuItem: {
        findMany: async ({ where }) => (where.sku.startsWith === 'TRA-DAO' ? [{ sku: 'TRA-DAO' }] : []),
        create: async ({ data }) => ((created = data), { id: 'i1', ...data }),
      },
    };
    const s = new MenuService(prisma, { assertCanManageChain: async () => undefined }, { branch: () => undefined });
    s.getCategoryOrFail = async () => ({ id: 'cat' });
    s.getChainBranchIds = async () => [];
    await s.createItem('chain', { categoryId: 'cat', name: 'Trà đào', basePrice: 30000 }, owner);
    assert.equal(created.sku, 'TRA-DAO-2');
    const dtoErrors = await validate(plainToInstance(CreateMenuItemDto, { categoryId: '00000000-0000-4000-8000-000000000000', name: 'Trà đào', basePrice: 30000 }), opts);
    assert.equal(dtoErrors.some((e) => e.property === 'sku'), false);
  });
});
