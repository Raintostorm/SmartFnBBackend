import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BranchStatus, Prisma, UserStatus } from '../dist/generated/prisma/client.js';
import { AppRole } from '../dist/modules/auth/app-role.enum.js';
import { AuthService } from '../dist/modules/auth/auth.service.js';
import { BranchesService } from '../dist/modules/branches/branches.service.js';
import { BrandingService } from '../dist/modules/branding/branding.service.js';
import { EmployeesService } from '../dist/modules/employees/employees.service.js';
import { MenuService } from '../dist/modules/menu/menu.service.js';
import { ReportsService } from '../dist/modules/reports/reports.service.js';

const owner = {
  id: 'user-owner',
  email: 'owner@example.com',
  phone: null,
  role: AppRole.OWNER,
  sessionId: 'session-id',
  employeeId: null,
  ownerId: 'owner-id',
  branchId: null,
};

function weeklyHours(openTime, closeTime, isClosed = false) {
  return Array.from({ length: 7 }, (_unused, dayOfWeek) => ({
    dayOfWeek,
    openTime,
    closeTime,
    isClosed,
  }));
}

function branchWithHours(overrides = {}) {
  return {
    status: BranchStatus.ACTIVE,
    timezone: 'UTC',
    operatingHours: weeklyHours('08:00', '22:00'),
    specialHours: [],
    ...overrides,
  };
}

describe('Branch creation seeds opening hours', () => {
  function serviceFor(captured) {
    const branch = {
      count: async () => 0,
      create: async (args) => {
        captured.args = args;
        return { id: 'branch-new' };
      },
    };
    return new BranchesService(
      {
        restaurantChain: { count: async () => 1 },
        branch,
        $transaction: async (work) => work({ branch }),
      },
      { assertCanManageChain: async () => undefined },
      {
        getActivePlan: async () => ({}),
        assertCanAdd: async () => async (id) => {
          captured.reserved = id;
        },
      },
    );
  }

  it('applies one open/close pair to all seven days', async () => {
    const captured = {};
    await serviceFor(captured).createBranch(
      'chain-one',
      {
        code: 'HCM-D1',
        name: 'Chi nhánh 1',
        addressLine1: '1 Nguyễn Huệ',
        city: 'Hồ Chí Minh',
        openTime: '08:00',
        closeTime: '22:00',
      },
      owner,
    );

    assert.equal(captured.reserved, 'branch-new', 'quota slot recorded inside the same transaction');
    const created = captured.args.data.operatingHours.create;
    assert.equal(created.length, 7);
    assert.deepEqual(
      created.map(({ dayOfWeek }) => dayOfWeek),
      [0, 1, 2, 3, 4, 5, 6],
    );
    assert.ok(created.every(({ openTime }) => openTime === '08:00'));
    // The hour fields must not leak into the branch row itself.
    assert.equal(captured.args.data.openTime, undefined);
    assert.equal(captured.args.data.closeTime, undefined);
  });

  it('creates a branch without hours when neither time is given', async () => {
    const captured = {};
    await serviceFor(captured).createBranch(
      'chain-one',
      { code: 'HCM-D2', name: 'Chi nhánh 2', addressLine1: '2 Lê Lợi', city: 'Hồ Chí Minh' },
      owner,
    );
    assert.equal(captured.args.data.operatingHours, undefined);
  });

  it('rejects an opening time without a closing time', async () => {
    await assert.rejects(
      serviceFor({}).createBranch(
        'chain-one',
        {
          code: 'HCM-D3',
          name: 'Chi nhánh 3',
          addressLine1: '3 Hàm Nghi',
          city: 'Hồ Chí Minh',
          openTime: '08:00',
        },
        owner,
      ),
      (error) => error?.getStatus?.() === 400,
    );
  });
});

