import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { Prisma } from '../dist/generated/prisma/client.js';
import { CashDrawerService } from '../dist/modules/cash-drawer/cash-drawer.service.js';
import {
  CASH_DRAWER_POLICY,
  denominationTotal,
  drawerTotals,
  needsRecount,
  varianceStatusFor,
} from '../dist/modules/cash-drawer/cash-drawer.policy.js';

const D = (value) => new Prisma.Decimal(value);
const BRANCH = 'branch-1';
const STATION = 'station-1';
const cashier = { id: 'u-c', role: 'CASHIER', branchId: BRANCH, employeeId: 'emp-cashier' };
const manager = { id: 'u-m', role: 'MANAGER', branchId: BRANCH, employeeId: 'emp-manager' };
const otherManager = { id: 'u-m2', role: 'MANAGER', branchId: BRANCH, employeeId: 'emp-manager-2' };
const otherCashier = { id: 'u-c2', role: 'CASHIER', branchId: BRANCH, employeeId: 'emp-cashier-2' };
const CHAIN = 'chain-1';
const owner = { id: 'u-o', role: 'OWNER', ownerId: 'owner-1', branchId: null, employeeId: null };
const strangerOwner = { id: 'u-o2', role: 'OWNER', ownerId: 'owner-2', branchId: null, employeeId: null };

