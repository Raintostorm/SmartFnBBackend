import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Prisma, UserStatus } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AppRole } from '../auth/app-role.enum.js';
import type { AuthenticatedUser } from '../auth/auth.interfaces.js';
import { PasswordService } from '../auth/password.service.js';
import { EmailOutboxService } from '../email/email-outbox.service.js';
import { PlanQuotaService } from '../subscription/plan-quota.service.js';
import { accountFootprint, applyRemoval, assertRemovable, decideMode, maskEmail, type RemovableAccount } from '../users/account-removal.js';

const roles: readonly string[] = [AppRole.MANAGER, AppRole.CASHIER, AppRole.BARISTA];
const ttl = 24 * 60 * 60 * 1000;

/** Internal, system-generated employee code. Users never type or see it. */
export const newEmployeeCode = (): string =>
  `EMP-${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`;

export const staffAccountSelect = {
  id: true,
  branchId: true,
  employeeCode: true,
  firstName: true,
  lastName: true,
  user: {
    select: {
      id: true,
      email: true,
      status: true,
      staffInvitationState: true,
      emailVerifiedAt: true,
      emailSendStatus: true,
      emailSentAt: true,
      lastPasswordChangedAt: true,
      lastPasswordChangeMethod: true,
      lastLoginAt: true,
      role: { select: { code: true } },
    },
  },
} satisfies Prisma.EmployeeSelect;
type Staff = Prisma.EmployeeGetPayload<{ select: typeof staffAccountSelect }>;
type InviteInput = {
  branchId: string;
  role: string;
  email: string;
  firstName: string;
  lastName: string;
  phone?: string;
  jobTitle?: string;
  dateOfBirth?: string;
  hireDate?: string;
};

