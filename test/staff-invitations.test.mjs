import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { StaffAccountsService } from '../dist/modules/employees/staff-accounts.service.js';
import { AuthService } from '../dist/modules/auth/auth.service.js';
import { EmployeesController } from '../dist/modules/employees/employees.controller.js';
import { AuthController } from '../dist/modules/auth/auth.controller.js';

const owner = { id: 'owner-user', ownerId: 'owner', role: 'OWNER' };
const manager = { id: 'manager-user', employeeId: 'manager', branchId: 'branch', role: 'MANAGER' };
const input = {
  branchId: 'branch',
  role: 'CASHIER',
  email: ' Staff@example.com ',
  firstName: 'An',
  lastName: 'Nguyen',
};
function fixture() {
  const calls = [];
  const quota = {
    full: false,
    assertCanAdd: async (tx, chainId, resource) => {
      calls.push({ quota: { chainId, resource } });
      if (quota.full) {
        const { ConflictException } = await import('@nestjs/common');
        throw new ConflictException({ statusCode: 409, error: 'PLAN_LIMIT_REACHED', limit: 5, used: 5 });
      }
      return async (id) => calls.push({ reserved: id });
    },
  };
  const staff = {
    id: 'employee',
    branchId: 'branch',
    firstName: 'An',
    lastName: 'Nguyen',
    user: {
      id: 'user',
      email: 'staff@example.com',
      role: { code: 'CASHIER' },
      status: 'INACTIVE',
      staffInvitationState: 'PENDING',
    },
  };
  const tx = {
    $queryRaw: async () => calls.push('lock'),
    branch: { findFirst: async () => ({ id: 'branch', chainId: 'chain', name: 'Branch' }) },
    restaurantChain: { findFirst: async () => ({ id: 'chain' }) },
    businessSubscription: { findFirst: async () => ({ plan: { maxAccounts: 5 } }) },
    ownerChainAssignment: { count: async () => 1 },
    employee: {
      count: async () => 1,
      findFirst: async () => staff,
      create: async ({ data }) => {
        calls.push({ created: data });
        return staff;
      },
    },
    role: { findUniqueOrThrow: async () => ({ id: 'role' }) },
    user: {
      update: async ({ data }) => {
        calls.push({ user: data });
        return data;
      },
    },
    passwordSetupToken: {
      findFirst: async () => null,
      updateMany: async () => calls.push('invalidate'),
      create: async ({ data }) => calls.push({ token: data }),
    },
    authSession: { updateMany: async () => calls.push('revoke') },
    emailOutbox: {
      create: async ({ data }) => {
        calls.push({ email: data });
        return { id: 'outbox' };
      },
    },
    branchAuditLog: { create: async ({ data }) => calls.push({ audit: data }) },
    passwordResetAudit: { create: async ({ data }) => calls.push({ resetAudit: data }) },
  };
  const service = new StaffAccountsService(
    {
      $transaction: async (fn, opts) => {
        assert.equal(opts.isolationLevel, 'Serializable');
        const result = await fn(tx);
        calls.push('commit');
        return result;
      },
    },
    { hash: async () => 'random-password-hash' },
    {
      sealSetupToken: (token) => `sealed:${token}`,
      deliver: async () => {
        assert.equal(calls.at(-1), 'commit');
        calls.push('deliver');
        return 'SENT';
      },
    },
    quota,
  );
  return { service, tx, calls, staff, quota };
}
const status = (code) => (error) => error.getStatus?.() === code;