/** Giả lập đủ phần Prisma mà CashDrawerService dùng: so khớp bằng, null, { gte, lt }, { in }. */
function fakeDb() {
  const tables = {
    branch: [{ id: BRANCH, chainId: CHAIN, name: 'Chi nhánh 1', deletedAt: null }],
    posStation: [{ id: STATION, branchId: BRANCH, name: 'Quầy 1', status: 'ACTIVE' }],
    cashDrawerPolicySetting: [],
    owner: [{ id: 'owner-1', firstName: 'Ngô', lastName: 'Hải' }],
    ownerChainAssignment: [{ ownerId: 'owner-1', chainId: CHAIN }],
    cashDrawer: [],
    cashDrawerCount: [],
    cashDrawerMovement: [],
    cashLedgerEntry: [],
    employee: [
      { id: 'emp-cashier', firstName: 'Lê', lastName: 'Bình' },
      { id: 'emp-manager', firstName: 'Trần', lastName: 'Quân' },
      { id: 'emp-manager-2', firstName: 'Phạm', lastName: 'Lan' },
    ],
  };
  // Quan hệ lồng nhau trong where: station → quầy, branch → chi nhánh; chain luôn còn hoạt động.
  const related = {
    station: (row) => tables.posStation.find((s) => s.id === row.stationId),
    branch: (row) => tables.branch.find((b) => b.id === row.branchId),
    chain: () => ({ deletedAt: null }),
  };
  const matches = (row, where = {}) =>
    Object.entries(where).every(([key, cond]) => {
      const value = row[key];
      if (key in related && value === undefined && cond && typeof cond === 'object') {
        const target = related[key](row);
        return Boolean(target) && matches(target, cond);
      }
      if (cond === null) return value === null || value === undefined;
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Prisma.Decimal.isDecimal(cond)) {
        if ('in' in cond) return cond.in.includes(value);
        if ('not' in cond) return cond.not === null ? value !== null && value !== undefined : value !== cond.not;
        if (value === null || value === undefined) return false;
        if ('gt' in cond && !(Number(value) > cond.gt)) return false;
        if ('gte' in cond && !(value >= cond.gte)) return false;
        if ('lt' in cond && !(value < cond.lt)) return false;
        return true;
      }
      return value === cond;
    });
  const sorted = (rows, orderBy, take) => {
    let out = [...rows];
    if (orderBy) {
      const [[key, dir]] = Object.entries(orderBy);
      out.sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * (dir === 'desc' ? -1 : 1));
    }
    return take ? out.slice(0, take) : out;
  };
  const withStation = (row) => ({ ...row, station: tables.posStation.find((s) => s.id === row.stationId) });
  const model = (name, defaults = () => ({})) => ({
    findMany: async ({ where, orderBy, take, include } = {}) =>
      sorted(tables[name].filter((r) => matches(r, where)), orderBy, take).map((r) =>
        include?.station ? withStation(r) : r,
      ),
    findFirst: async ({ where, orderBy } = {}) =>
      sorted(tables[name].filter((r) => matches(r, where)), orderBy)[0] ?? null,
    findUnique: async ({ where }) => tables[name].find((r) => matches(r, where)) ?? null,
    create: async ({ data }) => {
      const row = { id: randomUUID(), createdAt: new Date(), ...defaults(), ...data };
      for (const [key, value] of Object.entries(row)) if (value === Prisma.DbNull) row[key] = null;
      tables[name].push(row);
      return row;
    },
    update: async ({ where, data }) => {
      const row = tables[name].find((r) => matches(r, where));
      for (const [key, value] of Object.entries(data)) row[key] = value === Prisma.DbNull ? null : value;
      return row;
    },
    upsert: async ({ where, create, update }) => {
      const row = tables[name].find((r) => matches(r, where));
      if (row) return Object.assign(row, update, { updatedAt: new Date() });
      const created = { ...create, updatedAt: new Date() };
      tables[name].push(created);
      return created;
    },
    count: async ({ where } = {}) => tables[name].filter((r) => matches(r, where)).length,
  });
  const db = {
    tables,
    posStation: {
      ...model('posStation'),
      findMany: async ({ where }) =>
        tables.posStation
          .filter((r) => matches(r, where))
          .map((s) => ({ ...s, cashDrawer: tables.cashDrawer.find((d) => d.stationId === s.id) ?? null })),
    },
    cashDrawer: model('cashDrawer', () => ({ pendingAttempt: null })),
    cashDrawerCount: model('cashDrawerCount', () => ({
      keptAmount: null,
      handoverAmount: null,
      closedAt: null,
      handoverReceivedAmount: null,
      handoverReceivedAt: null,
      handoverReceivedById: null,
      explanation: null,
      explainedAt: null,
      resolution: null,
      resolutionNote: null,
      resolvedAt: null,
      resolvedById: null,
      resolvedByOwnerId: null,
    })),
    cashDrawerMovement: model('cashDrawerMovement', () => ({
      reviewedByEmployeeId: null,
      reviewNote: null,
      reviewedAt: null,
    })),
    cashLedgerEntry: model('cashLedgerEntry'),
    employee: model('employee'),
    branch: model('branch'),
    cashDrawerPolicySetting: model('cashDrawerPolicySetting'),
    owner: model('owner'),
    ownerChainAssignment: model('ownerChainAssignment'),
    $queryRaw: async () => [],
    $transaction: async (fn) => fn(db),
  };
  return db;
}

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000);
const sale = (amount, minutes, method = 'CASH') => ({
  id: randomUUID(),
  stationId: STATION,
  direction: 'INFLOW',
  paymentMethod: method,
  amount: D(amount),
  occurredAt: minutesAgo(minutes),
  order: { orderCode: 'CTR-1', callNumber: 7 },
  payment: { processedById: 'emp-cashier' },
  refund: null,
});
const refund = (amount, minutes) => ({
  ...sale(amount, minutes),
  direction: 'OUTFLOW',
  payment: null,
  refund: { completedByEmployeeId: 'emp-cashier' },
});

async function setup() {
  const db = fakeDb();
  const service = new CashDrawerService(db);
  await service.managerInit(manager, STATION, { openingAmount: 500_000 });
  // Kỳ bắt đầu một giờ trước để các giao dịch mẫu nằm gọn trong kỳ.
  db.tables.cashDrawer[0].periodStartedAt = minutesAgo(60);
  db.tables.cashLedgerEntry.push(
    sale(85_000, 50),
    sale(120_000, 45, 'PAYOS'),
    refund(40_000, 40),
    // Trước kỳ: không được tính.
    sale(999_000, 120),
  );
  return { db, service };
}