describe('Branch overview open state', () => {
  const service = new BranchesService({}, {}, {});
  const resolve = (branch, iso) => service.resolveOpenState(branch, new Date(iso));

  it('reports a branch open inside its hours', () => {
    const state = resolve(branchWithHours(), '2026-09-18T10:00:00.000Z');
    assert.equal(state.isOpenNow, true);
    assert.equal(state.reason, 'OPEN');
    assert.equal(state.source, 'WEEKLY');
    assert.equal(state.localTime, '10:00');
  });

  it('reports a branch closed outside its hours', () => {
    const state = resolve(branchWithHours(), '2026-09-18T23:30:00.000Z');
    assert.equal(state.isOpenNow, false);
    assert.equal(state.reason, 'OUTSIDE_HOURS');
  });

  it('treats a closing time before the opening time as an overnight shift', () => {
    const overnight = branchWithHours({ operatingHours: weeklyHours('22:00', '02:00') });
    assert.equal(resolve(overnight, '2026-09-18T23:30:00.000Z').isOpenNow, true);
    assert.equal(resolve(overnight, '2026-09-18T01:00:00.000Z').isOpenNow, true);
    assert.equal(resolve(overnight, '2026-09-18T03:00:00.000Z').isOpenNow, false);
  });

  it('lets a special hour override the weekly schedule', () => {
    const state = resolve(
      branchWithHours({
        specialHours: [
          {
            date: new Date('2026-09-18T00:00:00.000Z'),
            openTime: null,
            closeTime: null,
            isClosed: true,
            note: 'Nghỉ lễ',
          },
        ],
      }),
      '2026-09-18T10:00:00.000Z',
    );
    assert.equal(state.isOpenNow, false);
    assert.equal(state.reason, 'CLOSED_TODAY');
    assert.equal(state.source, 'SPECIAL_HOUR');
    assert.equal(state.note, 'Nghỉ lễ');
  });

  it('ignores a special hour dated for another day', () => {
    const state = resolve(
      branchWithHours({
        specialHours: [
          {
            date: new Date('2026-09-19T00:00:00.000Z'),
            openTime: null,
            closeTime: null,
            isClosed: true,
            note: 'Nghỉ lễ',
          },
        ],
      }),
      '2026-09-18T10:00:00.000Z',
    );
    assert.equal(state.isOpenNow, true);
    assert.equal(state.source, 'WEEKLY');
  });

  it('never reports a suspended or closed branch as open', () => {
    for (const status of [BranchStatus.MAINTENANCE, BranchStatus.INACTIVE]) {
      const state = resolve(branchWithHours({ status }), '2026-09-18T10:00:00.000Z');
      assert.equal(state.isOpenNow, false);
      assert.equal(state.reason, `BRANCH_${status}`);
    }
  });

  it('reports NO_SCHEDULE when the branch has no hours at all', () => {
    const state = resolve(branchWithHours({ operatingHours: [] }), '2026-09-18T10:00:00.000Z');
    assert.equal(state.isOpenNow, false);
    assert.equal(state.reason, 'NO_SCHEDULE');
  });

  it('resolves the local day in the branch timezone, not UTC', () => {
    // 23:30Z on the 18th is already 06:30 on the 19th in Ho Chi Minh City.
    const state = resolve(
      branchWithHours({ timezone: 'Asia/Ho_Chi_Minh' }),
      '2026-09-18T23:30:00.000Z',
    );
    assert.equal(state.localDate, '2026-09-19');
    assert.equal(state.localTime, '06:30');
  });
});