describe('Staff email invitations', () => {
  it('retires direct-password HTTP creation routes', () => {
    assert.equal(
      Reflect.getMetadata('path', EmployeesController.prototype.createAccount),
      'invitations',
    );
    assert.equal(AuthController.prototype.registerManager, undefined);
    assert.equal(AuthController.prototype.registerStaff, undefined);
  });
  it('always generates the employee code and ignores any code sent by a client', async () => {
    const f = fixture();
    await f.service.invite(manager, { ...input, employeeCode: 'TYPED-001' });
    const code = f.calls.find((c) => c.created).created.employeeCode;
    assert.match(code, /^EMP-[0-9A-F]{16}$/);
    const g = fixture();
    await g.service.invite(manager, input);
    assert.notEqual(g.calls.find((c) => c.created).created.employeeCode, code);
  });
  it('staff create/update DTOs no longer accept employeeCode', async () => {
    const { validate } = await import('class-validator');
    const { plainToInstance } = await import('class-transformer');
    const { ManagerCreateStaffDto, ManagerUpdateStaffDto } = await import(
      '../dist/modules/branch-manager/manager.dto.js'
    );
    const opts = { whitelist: true, forbidNonWhitelisted: true };
    const create = plainToInstance(ManagerCreateStaffDto, {
      email: 'a@example.com', firstName: 'An', lastName: 'Nguyen', role: 'CASHIER',
    });
    assert.deepEqual(await validate(create, opts), []);
    const typed = plainToInstance(ManagerCreateStaffDto, {
      email: 'a@example.com', firstName: 'An', lastName: 'Nguyen', role: 'CASHIER', employeeCode: 'X',
    });
    assert.ok((await validate(typed, opts)).some((e) => e.property === 'employeeCode'));
    const edit = plainToInstance(ManagerUpdateStaffDto, { employeeCode: 'X' });
    assert.ok((await validate(edit, opts)).some((e) => e.property === 'employeeCode'));
  });
  for (const role of ['MANAGER'])
    it(`Owner invites ${role} with no exposed password or token`, async () => {
      const f = fixture();
      const result = await f.service.invite(owner, { ...input, role });
      const created = f.calls.find((c) => c.created).created;
      assert.equal(created.user.create.status, 'INACTIVE');
      assert.equal(created.user.create.staffInvitationState, 'PENDING');
      assert.equal(created.user.create.email, 'staff@example.com');
      const email = f.calls.find((c) => c.email).email;
      const token = f.calls.find((c) => c.token).token;
      assert.equal(
        token.tokenHash,
        createHash('sha256').update(email.payload.setupTokenEncrypted.slice(7)).digest('hex'),
      );
      assert.ok(token.expiresAt > new Date(Date.now() + 23 * 3600000));
      assert.equal(email.payload.setupToken, undefined);
      assert.equal(JSON.stringify(result).includes(email.payload.setupTokenEncrypted), false);
      assert.equal(f.calls.find((c) => c.audit).audit.actorEmployeeId, null);
    });
  for (const role of ['CASHIER', 'BARISTA'])
    it(`denies Owner inviting ${role}`, async () => {
      await assert.rejects(fixture().service.invite(owner, { ...input, role }), status(403));
    });
  for (const role of ['CASHIER', 'BARISTA'])
    it(`Manager invites ${role} in own branch`, async () => {
      await fixture().service.invite(manager, { ...input, role });
    });
  it('denies Manager inviting Manager and non-management actors', async () => {
    await assert.rejects(
      fixture().service.invite(manager, { ...input, role: 'MANAGER' }),
      status(403),
    );
    await assert.rejects(
      fixture().service.invite({ ...manager, role: 'CASHIER' }, input),
      status(403),
    );
  });
  it('denies another branch and another owner business', async () => {
    await assert.rejects(
      fixture().service.invite({ ...manager, branchId: 'other' }, input),
      status(403),
    );
    const f = fixture();
    f.tx.ownerChainAssignment.count = async () => 0;
    await assert.rejects(f.service.invite(owner, { ...input, role: 'MANAGER' }), status(403));
  });
  it('checks the shared account quota inside the invite transaction and rejects inactive subscriptions', async () => {
    const ok = fixture();
    await ok.service.invite(owner, { ...input, role: 'MANAGER' });
    const quotaIndex = ok.calls.findIndex((c) => c.quota);
    const createdIndex = ok.calls.findIndex((c) => c.created);
    assert.deepEqual(ok.calls[quotaIndex].quota, { chainId: 'chain', resource: 'accounts' });
    assert.ok(quotaIndex < createdIndex, 'quota is checked before the account is created');
    assert.equal(ok.calls.find((c) => c.reserved).reserved, 'employee');
    const f = fixture();
    f.quota.full = true;
    await assert.rejects(f.service.invite(owner, { ...input, role: 'MANAGER' }), status(409));
    assert.equal(
      f.calls.some((c) => c.created),
      false,
    );
    const g = fixture();
    g.tx.businessSubscription.findFirst = async () => null;
    await assert.rejects(g.service.invite(owner, { ...input, role: 'MANAGER' }), status(403));
  });
  it('unlocks a locked account only within the current quota and clears the over-quota marker', async () => {
    const f = fixture();
    f.staff.user.status = 'SUSPENDED';
    f.staff.user.role.code = 'MANAGER';
    f.staff.user.staffInvitationState = 'ACCEPTED';
    f.quota.full = true;
    await assert.rejects(f.service.status(owner, 'employee', 'ACTIVE', 'Mở lại'), status(409));
    assert.equal(f.calls.some((c) => c.user), false);
    f.quota.full = false;
    await f.service.status(owner, 'employee', 'ACTIVE', 'Mở lại');
    assert.deepEqual(f.calls.find((c) => c.user).user, { status: 'ACTIVE', quotaLockedAt: null });
    assert.equal(f.calls.find((c) => c.reserved).reserved, 'employee');
    const lock = fixture();
    lock.staff.user.status = 'ACTIVE';
    lock.staff.user.role.code = 'MANAGER';
    lock.staff.user.staffInvitationState = 'ACCEPTED';
    await lock.service.status(owner, 'employee', 'SUSPENDED', 'Khoá thủ công');
    assert.equal(lock.calls.some((c) => c.quota), false, 'locking never needs quota');
  });
  it('rotates setup token on resend and enforces cooldown', async () => {
    const f = fixture();
    f.staff.user.role.code = 'MANAGER';
    await f.service.sendSetup(owner, 'employee', 'Resend email', true);
    assert.ok(f.calls.includes('invalidate'));
    assert.ok(f.calls.includes('revoke'));
    const g = fixture();
    g.staff.user.role.code = 'MANAGER';
    g.tx.passwordSetupToken.findFirst = async () => ({ createdAt: new Date() });
    await assert.rejects(g.service.sendSetup(owner, 'employee', 'Resend email', true), status(429));
    assert.equal(g.calls.includes('invalidate'), false);
  });
  it('cancels pending invitations, invalidates tokens and audits actor', async () => {
    const f = fixture();
    await f.service.cancel(manager, 'employee', 'Wrong email');
    assert.equal(f.calls.find((c) => c.user).user.staffInvitationState, 'CANCELLED');
    assert.equal(f.calls.find((c) => c.audit).audit.actorUserId, manager.id);
    assert.ok(f.calls.includes('invalidate'));
    assert.ok(f.calls.includes('revoke'));
  });
  it('cannot activate pending invitations or resend cancelled ones', async () => {
    const f = fixture();
    f.staff.user.role.code = 'MANAGER';
    await assert.rejects(f.service.status(owner, 'employee', 'ACTIVE', 'Enable'), status(409));
    f.staff.user.staffInvitationState = 'CANCELLED';
    await assert.rejects(f.service.sendSetup(owner, 'employee', 'Resend', true), status(409));
  });
});