describe('Cash drawer policy', () => {
  it('expected = opening + cash sales − cash refunds + cash in − cash out', () => {
    const totals = drawerTotals({
      opening: 500_000,
      cashSales: [85_000, 230_000],
      cashRefunds: [40_000],
      cashIn: [200_000],
      cashOut: [50_000],
    });
    assert.equal(totals.expected.toNumber(), 925_000);
  });

  it('asks for one recount only, so the expected amount cannot be probed', () => {
    assert.equal(needsRecount(470_000, 495_000, false), true);
    assert.equal(needsRecount(470_000, 495_000, true), false);
    assert.equal(needsRecount(490_000, 495_000, false), false);
  });

  it('auto-accepts small variances and validates denominations', () => {
    assert.equal(varianceStatusFor(-5_000), 'OK');
    assert.equal(varianceStatusFor(-5_001), 'NEEDS_EXPLANATION');
    assert.equal(denominationTotal({ 500000: 1, 10000: 3 }), 530_000);
    assert.equal(denominationTotal({ 300000: 1 }), null);
    assert.equal(denominationTotal({ 1000: -1 }), null);
  });
});

describe('Cash drawer per counter', () => {
  it('runs a full period: blind view, recount, close, handover and resolution', async () => {
    const { db, service } = await setup();
    await service.cashierMovement(cashier, {
      stationId: STATION,
      type: 'CASH_OUT',
      reason: 'OPERATING',
      amount: 50_000,
      note: 'Mua đá',
    });
    const big = await service.cashierMovement(cashier, {
      stationId: STATION,
      type: 'CASH_OUT',
      reason: 'OPERATING',
      amount: 150_000,
      note: 'Sửa máy xay',
    });
    assert.equal(big.needsApproval, true);

    const view = await service.cashierView(cashier, STATION);
    assert.equal(view.expected, null, 'blind count hides the expected amount');
    assert.equal(view.totals, null);
    assert.equal(view.activities.filter((a) => a.status === 'PENDING').length, 1);

    // Dự kiến: 500k + 85k − 40k − 50k = 495k (PayOS và khoản chờ duyệt không tính).
    const first = await service.cashierCount(cashier, { stationId: STATION, amount: 470_000 });
    assert.deepEqual(first, { result: 'RECOUNT_REQUIRED' });
    assert.equal((await service.cashierView(cashier, STATION)).recountPending, true);

    const second = await service.cashierCount(cashier, {
      stationId: STATION,
      amount: 475_000,
      denominations: { 200000: 2, 50000: 1, 20000: 1, 5000: 1 },
    });
    assert.equal(second.result, 'COUNTED');
    assert.equal(second.count.expectedAmount.toNumber(), 495_000);
    assert.equal(second.count.variance.toNumber(), -20_000);
    assert.equal(second.count.varianceStatus, 'NEEDS_EXPLANATION');
    assert.equal(second.count.attempts.length, 2);
    assert.equal(second.count.countedByName, 'Lê Bình');

    await assert.rejects(
      service.cashierCount(cashier, { stationId: STATION, amount: 475_000 }),
      (error) => error.getStatus() === 409,
      'the previous count must be closed first',
    );
    await assert.rejects(
      service.cashierCloseCount(cashier, second.count.id, { keptAmount: 500_000 }),
      (error) => error.getStatus() === 400,
    );
    const closed = await service.cashierCloseCount(cashier, second.count.id, {
      keptAmount: 100_000,
      explanation: 'Thối nhầm 20k cho khách',
    });
    assert.equal(closed.handoverAmount.toNumber(), 375_000);
    assert.equal(closed.varianceStatus, 'EXPLAINED');
    assert.equal(db.tables.cashDrawer[0].openingAmount.toNumber(), 100_000);

    const received = await service.managerReceiveHandover(manager, closed.id, { receivedAmount: 370_000 });
    assert.equal(received.handoverReceivedAmount.toNumber(), 370_000);
    assert.equal(received.handoverReceivedByName, 'Trần Quân');
    await assert.rejects(
      service.managerReceiveHandover(manager, closed.id, { receivedAmount: 370_000 }),
      (error) => error.getStatus() === 409,
    );

    const resolved = await service.managerResolve(manager, closed.id, {
      resolution: 'ACCEPT_LOSS',
      note: 'Chấp nhận hao hụt',
    });
    assert.equal(resolved.varianceStatus, 'RESOLVED');

    // Người chốt xem được giải trình và kết quả xử lý; thu ngân khác cùng quầy chỉ thấy trạng thái.
    const own = (await service.cashierView(cashier, STATION)).counts.find((c) => c.id === closed.id);
    assert.equal(own.countedBySelf, true);
    assert.equal(own.resolution, 'ACCEPT_LOSS');
    assert.equal(own.resolutionNote, 'Chấp nhận hao hụt');
    assert.equal(own.explanation, 'Thối nhầm 20k cho khách');
    const other = (await service.cashierView(otherCashier, STATION)).counts.find((c) => c.id === closed.id);
    assert.equal(other.countedBySelf, false);
    assert.equal(other.varianceStatus, 'RESOLVED');
    assert.equal(other.resolution, null);
    assert.equal(other.resolutionNote, null);
    assert.equal(other.explanation, null);
    assert.equal(other.resolvedByName, null);

    const overview = await service.managerOverview(otherManager);
    assert.equal(overview.drawers[0].totals.expected.toNumber(), 100_000, 'new period starts from the kept amount');
    assert.equal(overview.requests.length, 1);
  });

  it('applies a cash out above the limit only once the Store Manager approves it', async () => {
    const { service } = await setup();
    service.policy = { ...CASH_DRAWER_POLICY, blindCount: false };
    const { movement } = await service.cashierMovement(cashier, {
      stationId: STATION,
      type: 'CASH_OUT',
      reason: 'OPERATING',
      amount: 150_000,
      note: 'Sửa máy xay',
    });
    assert.equal((await service.cashierView(cashier, STATION)).expected.toNumber(), 545_000);
    await assert.rejects(
      service.managerReviewMovement(manager, movement.id, { approve: false }),
      (error) => error.getStatus() === 400,
      'rejecting needs a note',
    );
    await service.managerReviewMovement(manager, movement.id, { approve: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await service.cashierView(cashier, STATION)).expected.toNumber(), 395_000);
  });

  it('keeps cashiers to their reasons and managers away from their own counts', async () => {
    const { db, service } = await setup();
    await assert.rejects(
      service.cashierMovement(cashier, {
        stationId: STATION,
        type: 'CASH_OUT',
        reason: 'SAFE_DROP',
        amount: 100_000,
        note: 'Cất két sắt',
      }),
      (error) => error.getStatus() === 400,
    );
    await assert.rejects(
      service.managerMovement(manager, STATION, {
        type: 'CASH_OUT',
        reason: 'SAFE_DROP',
        amount: 900_000,
        note: 'Cất két sắt',
      }),
      (error) => error.getStatus() === 400,
      'cannot move more than the drawer holds',
    );
    const count = await db.cashDrawerCount.create({
      data: {
        branchId: BRANCH,
        stationId: STATION,
        countedByEmployeeId: manager.employeeId,
        countedByRole: 'MANAGER',
        varianceStatus: 'NEEDS_EXPLANATION',
        countedAmount: D(0),
      },
    });
    await assert.rejects(
      service.managerResolve(manager, count.id, { resolution: 'ACCEPT_LOSS', note: 'Tự duyệt' }),
      (error) => error.getStatus() === 403,
    );
    await assert.rejects(service.cashierView(manager, STATION), (error) => error.getStatus() === 403);
  });

  it('warns when the drawer cannot give the change, without revealing the balance', async () => {
    const { service } = await setup();
    // Dự kiến 545k (500k + 85k − 40k).
    assert.deepEqual(await service.cashierChangeCheck(cashier, STATION, 141_000), { enough: true, lowFloat: false });
    assert.deepEqual(await service.cashierChangeCheck(cashier, STATION, 600_000), { enough: false, lowFloat: false });
    const fresh = new CashDrawerService(fakeDb());
    assert.deepEqual(await fresh.cashierChangeCheck(cashier, STATION, 141_000), { enough: null, lowFloat: false });
    await assert.rejects(service.cashierChangeCheck(manager, STATION, 1_000), (error) => error.getStatus() === 403);
  });

  it('refuses a count before the Store Manager sets up the drawer', async () => {
    const service = new CashDrawerService(fakeDb());
    const view = await service.cashierView(cashier, STATION);
    assert.equal(view.initialized, false);
    await assert.rejects(
      service.cashierCount(cashier, { stationId: STATION, amount: 0 }),
      (error) => error.getStatus() === 409,
    );
  });
});