describe('Owner staff administration', () => {
  it('authenticates a numeric-password staff username case-insensitively', async () => {
    let lookedUp;
    const staff = {
      id: 'staff-user',
      email: 'cashier_01',
      passwordHash: 'hashed-password',
      status: UserStatus.ACTIVE,
      deletedAt: null,
      role: { code: AppRole.CASHIER },
    };
    const auth = new AuthService(
      {
        findByEmailForAuth: async (value) => {
          lookedUp = value;
          return staff;
        },
        updateLastLogin: async () => undefined,
      },
      {},
      {},
      { getOrThrow: () => 'test-secret' },
      { verify: async (hash, password) => hash === 'hashed-password' && password === '12345678' },
    );
    auth.createSession = async (user) => ({ user: { email: user.email } });
    const result = await auth.login({ email: ' CASHIER_01 ', password: '12345678' }, {});
    assert.equal(lookedUp, 'cashier_01');
    assert.equal(result.user.email, 'cashier_01');
  });

  it('locks a repeatedly invalid password setup token on the fifth attempt', async () => {
    let attempt = null;
    const auth = new AuthService(
      {},
      {
        passwordSetupAttempt: {
          findUnique: async () => attempt,
          upsert: async ({ create, update }) => {
            attempt = attempt ? { ...attempt, ...update } : create;
            return attempt;
          },
        },
        passwordSetupToken: { findFirst: async () => null },
      },
      {},
      { getOrThrow: () => 'test-secret' },
      {},
    );
    const dto = { token: 'x'.repeat(32), password: 'StrongPass123' };
    for (let index = 1; index < 5; index += 1) {
      await assert.rejects(auth.setupPassword(dto), (error) => error?.getStatus?.() === 401);
    }
    await assert.rejects(auth.setupPassword(dto), (error) => {
      assert.equal(error.getStatus(), 429);
      assert.equal(error.getResponse().error, 'PASSWORD_SETUP_ATTEMPTS_EXCEEDED');
      return true;
    });
    assert.equal(attempt.failedAttempts, 5);
    assert.ok(attempt.lockedUntil instanceof Date);
  });

  it('removes direct-password creation entry points', () => {
    assert.equal(EmployeesService.prototype.createDirectAccount, undefined);
    assert.equal(AuthService.prototype.registerManager, undefined);
    assert.equal(AuthService.prototype.registerStaff, undefined);
  });

  it('no longer lets a Brand Manager set a Store Manager password directly (BR-54, BR-56)', () => {
    const service = new EmployeesService({}, {}, {}, {});
    assert.equal(typeof service.setDirectPassword, 'undefined');
  });

  it('moves a legacy username-only Store Manager to email onboarding through the shared policy', async () => {
    let call;
    const service = new EmployeesService(
      { employee: { findFirst: async () => ({ id: 'employee-one', user: { id: 'staff-user', email: 'manager_1', role: { code: AppRole.MANAGER } } }) } },
      { getAccessibleBranchIds: async () => ['branch-one'] },
      {},
      { attachLegacyEmail: async (...args) => { call = args; return { emailStatus: 'SENT' }; } },
    );
    await service.attachLegacyManagerEmail(owner, 'employee-one', 'an@example.com', 'Chuyển sang đăng nhập email', '10.0.0.1');
    assert.deepEqual(call.slice(1), ['employee-one', 'an@example.com', 'Chuyển sang đăng nhập email', '10.0.0.1']);
  });

  it('routes the legacy manager invitation through shared email onboarding', async () => {
    let input;
    const service = new EmployeesService({}, {}, {}, { invite: async (actor, dto) => { input = dto; return { emailStatus: 'PENDING' }; } });
    await service.inviteManager(owner, { branchId: 'branch-one', name: 'Nguyen An', email: 'an@example.com' });
    assert.equal(input.role, AppRole.MANAGER);
    assert.equal(input.firstName, 'Nguyen');
    assert.equal(input.lastName, 'An');
  });

  function employeesServiceFor(roleCode) {
    return new EmployeesService(
      {
        employee: {
          findFirst: async () => ({
            id: 'employee-one',
            employeeCode: 'M-001',
            firstName: 'An',
            lastName: 'Nguyen',
            branch: { id: 'branch-one', name: 'Chi nhánh 1', chainId: 'chain-one' },
            user: { id: 'user-target', email: 'target@example.com', role: { code: roleCode } },
          }),
        },
      },
      { getAccessibleBranchIds: async () => ['branch-one'] },
    );
  }

  it('refuses to lock a WAITER account', async () => {
    await assert.rejects(
      employeesServiceFor('WAITER').updateManagerAccountStatus(owner, 'employee-one', {
        status: UserStatus.SUSPENDED,
      }),
      (error) => error?.getStatus?.() === 403,
    );
  });

  it('refuses to reset a KITCHEN password', async () => {
    await assert.rejects(
      employeesServiceFor('KITCHEN').resetManagerPassword(owner, 'employee-one'),
      (error) => error?.getStatus?.() === 403,
    );
  });

  it('rejects a branch filter outside the owner scope', async () => {
    const service = new EmployeesService(
      {},
      { getAccessibleBranchIds: async () => ['branch-one'] },
    );
    await assert.rejects(
      service.listEmployees(owner, { branchId: 'branch-other', page: 1, limit: 20 }),
      (error) => error?.getStatus?.() === 403,
    );
  });

  it('denies staff administration to a MANAGER', async () => {
    const service = new EmployeesService({}, {});
    await assert.rejects(
      service.listEmployees({ ...owner, role: AppRole.MANAGER }, { page: 1, limit: 20 }),
      (error) => error?.getStatus?.() === 403,
    );
  });
});