/** Shared policy for Owner and Manager: all new accounts require email activation. */
@Injectable()
export class StaffAccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly emails: EmailOutboxService,
    private readonly quota: PlanQuotaService,
  ) {}

  private assertRole(actor: AuthenticatedUser, role: string) {
    if (
      !roles.includes(role) ||
      ![AppRole.OWNER, AppRole.MANAGER].includes(actor.role) ||
      (actor.role === AppRole.OWNER && role !== AppRole.MANAGER) ||
      (actor.role === AppRole.MANAGER && role === AppRole.MANAGER)
    ) {
      throw new ForbiddenException('Not allowed to manage this staff role');
    }
  }

  private async branch(tx: Prisma.TransactionClient, actor: AuthenticatedUser, branchId: string) {
    if (![AppRole.OWNER, AppRole.MANAGER].includes(actor.role)) throw new ForbiddenException();
    const branch = await tx.branch.findFirst({
      where: { id: branchId, deletedAt: null, status: 'ACTIVE' },
      select: { id: true, name: true, chainId: true },
    });
    if (!branch) throw new NotFoundException('Active branch not found');
    // Same lock for all hires in the chain: pending accounts count toward the quota.
    await tx.$queryRaw`SELECT id FROM restaurant_chains WHERE id = ${branch.chainId}::uuid FOR UPDATE`;
    const chain = await tx.restaurantChain.findFirst({
      where: { id: branch.chainId, deletedAt: null, status: 'ACTIVE' },
      select: { id: true },
    });
    if (!chain) throw new ForbiddenException('Business is not active');
    if (actor.role === AppRole.OWNER) {
      if (
        !actor.ownerId ||
        !(await tx.ownerChainAssignment.count({
          where: {
            ownerId: actor.ownerId,
            chainId: branch.chainId,
            owner: { deletedAt: null, user: { status: 'ACTIVE', deletedAt: null } },
          },
        }))
      )
        throw new ForbiddenException('Branch is outside your business');
    } else if (
      !actor.employeeId ||
      actor.branchId !== branchId ||
      !(await tx.employee.count({
        where: {
          id: actor.employeeId,
          userId: actor.id,
          branchId,
          deletedAt: null,
          status: 'ACTIVE',
          user: { status: 'ACTIVE', deletedAt: null, role: { code: AppRole.MANAGER } },
        },
      }))
    )
      throw new ForbiddenException('Manager may only manage their assigned branch');
    const subscription = await tx.businessSubscription.findFirst({
      where: {
        chainId: branch.chainId,
        status: 'ACTIVE',
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    if (!subscription) throw new ForbiddenException('Business subscription is not active');
    return branch;
  }

  private async target(tx: Prisma.TransactionClient, actor: AuthenticatedUser, employeeId: string) {
    const initial = await tx.employee.findFirst({
      where: { id: employeeId, deletedAt: null, user: { deletedAt: null } },
      select: staffAccountSelect,
    });
    if (!initial) throw new NotFoundException('Staff account not found');
    this.assertRole(actor, initial.user.role.code);
    const branch = await this.branch(tx, actor, initial.branchId);
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${initial.user.id}::uuid FOR UPDATE`;
    const staff = await tx.employee.findFirst({
      where: { id: employeeId, branchId: branch.id, deletedAt: null, user: { deletedAt: null } },
      select: staffAccountSelect,
    });
    if (!staff) throw new ConflictException('Staff scope changed; retry');
    this.assertRole(actor, staff.user.role.code);
    return { staff, branch };
  }

  private audit(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    staff: Staff,
    action: string,
    reason?: string,
    after?: Prisma.InputJsonValue,
  ) {
    return tx.branchAuditLog.create({
      data: {
        branchId: staff.branchId,
        actorUserId: actor.id,
        actorEmployeeId: actor.employeeId ?? null,
        actorRole: actor.role,
        entityType: 'EMPLOYEE',
        entityId: staff.id,
        action,
        reason,
        after,
      },
    });
  }

  private async tokenEmail(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    staff: Staff,
    branchName: string,
    token: string,
    expiresAt: Date,
    purpose = 'INVITATION',
  ) {
    await tx.passwordSetupToken.updateMany({
      where: { userId: staff.user.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    await tx.passwordSetupToken.create({
      data: {
        userId: staff.user.id,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt,
        purpose,
      },
    });
    return tx.emailOutbox.create({
      data: {
        recipient: staff.user.email,
        subject: 'Thiết lập mật khẩu nhân viên Smart F&B',
        template: 'STAFF_ACCOUNT_CREATED',
        payload: {
          employeeName: `${staff.firstName} ${staff.lastName}`.trim(),
          branchName,
          role: staff.user.role.code,
          setupTokenEncrypted: this.emails.sealSetupToken(token),
          setupPath: '/setup-password',
          expiresAt: expiresAt.toISOString(),
          requestedByUserId: actor.id,
        },
      },
      select: { id: true },
    });
  }

  private async transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(work, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (e) {
      if (e && typeof e === 'object' && 'code' in e) {
        if (e.code === 'P2002')
          throw new ConflictException('Email, phone or employee code already exists');
        if (e.code === 'P2034') throw new ConflictException('Concurrent update; retry');
      }
      throw e;
    }
  }

  async invite(actor: AuthenticatedUser, dto: InviteInput) {
    this.assertRole(actor, dto.role);
    const token = randomBytes(32).toString('base64url');
    const passwordHash = await this.passwords.hash(randomBytes(32).toString('base64url'));
    const expiresAt = new Date(Date.now() + ttl);
    const result = await this.transaction(async (tx) => {
      const branch = await this.branch(tx, actor, dto.branchId);
      // Same rule as the plan screen: Brand Managers + unlocked staff + pending invitations (13.1).
      const reserve = await this.quota.assertCanAdd(tx, branch.chainId, 'accounts');
      const role = await tx.role.findUniqueOrThrow({
        where: { code: dto.role },
        select: { id: true },
      });
      const account = await tx.employee.create({
        data: {
          branch: { connect: { id: branch.id } },
          employeeCode: newEmployeeCode(),
          firstName: dto.firstName.trim(),
          lastName: dto.lastName.trim(),
          jobTitle: dto.jobTitle,
          dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : undefined,
          hireDate: dto.hireDate ? new Date(dto.hireDate) : undefined,
          user: {
            create: {
              email: dto.email.trim().toLowerCase(),
              phone: dto.phone,
              passwordHash,
              roleId: role.id,
              status: UserStatus.INACTIVE,
              staffInvitationState: 'PENDING',
            },
          },
        },
        select: staffAccountSelect,
      });
      await reserve(account.id);
      const email = await this.tokenEmail(tx, actor, account, branch.name, token, expiresAt);
      await this.audit(tx, actor, account, 'STAFF_INVITED', undefined, {
        role: dto.role,
        email: account.user.email,
      });
      return { account, emailId: email.id };
    });
    return {
      account: result.account,
      invitationExpiresAt: expiresAt,
      emailStatus: await this.emails.deliver(result.emailId),
    };
  }

  async sendSetup(
    actor: AuthenticatedUser,
    employeeId: string,
    reason: string,
    resendOnly = false,
    ipAddress?: string,
  ) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + ttl);
    const invalidHash = await this.passwords.hash(randomBytes(48).toString('base64url'));
    const result = await this.transaction(async (tx) => {
      const { staff, branch } = await this.target(tx, actor, employeeId);
      if (!staff.user.email.includes('@'))
        throw new ForbiddenException('Legacy username accounts do not have an email inbox');
      if (staff.user.status === 'SUSPENDED' || staff.user.staffInvitationState === 'CANCELLED')
        throw new ConflictException('Account is locked or invitation cancelled');
      if (resendOnly && staff.user.staffInvitationState !== 'PENDING')
        throw new ConflictException('Only pending invitations may be resent');
      if (staff.user.status !== 'ACTIVE' && staff.user.staffInvitationState !== 'PENDING')
        throw new ConflictException('Account must be unlocked before resetting password');
      const latest = await tx.passwordSetupToken.findFirst({
        where: { userId: staff.user.id },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (latest && Date.now() - latest.createdAt.getTime() < 60_000)
        throw new HttpException('Wait 60 seconds before requesting another email', 429);
      const resetting = !resendOnly && staff.user.status === 'ACTIVE' && staff.user.staffInvitationState !== 'PENDING';
      const purpose = staff.user.emailVerifiedAt ? 'SUPERIOR_RESET' : 'INVITATION';
      const email = await this.tokenEmail(tx, actor, staff, branch.name, token, expiresAt, purpose);
      if (resetting) await tx.user.update({ where: { id: staff.user.id }, data: { passwordHash: invalidHash, status: UserStatus.INACTIVE, staffInvitationState: 'PENDING' } });
      if (resetting) await tx.passwordResetRequest.updateMany({ where: { userId: staff.user.id, status: 'PENDING' }, data: { status: 'RESET', handledById: actor.id, handledAt: new Date() } });
      await tx.authSession.updateMany({
        where: { userId: staff.user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.audit(
        tx,
        actor,
        staff,
        resendOnly ? 'STAFF_INVITATION_RESENT' : 'STAFF_PASSWORD_SETUP_SENT',
        reason,
      );
      await tx.passwordResetAudit.create({ data: { event: resendOnly ? 'INVITATION_RESENT' : purpose === 'SUPERIOR_RESET' ? 'SUPERIOR_RESET_REQUESTED' : 'INVITATION_RESENT', actorUserId: actor.id, subjectUserId: staff.user.id, ipAddress: ipAddress?.slice(0, 64) } });
      return { emailId: email.id };
    });
    return { employeeId, expiresAt, emailStatus: await this.emails.deliver(result.emailId) };
  }

  /**
   * Safe transition for a legacy username-only account (no inbox): the superior attaches the
   * person's real email; the old password and sessions are revoked and a one-time INVITATION
   * link goes to that new email. The superior never sees or sets a password (BR-54, BR-56).
   */
  async attachLegacyEmail(actor: AuthenticatedUser, employeeId: string, email: string, reason: string, ipAddress?: string) {
    const normalized = email.trim().toLowerCase();
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + ttl);
    const invalidHash = await this.passwords.hash(randomBytes(48).toString('base64url'));
    const result = await this.transaction(async (tx) => {
      const { staff, branch } = await this.target(tx, actor, employeeId);
      if (staff.user.email.includes('@'))
        throw new ConflictException('This account already signs in with an email; use reset password');
      if (staff.user.status === 'SUSPENDED' || staff.user.staffInvitationState === 'CANCELLED')
        throw new ConflictException('Account is locked or invitation cancelled');
      if (await tx.user.count({ where: { email: normalized, id: { not: staff.user.id } } }))
        throw new ConflictException('Email, phone or employee code already exists');
      const previousLogin = staff.user.email;
      await tx.user.update({ where: { id: staff.user.id }, data: { email: normalized, emailVerifiedAt: null, passwordHash: invalidHash, status: UserStatus.INACTIVE, staffInvitationState: 'PENDING' } });
      await tx.authSession.updateMany({ where: { userId: staff.user.id, revokedAt: null }, data: { revokedAt: new Date() } });
      const updated = { ...staff, user: { ...staff.user, email: normalized } };
      const mail = await this.tokenEmail(tx, actor, updated, branch.name, token, expiresAt, 'INVITATION');
      await this.audit(tx, actor, staff, 'STAFF_LEGACY_EMAIL_ATTACHED', reason, { previousLogin, email: normalized });
      await tx.passwordResetAudit.create({ data: { event: 'INVITATION_RESENT', actorUserId: actor.id, subjectUserId: staff.user.id, ipAddress: ipAddress?.slice(0, 64) } });
      return { emailId: mail.id };
    });
    return { employeeId, email: normalized, expiresAt, emailStatus: await this.emails.deliver(result.emailId) };
  }

  /** What removing this account would do, for the confirmation dialog. Never changes data. */
  async removalPreview(actor: AuthenticatedUser, employeeId: string) {
    const { account, blockedReason } = await this.transaction(async (tx) => {
      const { staff } = await this.target(tx, actor, employeeId);
      const account = this.removable(staff);
      let blockedReason: string | null = null;
      try {
        assertRemovable(account, actor.id);
      } catch (error) {
        blockedReason = error instanceof Error ? error.message : 'Not removable';
      }
      return { account, blockedReason };
    });
    // Footprint runs outside the transaction (parallel, pooled): ~50 checks would exceed the 5 s tx timeout.
    const mode = decideMode(account, await accountFootprint(this.prisma as unknown as Prisma.TransactionClient, account));
    return { employeeId, mode, allowed: blockedReason === null, blockedReason };
  }

  /**
   * Superior removes a locked account or cancelled invitation (BR-05 scope): deleted when it never acted,
   * anonymized otherwise. Audit keeps who, when, IP, mode and a masked email — never the full email.
   * The footprint is read before the write transaction; a locked/cancelled account cannot create new rows.
   */
  async remove(actor: AuthenticatedUser, employeeId: string, reason: string, ipAddress?: string) {
    const scoped = await this.transaction(async (tx) => {
      const { staff } = await this.target(tx, actor, employeeId);
      const account = this.removable(staff);
      assertRemovable(account, actor.id);
      return account;
    });
    const footprint = await accountFootprint(this.prisma as unknown as Prisma.TransactionClient, scoped);
    return this.transaction(async (tx) => {
      const { staff } = await this.target(tx, actor, employeeId);
      const account = this.removable(staff);
      assertRemovable(account, actor.id);
      const mode = decideMode(account, footprint);
      await this.audit(tx, actor, staff, mode === 'DELETE' ? 'STAFF_ACCOUNT_DELETED' : 'STAFF_ACCOUNT_ANONYMIZED', reason, {
        mode,
        role: staff.user.role.code,
        employeeCode: staff.employeeCode,
        email: maskEmail(staff.user.email),
        footprint,
        ipAddress: ipAddress?.slice(0, 64) ?? null,
      });
      await applyRemoval(tx, account, mode);
      return { employeeId, mode };
    });
  }

  private removable(staff: Staff): RemovableAccount {
    return {
      userId: staff.user.id,
      employeeId: staff.id,
      status: staff.user.status,
      staffInvitationState: staff.user.staffInvitationState,
      emailVerifiedAt: staff.user.emailVerifiedAt,
      lastLoginAt: staff.user.lastLoginAt,
      lastPasswordChangedAt: staff.user.lastPasswordChangedAt,
    };
  }

  async cancel(actor: AuthenticatedUser, employeeId: string, reason: string) {
    return this.transaction(async (tx) => {
      const { staff } = await this.target(tx, actor, employeeId);
      if (staff.user.staffInvitationState !== 'PENDING')
        throw new ConflictException('Only pending invitations can be cancelled');
      await tx.user.update({
        where: { id: staff.user.id },
        data: { status: 'INACTIVE', staffInvitationState: 'CANCELLED' },
      });
      await tx.passwordSetupToken.updateMany({
        where: { userId: staff.user.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      await tx.authSession.updateMany({
        where: { userId: staff.user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.audit(tx, actor, staff, 'STAFF_INVITATION_CANCELLED', reason);
      return { employeeId, invitationState: 'CANCELLED' };
    });
  }

  async status(actor: AuthenticatedUser, employeeId: string, status: UserStatus, reason: string) {
    return this.transaction(async (tx) => {
      const { staff, branch } = await this.target(tx, actor, employeeId);
      if (
        staff.user.staffInvitationState === 'CANCELLED' ||
        (status === 'ACTIVE' && staff.user.staffInvitationState === 'PENDING')
      )
        throw new ConflictException('Invitation must be accepted before activation');
      // Unlocking re-enters the quota (BR-11: only reopen within the current limit).
      const reserve =
        staff.user.status === 'SUSPENDED' && status !== 'SUSPENDED'
          ? await this.quota.assertCanAdd(tx, branch.chainId, 'accounts')
          : null;
      // Any manual change clears the over-quota marker: from here on the state is the manager's call.
      await tx.user.update({ where: { id: staff.user.id }, data: { status, quotaLockedAt: null } });
      await reserve?.(staff.id);
      if (status !== 'ACTIVE') {
        await tx.authSession.updateMany({
          where: { userId: staff.user.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.passwordSetupToken.updateMany({
          where: { userId: staff.user.id, usedAt: null },
          data: { usedAt: new Date() },
        });
      }
      await this.audit(tx, actor, staff, 'STAFF_STATUS_CHANGED', reason, {
        before: staff.user.status,
        status,
      });
      return { employeeId, user: { id: staff.user.id, status } };
    });
  }
}