describe('Cash drawer for the Brand Manager', () => {
  const policy = {
    blindCount: false,
    defaultKeep: 300_000,
    cashierSpendLimit: 200_000,
    autoAcceptVariance: 2_000,
    recountThreshold: 20_000,
    minChangeFloat: 300_000,
  };

  it('applies the chain policy to every counter of the chain', async () => {
    const { service } = await setup();
    await assert.rejects(
      service.ownerUpdatePolicy(owner, CHAIN, { ...policy, recountThreshold: 1_000 }),
      (error) => error.getStatus() === 400,
      'recount threshold below the auto-accepted difference',
    );
    await assert.rejects(
      service.ownerUpdatePolicy(strangerOwner, CHAIN, policy),
      (error) => error.getStatus() === 404,
    );
    await assert.rejects(service.ownerUpdatePolicy(manager, CHAIN, policy), (error) => error.getStatus() === 403);

    const saved = await service.ownerUpdatePolicy(owner, CHAIN, policy);
    assert.equal(saved.policyIsDefault, false);
    const view = await service.cashierView(cashier, STATION);
    assert.equal(view.policy.cashierSpendLimit, 200_000);
    assert.equal(view.expected.toNumber(), 545_000, 'blind count is off for this chain');
    assert.equal(view.lowFloat, false);
    const { needsApproval } = await service.cashierMovement(cashier, {
      stationId: STATION,
      type: 'CASH_OUT',
      reason: 'OPERATING',
      amount: 150_000,
      note: 'Sửa máy xay',
    });
    assert.equal(needsApproval, false, 'within the chain limit');
    // 545k − 150k = 395k: vẫn trên mức 300k; thêm khoản chi 100k thì xuống 295k.
    await service.cashierMovement(cashier, {
      stationId: STATION,
      type: 'CASH_OUT',
      reason: 'OPERATING',
      amount: 100_000,
      note: 'Mua đá',
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await service.cashierView(cashier, STATION)).lowFloat, true);
    const overview = await service.ownerOverview(owner, CHAIN, {});
    assert.equal(overview.branches[0].lowFloatCount, 1);
    assert.equal((await service.managerOverview(manager)).drawers[0].lowFloat, true);
  });

  it('lets the Brand Manager resolve a count the Store Manager made', async () => {
    const { db, service } = await setup();
    const count = await db.cashDrawerCount.create({
      data: {
        branchId: BRANCH,
        stationId: STATION,
        countedAt: new Date(),
        countedByEmployeeId: manager.employeeId,
        countedByRole: 'MANAGER',
        varianceStatus: 'NEEDS_EXPLANATION',
        countedAmount: D(480_000),
        expectedAmount: D(495_000),
        variance: D(-15_000),
        closedAt: new Date(),
        handoverAmount: D(80_000),
      },
    });

    const overview = await service.ownerOverview(owner, CHAIN, { filter: 'escalated' });
    assert.equal(overview.policyIsDefault, true);
    assert.equal(overview.branches.length, 1);
    assert.equal(overview.branches[0].escalated, 1);
    assert.equal(overview.branches[0].handoverPendingAmount.toNumber(), 80_000);
    assert.equal(overview.branches[0].cashInDrawers.toNumber(), 545_000);
    assert.equal(overview.counts.length, 1);
    assert.equal(overview.counts[0].escalated, true);
    assert.equal(overview.counts[0].branchName, 'Chi nhánh 1');

    const resolved = await service.ownerResolve(owner, CHAIN, count.id, {
      resolution: 'STAFF_COMPENSATION',
      note: 'Quản lý nộp bù',
    });
    assert.equal(resolved.varianceStatus, 'RESOLVED');
    assert.equal(resolved.resolvedByName, 'Ngô Hải');
    assert.equal(resolved.resolvedByBrandManager, true);
    await assert.rejects(
      service.ownerResolve(owner, CHAIN, count.id, { resolution: 'ACCEPT_LOSS', note: 'Lần nữa' }),
      (error) => error.getStatus() === 409,
    );
    assert.equal((await service.ownerOverview(owner, CHAIN, {})).counts.length, 0, 'nothing open left');
  });
});