function activationFixture() {
  const current = {
    id: 'user',
    status: 'INACTIVE',
    staffInvitationState: 'PENDING',
    role: { code: 'CASHIER' },
    employee: {
      id: 'employee',
      branchId: 'branch',
      status: 'ACTIVE',
      branch: {
        status: 'ACTIVE',
        chain: {
          id: 'chain',
          status: 'ACTIVE',
          subscription: { status: 'ACTIVE', expiresAt: new Date(Date.now() + 86400000) },
        },
      },
    },
  };
  let used = false;
  const writes = [];
  const tx = {
    $queryRaw: async () => [],
    user: { findUnique: async () => current, update: async ({ data }) => writes.push(data) },
    passwordSetupToken: {
      updateMany: async () => {
        if (used) return { count: 0 };
        used = true;
        return { count: 1 };
      },
    },
    authSession: { updateMany: async () => undefined },
    passwordSetupAttempt: { deleteMany: async () => undefined },
    branchAuditLog: { create: async () => undefined },
  };
  const db = {
    passwordSetupAttempt: { findUnique: async () => null },
    passwordSetupToken: {
      findFirst: async () => ({
        id: 'token',
        userId: 'user',
        user: { ...current, employee: { branch: { chainId: 'chain' } } },
      }),
    },
    $transaction: (fn) => fn(tx),
  };
  const auth = new AuthService(
    {},
    db,
    {},
    { getOrThrow: () => 'test' },
    { hash: async () => 'hash' },
  );
  return { auth, current, writes };
}
describe('Invitation activation', () => {
  const dto = { token: 'x'.repeat(43), password: 'StrongPass123' };
  it('activates once and rejects reuse', async () => {
    const f = activationFixture();
    await f.auth.setupPassword(dto);
    assert.equal(f.writes[0].status, 'ACTIVE');
    assert.equal(f.writes[0].staffInvitationState, 'ACCEPTED');
    await assert.rejects(f.auth.setupPassword(dto), status(401));
    assert.equal(f.writes.length, 1);
  });
  it('rechecks cancellation and suspension inside transaction', async () => {
    for (const patch of [{ staffInvitationState: 'CANCELLED' }, { status: 'SUSPENDED' }]) {
      const f = activationFixture();
      Object.assign(f.current, patch);
      await assert.rejects(f.auth.setupPassword(dto), status(401));
      assert.equal(f.writes.length, 0);
    }
  });
  it('rejects inactive branch and expired subscription', async () => {
    const f = activationFixture();
    f.current.employee.branch.status = 'INACTIVE';
    await assert.rejects(f.auth.setupPassword(dto), status(403));
    const g = activationFixture();
    g.current.employee.branch.chain.subscription.expiresAt = new Date(0);
    await assert.rejects(g.auth.setupPassword(dto), status(403));
  });
});