describe('Owner branding logo upload', () => {
  function serviceFor(captured) {
    const chain = {
      id: 'chain-one',
      name: 'Smart F&B',
      logoUrl: null,
      branding: null,
    };
    const transaction = {
      businessBranding: {
        upsert: async ({ create, update }) => {
          const logoUrl = update.logoUrl ?? create.logoUrl;
          captured.logoUrl = logoUrl;
          return { chainId: chain.id, displayName: chain.name, logoUrl };
        },
      },
      restaurantChain: { update: async () => undefined },
      chainAuditLog: { create: async ({ data }) => { (captured.audits ??= []).push(data); } },
    };
    return new BrandingService(
      {
        restaurantChain: { findFirst: async () => chain },
        $transaction: async (action) => action(transaction),
      },
      { assertCanManageChain: async () => undefined },
      { assertFeatureEnabled: async () => undefined },
    );
  }

  it('stores a PNG and updates branding with its public URL', async () => {
    const previousUploadDirectory = process.env.UPLOAD_DIR;
    const uploadDirectory = await mkdtemp(join(tmpdir(), 'smart-fnb-branding-'));
    process.env.UPLOAD_DIR = uploadDirectory;
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const captured = {};
      const result = await serviceFor(captured).uploadLogo(
        'chain-one',
        { buffer: png, mimetype: 'image/png', size: png.length },
        owner,
      );

      assert.match(result.logoUrl, /^\/uploads\/branding\/chain-one-.+\.png$/);
      assert.equal(captured.logoUrl, result.logoUrl);
      assert.equal(captured.audits?.[0]?.action, 'BRANDING_LOGO_UPLOADED');
      assert.deepEqual(captured.audits[0].after, { logoUrl: result.logoUrl });
      const fileName = result.logoUrl.split('/').at(-1);
      assert.deepEqual(await readFile(join(uploadDirectory, 'branding', fileName)), png);
    } finally {
      if (previousUploadDirectory === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = previousUploadDirectory;
      await rm(uploadDirectory, { recursive: true, force: true });
    }
  });

  it('rejects a file whose content does not match its image MIME type', async () => {
    await assert.rejects(
      serviceFor({}).uploadLogo(
        'chain-one',
        { buffer: Buffer.from('not-an-image'), mimetype: 'image/png', size: 12 },
        owner,
      ),
      (error) => error?.getStatus?.() === 400,
    );
  });
});

describe('Chain menu boundaries', () => {
  it('uploads a menu PNG and rejects mismatched image content', async () => {
    const previousDirectory = process.env.UPLOAD_DIR;
    const uploadDirectory = await mkdtemp(join(tmpdir(), 'smart-fnb-menu-'));
    process.env.UPLOAD_DIR = uploadDirectory;
    const saved = { imageUrl: null };
    const service = new MenuService(
      {
        menuItem: {
          findFirst: async () => ({ id: 'item-one', imageUrl: saved.imageUrl }),
          update: async ({ data }) => ({
            id: 'item-one',
            imageUrl: (saved.imageUrl = data.imageUrl),
          }),
        },
      },
      { assertCanManageChain: async () => undefined },
    );
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const result = await service.uploadItemImage(
        'chain-one',
        'item-one',
        { buffer: png, mimetype: 'image/png', size: png.length },
        owner,
      );
      assert.match(result.imageUrl, /^\/uploads\/menu\/chain-one-item-one-.+\.png$/);
      assert.deepEqual(
        await readFile(join(uploadDirectory, 'menu', result.imageUrl.split('/').at(-1))),
        png,
      );
      await assert.rejects(
        service.uploadItemImage(
          'chain-one',
          'item-one',
          { buffer: Buffer.from('bad'), mimetype: 'image/png', size: 3 },
          owner,
        ),
        (error) => error?.getStatus?.() === 400,
      );
    } finally {
      if (previousDirectory === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = previousDirectory;
      await rm(uploadDirectory, { recursive: true, force: true });
    }
  });
  it('returns branch availability with true as the default for untouched options', async () => {
    const service = new MenuService(
      {
        branch: { findFirst: async () => ({ id: 'branch-one' }) },
        menuOption: {
          findMany: async () => [
            { id: 'size-m', branchAvailability: [] },
            { id: 'size-l', branchAvailability: [{ isAvailable: false }] },
          ],
        },
      },
      { assertCanManageChain: async () => undefined },
    );
    assert.deepEqual(await service.listBranchOptionStates('chain-one', 'branch-one', owner), [
      { branchId: 'branch-one', optionId: 'size-m', isAvailable: true },
      { branchId: 'branch-one', optionId: 'size-l', isAvailable: false },
    ]);
  });

  it('creates a required option group with normalized selection rules', async () => {
    const captured = {};
    const service = new MenuService(
      {
        $transaction(callback) { return callback(this); },
        chainAuditLog: { create: async ({ data }) => { captured.audit = data; } },
        menuOptionGroup: {
          create: async (args) => {
            captured.args = args;
            return { id: 'size-group', ...args.data, options: [] };
          },
        },
      },
      { assertCanManageChain: async () => undefined },
    );

    await service.createOptionGroup(
      'chain-one',
      { code: 'SIZE', name: 'Kích cỡ', isRequired: true },
      owner,
    );

    assert.equal(captured.args.data.chainId, 'chain-one');
    assert.equal(captured.audit.action, 'OPTION_GROUP_CREATED');
    assert.equal(captured.args.data.isRequired, true);
    assert.equal(captured.args.data.minSelections, 1);
    assert.equal(captured.args.data.maxSelections, 1);
  });

  it('rejects inconsistent option-group selection rules', async () => {
    const service = new MenuService({}, { assertCanManageChain: async () => undefined });
    await assert.rejects(
      service.createOptionGroup(
        'chain-one',
        {
          code: 'TOPPING',
          name: 'Topping',
          isRequired: true,
          minSelections: 2,
          maxSelections: 1,
        },
        owner,
      ),
      (error) => error?.getStatus?.() === 400,
    );
  });

  it('replaces item option groups and preserves the submitted order', async () => {
    const operations = [];
    const transaction = {
      $queryRaw: async () => [],
      chainAuditLog: { create: async ({ data }) => operations.push({ type: 'audit', data }) },
      menuItemOptionGroup: {
        findMany: async () => [{ groupId: 'size-group' }],
        deleteMany: async (args) => operations.push({ type: 'deleteMany', args }),
        upsert: async (args) => operations.push({ type: 'upsert', args }),
      },
    };
    const service = new MenuService(
      {
        menuItem: { findFirst: async () => ({ id: 'item-one' }) },
        menuOptionGroup: {
          findMany: async () => [{ id: 'sugar-group' }, { id: 'size-group' }],
        },
        menuItemOptionGroup: { findMany: async () => [] },
        $transaction: async (action) => action(transaction),
      },
      { assertCanManageChain: async () => undefined },
    );

    await service.setItemOptionGroups(
      'chain-one',
      'item-one',
      { optionGroupIds: ['size-group', 'sugar-group'] },
      owner,
    );

    assert.deepEqual(
      operations
        .filter(({ type }) => type === 'upsert')
        .map(({ args }) => ({
          groupId: args.create.groupId,
          displayOrder: args.create.displayOrder,
        })),
      [
        { groupId: 'size-group', displayOrder: 0 },
        { groupId: 'sugar-group', displayOrder: 1 },
      ],
    );
  });

  it('rejects branches that belong to another chain', async () => {
    const service = new MenuService(
      {
        menuItem: {
          findFirst: async () => ({ id: 'item-one', sku: 'RICE', name: 'Cơm', isActive: true }),
        },
        // Only one of the two requested branches is inside the chain.
        branch: { findMany: async () => [{ id: 'branch-one' }] },
      },
      { assertCanManageChain: async () => undefined },
    );

    await assert.rejects(
      service.setItemBranches('chain-one', 'item-one', {
        branchIds: ['branch-one', 'branch-foreign'],
      }),
      (error) => {
        assert.equal(error.getStatus(), 400);
        assert.match(error.message, /branch-foreign/);
        return true;
      },
    );
  });

  it('refuses a branch availability update with no fields', async () => {
    const service = new MenuService({}, { assertCanManageBranch: async () => undefined });
    await assert.rejects(
      service.updateBranchMenuItem('branch-one', 'item-one', {}, owner),
      (error) => error?.getStatus?.() === 400,
    );
  });

  it('tells every branch carrying an item when the chain switches it off', async () => {
    const events = [];
    const service = new MenuService(
      {
        menuItem: {
          findFirst: async () => ({ id: 'item-one', sku: 'RICE', name: 'Cơm', isActive: true }),
          update: async () => ({ id: 'item-one', isActive: false }),
        },
        branchMenuItem: {
          findMany: async () => [{ branchId: 'branch-one' }, { branchId: 'branch-two' }],
        },
      },
      { assertCanManageChain: async () => undefined },
      { branch: (branchId, type, data) => events.push({ branchId, type, data }) },
    );

    await service.setItemActive('chain-one', 'item-one', { isActive: false }, owner);

    assert.deepEqual(events, [
      { branchId: 'branch-one', type: 'menu.availability.changed', data: { menuItemId: 'item-one', isActive: false } },
      { branchId: 'branch-two', type: 'menu.availability.changed', data: { menuItemId: 'item-one', isActive: false } },
    ]);
  });
});

describe('Report range validation', () => {
  const service = new ReportsService({}, {}, { assertFeatureEnabled: async () => undefined });

  it('defaults to the last 30 days', () => {
    const { fromDate, toDate } = service.resolveRange({ to: '2026-09-30' }, 'UTC');
    assert.equal(fromDate, '2026-09-01');
    assert.equal(toDate, '2026-09-30');
  });

  it('keeps the end date inclusive', () => {
    const { from, to } = service.resolveRange({ from: '2026-09-18', to: '2026-09-18' }, 'UTC');
    assert.equal(from.toISOString(), '2026-09-18T00:00:00.000Z');
    assert.equal(to.toISOString(), '2026-09-19T00:00:00.000Z');
  });

  it('anchors the range to midnight in the chain timezone, not UTC', () => {
    // Without this, a 17:00Z order on the 18th lands in the 19th bucket and
    // falls outside the range it was filtered by.
    const { from, to } = service.resolveRange(
      { from: '2026-09-18', to: '2026-09-18' },
      'Asia/Ho_Chi_Minh',
    );
    assert.equal(from.toISOString(), '2026-09-17T17:00:00.000Z');
    assert.equal(to.toISOString(), '2026-09-18T17:00:00.000Z');
  });

  it('rejects an inverted range', () => {
    assert.throws(
      () => service.resolveRange({ from: '2026-09-30', to: '2026-09-01' }, 'UTC'),
      (error) => error?.getStatus?.() === 400,
    );
  });

  it('rejects a range longer than a year', () => {
    assert.throws(
      () => service.resolveRange({ from: '2020-01-01', to: '2026-09-01' }, 'UTC'),
      (error) => error?.getStatus?.() === 400,
    );
  });

  it('denies chain reports to non-owner roles', async () => {
    await assert.rejects(
      service.compareBranches({ ...owner, role: AppRole.MANAGER }, {}),
      (error) => error?.getStatus?.() === 403,
    );
  });

  it('counts paid counter orders even before they are delivered', () => {
    const from = new Date('2026-09-01T00:00:00.000Z');
    const to = new Date('2026-10-01T00:00:00.000Z');
    assert.deepEqual(service.completedOrdersWhere({ branchIds: ['branch-id'], from, to }), {
      branchId: { in: ['branch-id'] },
      type: 'COUNTER_PICKUP',
      paymentStatus: 'PAID',
      paidAt: { gte: from, lt: to },
    });
    assert.deepEqual(service.countableOrdersWhere({ branchIds: ['branch-id'], from, to }), {
      branchId: { in: ['branch-id'] },
      type: 'COUNTER_PICKUP',
      paymentStatus: 'PAID',
      paidAt: { gte: from, lt: to },
      status: { not: 'CANCELLED' },
    });
  });

  it('averages only completed orders, so refunds of earlier days do not distort AOV', async () => {
    let groupCall = 0;
    const report = new ReportsService(
      {
        branch: {
          findMany: async () => [
            {
              id: 'branch-one',
              code: 'B1',
              name: 'Branch 1',
              city: 'HCM',
              chainId: 'chain-one',
              chain: { timezone: 'UTC' },
            },
          ],
        },
        order: {
          groupBy: async () =>
            ++groupCall === 1
              ? [
                  {
                    branchId: 'branch-one',
                    _sum: {
                      totalAmount: new Prisma.Decimal(300),
                      discountAmount: new Prisma.Decimal(0),
                    },
                    _count: { _all: 3 },
                  },
                ]
              : [{ branchId: 'branch-one', _sum: { totalAmount: new Prisma.Decimal(240) }, _count: { _all: 2 } }],
        },
        tableSession: { groupBy: async () => [] },
        $queryRaw: async () => [
          {
            branch_id: 'branch-one',
            refund_amount: '100',
            pending_refund_amount: '0',
            paid_cancellation_count: 1n,
          },
        ],
      },
      { getAccessibleBranchIds: async () => ['branch-one'] },
      { assertFeatureEnabled: async () => undefined },
    );
    const result = await report.compareBranches(owner, {
      from: '2026-10-01',
      to: '2026-10-01',
    });
    assert.equal(result.totals.netRevenue, '200.00');
    assert.equal(result.totals.orderCount, 2);
    // 2 completed orders worth 240 → 120. The 100 refund lowers net revenue (BR-50), not AOV.
    assert.equal(result.totals.averageOrderValue, '120.00');
    assert.equal(result.branches[0].averageOrderValue, '120.00');
  });
});

describe('Report chart buckets', () => {
  const service = new ReportsService({}, {}, { assertFeatureEnabled: async () => undefined });
  const scope = (fromDate, toDate) => ({ fromDate, toDate });

  it('fills every day in the range, including days with no sales', () => {
    const keys = service.buildBucketKeys(scope('2026-09-01', '2026-09-05'), 'day');
    assert.deepEqual(keys, ['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05']);
  });

  it('starts weekly buckets on Monday, matching Postgres date_trunc', () => {
    // 2026-09-03 is a Thursday; its week starts Monday 2026-08-31.
    const keys = service.buildBucketKeys(scope('2026-09-03', '2026-09-20'), 'week');
    assert.deepEqual(keys, ['2026-08-31', '2026-09-07', '2026-09-14']);
  });

  it('starts monthly buckets on the first of the month', () => {
    const keys = service.buildBucketKeys(scope('2026-09-18', '2026-11-02'), 'month');
    assert.deepEqual(keys, ['2026-09-01', '2026-10-01', '2026-11-01']);
  });

  it('never runs past the end of the range', () => {
    const keys = service.buildBucketKeys(scope('2026-09-18', '2026-09-18'), 'day');
    assert.deepEqual(keys, ['2026-09-18']);
  });
});
