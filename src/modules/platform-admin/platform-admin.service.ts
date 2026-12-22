import {
  BadRequestException,
  ConflictException,
  GoneException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import {
  BusinessSubscriptionStatus,
  Prisma,
  RestaurantChainStatus,
  SubscriptionEventType,
  UserStatus,
  SubscriptionCheckoutStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AppRole } from '../auth/app-role.enum.js';
import { PasswordService } from '../auth/password.service.js';
import { EmailOutboxService } from '../email/email-outbox.service.js';
import { PayosApiError, PayosApiService } from '../payos/payos-api.service.js';
import type {
  ApproveRegistrationApplicationDto,
  CreateServicePlanDto,
  ListRegistrationApplicationsQueryDto,
  PaginationQueryDto,
  RenewSubscriptionDto,
  SubscriptionStatusReasonDto,
  UpdateServicePlanDto,
} from './dto/platform-admin.dto.js';
import { countUsage, effectiveLimits } from '../subscription/subscription-usage.js';
import { SubscriptionScheduleService } from '../subscription/subscription-schedule.service.js';
import {
  LINK_RENEWED_GUARD_MS,
  APPROVAL_CHECKLIST_KEYS,
  APPROVAL_TTL_MS,
  NEEDS_INFO_TTL_MS,
  TRACKING_PATH,
  activationLinkExpiry,
  apiError,
  approvalIsOver,
  maskEmail,
  taxCodeKeyFromStored,
} from './registration/registration-rules.js';
import { RegistrationIpLimitService } from './registration/registration-ip-limit.service.js';

const servicePlanSelect = {
  id: true,
  code: true,
  name: true,
  description: true,
  monthlyPrice: true,
  maxBranches: true,
  maxAccounts: true,
  extraBranchPrice: true,
  extraBranchAccounts: true,
  extraAccountPackPrice: true,
  extraBranchEnabled: true,
  maxExtraBranches: true,
  extraAccountPackEnabled: true,
  accountPackSize: true,
  maxAccountPacks: true,
  maxTables: true,
  brandingEnabled: true,
  multiBranchComparisonEnabled: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ServicePlanSelect;

const publicServicePlanSelect = {
  id: true,
  code: true,
  name: true,
  description: true,
  monthlyPrice: true,
  maxBranches: true,
  maxAccounts: true,
  extraBranchPrice: true,
  extraBranchAccounts: true,
  extraAccountPackPrice: true,
  extraBranchEnabled: true,
  maxExtraBranches: true,
  extraAccountPackEnabled: true,
  accountPackSize: true,
  maxAccountPacks: true,
  maxTables: true,
  brandingEnabled: true,
  multiBranchComparisonEnabled: true,
} satisfies Prisma.ServicePlanSelect;

@Injectable()
export class PlatformAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly emails: EmailOutboxService,
    private readonly config: ConfigService,
    private readonly payos: PayosApiService,
    private readonly schedule: SubscriptionScheduleService,
    private readonly ipLimit: RegistrationIpLimitService,
  ) {}

  async listRegistrationApplications(query: ListRegistrationApplicationsQueryDto) {
    const search = query.search?.trim();
    const where: Prisma.RegistrationApplicationWhereInput = {
      status: query.status,
      ...(query.expiredReason ? { expiredReason: query.expiredReason } : {}),
      ...(search
        ? {
            OR: [
              { applicationCode: { contains: search, mode: Prisma.QueryMode.insensitive } },
              { businessName: { contains: search, mode: Prisma.QueryMode.insensitive } },
              { representativeName: { contains: search, mode: Prisma.QueryMode.insensitive } },
              { representativeEmail: { contains: search, mode: Prisma.QueryMode.insensitive } },
              { taxCode: { contains: search, mode: Prisma.QueryMode.insensitive } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.registrationApplication.findMany({
        where,
        include: { requestedPlan: { select: servicePlanSelect }, approvedPlan: { select: servicePlanSelect } },
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.registrationApplication.count({ where }),
    ]);
    return this.paginate(items.map((item) => this.withoutSecrets(item)), total, query.page, query.limit);
  }

  /** Token hashes never leave the server, not even to staff. */
  private withoutSecrets<T extends { activationTokenHash?: unknown; trackingTokenHash?: unknown }>(application: T): Omit<T, 'activationTokenHash' | 'trackingTokenHash'> {
    const { activationTokenHash: _a, trackingTokenHash: _t, ...rest } = application;
    return rest;
  }

  /** Delivery state of the latest activation email per recipient (retries are done by the maintenance worker). */
  private async activationEmailStatuses(recipients: string[]) {
    const out = new Map<string, { status: string; attempts: number; lastError: string | null; sentAt: Date | null }>();
    if (recipients.length === 0) return out;
    const rows = await this.prisma.emailOutbox.findMany({
      where: { template: { in: ['REGISTRATION_ACTIVATION', 'REGISTRATION_ACTIVATION_REMINDER'] }, recipient: { in: recipients } },
      orderBy: { createdAt: 'desc' },
      select: { recipient: true, status: true, attempts: true, lastError: true, sentAt: true },
    });
    for (const row of rows) if (!out.has(row.recipient)) out.set(row.recipient, { status: row.status, attempts: row.attempts, lastError: row.lastError, sentAt: row.sentAt });
    return out;
  }

  /**
   * PS-01 / 30.3 "Đã duyệt — chờ kích hoạt". Only registration and platform billing data
   * (BR-07): never the business's orders, menu, staff or PayOS sales keys.
   * "QR created" means a platform PayOS link exists for the current link; it is not "paid".
   */
  async listAwaitingActivation(query: PaginationQueryDto) {
    const search = query.search?.trim();
    const where: Prisma.RegistrationApplicationWhereInput = {
      status: 'APPROVED',
      ...(search ? { OR: [
        { applicationCode: { contains: search, mode: Prisma.QueryMode.insensitive } },
        { businessName: { contains: search, mode: Prisma.QueryMode.insensitive } },
        { representativeEmail: { contains: search, mode: Prisma.QueryMode.insensitive } },
      ] } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.registrationApplication.findMany({
        where,
        select: {
          id: true, applicationCode: true, businessName: true, representativeName: true, representativeEmail: true, representativePhone: true,
          requestedPlanId: true, reviewedAt: true, activationSentAt: true, activationExpiresAt: true, activationLastOpenedAt: true, activationIssuedAt: true, approvalExpiresAt: true,
          approvedPlan: { select: { id: true, code: true, name: true, monthlyPrice: true } },
          activationCheckouts: { orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, planId: true, amount: true, status: true, checkoutUrl: true, paidAt: true, createdAt: true } },
        },
        orderBy: [{ activationExpiresAt: 'asc' }, { createdAt: 'asc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.registrationApplication.count({ where }),
    ]);
    const now = Date.now();
    const emailStatuses = await this.activationEmailStatuses(rows.map((row) => row.representativeEmail));
    const items = rows.map(({ activationCheckouts, ...row }) => {
      const sentAt = row.activationSentAt;
      // The link is valid for seven days. Use its issue time for QR filtering even if email delivery
      // is still pending; a previous link's checkout must not appear under the new link.
      const issuedAt = row.activationIssuedAt ?? row.reviewedAt;
      const current = activationCheckouts.filter((c) => c.planId === row.approvedPlan?.id && (!issuedAt || c.createdAt >= issuedAt));
      const qr = current.find((c) => !!c.checkoutUrl) ?? null;
      const latest = current[0] ?? null;
      return {
        ...row,
        activationSentAt: sentAt,
        linkExpired: !row.activationExpiresAt || row.activationExpiresAt.getTime() <= now,
        approvalExpired: !!row.approvalExpiresAt && row.approvalExpiresAt.getTime() <= now,
        emailDeliveryStatus: emailStatuses.get(row.representativeEmail)?.status ?? null,
        emailDelivery: emailStatuses.get(row.representativeEmail) ?? null,
        firstPeriodQr: {
          created: !!qr,
          createdAt: qr?.createdAt ?? null,
          latestStatus: latest?.status ?? null,
          paid: current.some((c) => c.status === 'PAID'),
          needsReview: current.some((c) => c.status === 'NEEDS_REVIEW'),
          amount: latest ? String(latest.amount) : null,
        },
      };
    });
    return this.paginate(items, total, query.page, query.limit);
  }

  async getRegistrationApplication(id: string) {
    const application = await this.prisma.registrationApplication.findUnique({
      where: { id },
      include: {
        requestedPlan: { select: servicePlanSelect },
        approvedPlan: { select: servicePlanSelect },
        activationCheckouts: { orderBy: { createdAt: 'desc' }, take: 1 },
        supportActions: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, action: true, actorType: true, note: true, createdAt: true, actor: { select: { email: true } } } },
        // Metadata only: files and links are served through the audited view-link endpoint (BR-97).
        documents: { where: { supersededAt: null }, orderBy: { type: 'asc' }, select: { id: true, type: true, version: true, mimeType: true, sizeBytes: true, uploadedAt: true, deletedAt: true } },
        reviewedBy: { select: { id: true, email: true } },
        ownerUser: {
          select: {
            id: true,
            email: true,
            phone: true,
            status: true,
            owner: { select: { id: true, ownerCode: true, firstName: true, lastName: true } },
          },
        },
        approvedChain: {
          select: {
            id: true,
            code: true,
            name: true,
            status: true,
            subscription: {
              include: { plan: { select: servicePlanSelect } },
            },
            branding: true,
          },
        },
      },
    });
    if (!application) {
      throw new NotFoundException('Registration application not found');
    }
    const emailStatuses = application.status === 'APPROVED' ? await this.activationEmailStatuses([application.representativeEmail]) : new Map<string, { status: string; attempts: number; lastError: string | null; sentAt: Date | null }>();
    return {
      ...this.withoutSecrets(application),
      taxCodeMatches: await this.taxCodeMatches(application),
      // BR-139: the reviewer is warned as soon as the application opens. Only while it can still be approved:
      // after activation the number belongs to the applicant's own account.
      phoneInUse: ['PENDING', 'NEEDS_INFO'].includes(application.status) && (await this.prisma.user.count({ where: { phone: application.representativePhone } })) > 0,
      emailDeliveryStatus: application.status === 'APPROVED' ? emailStatuses.get(application.representativeEmail)?.status ?? null : null,
      emailDelivery: application.status === 'APPROVED' ? emailStatuses.get(application.representativeEmail) ?? null : null,
    };
  }

  /**
   * Other applications and businesses with the same tax code (digits only, so "0312345678-001"
   * matches "0312345678001"). A warning for Platform Staff; it never blocks approval.
   */
  private async taxCodeMatches(application: { id: string; taxCode: string | null; approvedChainId: string | null }) {
    const digits = application.taxCode?.replace(/\D/g, '') ?? '';
    if (!digits) return { applications: [], businesses: [] };
    const [applications, businesses] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string; applicationCode: string; businessName: string; status: string; createdAt: Date }>>`
        SELECT id, application_code AS "applicationCode", business_name AS "businessName", status::text AS status, created_at AS "createdAt"
        FROM registration_applications
        WHERE id <> ${application.id}::uuid AND regexp_replace(COALESCE(tax_code, ''), '[^0-9]', '', 'g') = ${digits}
        ORDER BY created_at DESC LIMIT 10`,
      this.prisma.$queryRaw<Array<{ id: string; code: string; name: string; status: string }>>`
        SELECT id, code, name, status::text AS status
        FROM restaurant_chains
        WHERE deleted_at IS NULL AND regexp_replace(COALESCE(tax_code, ''), '[^0-9]', '', 'g') = ${digits}
          AND (${application.approvedChainId}::uuid IS NULL OR id <> ${application.approvedChainId}::uuid)
        ORDER BY created_at DESC LIMIT 10`,
    ]);
    return { applications, businesses };
  }

  /** Creates an audit row (BR-06). `actorUserId` is empty when the applicant or the system acts. */
  private audit(
    tx: Prisma.TransactionClient,
    entry: { actorType?: 'USER' | 'APPLICANT' | 'SYSTEM'; actorUserId?: string | null; applicationId?: string; chainId?: string; action: string; note: string; details?: Prisma.InputJsonValue },
  ) {
    return tx.platformSupportAction.create({
      data: {
        actorType: entry.actorType ?? 'USER',
        actorUserId: entry.actorUserId ?? null,
        applicationId: entry.applicationId,
        chainId: entry.chainId,
        action: entry.action,
        note: entry.note,
        details: entry.details,
      },
    });
  }

  /** Someone else handled the application first: tell the loser who and what state (BR-96). */
  async alreadyHandled(id: string) {
    const current = await this.prisma.registrationApplication.findUnique({
      where: { id },
      select: { status: true, reviewedAt: true, reviewedBy: { select: { email: true } } },
    });
    if (!current) return new NotFoundException('Registration application not found');
    const by = current.reviewedBy?.email ?? null;
    return new ConflictException(apiError(
      'ALREADY_HANDLED',
      by ? `Hồ sơ đã được ${by} xử lý (trạng thái ${current.status}).` : `Hồ sơ không còn ở trạng thái chờ duyệt (${current.status}).`,
      { status: current.status, handledBy: by, handledAt: current.reviewedAt },
    ));
  }

  async approveRegistrationApplication(
    id: string,
    dto: ApproveRegistrationApplicationDto,
    adminUserId: string,
  ) {
    const application = await this.prisma.registrationApplication.findUnique({ where: { id } });
    if (!application) {
      throw new NotFoundException('Registration application not found');
    }
    if (application.status !== 'PENDING') {
      throw await this.alreadyHandled(id);
    }
    const missing = APPROVAL_CHECKLIST_KEYS.filter((key) => dto.checklist?.[key] !== true);
    if (missing.length > 0) {
      throw new BadRequestException(apiError('CHECKLIST_INCOMPLETE', 'Cần xác nhận đủ checklist trước khi duyệt hồ sơ.', { missing }));
    }

    const overridesRequest = Boolean(application.requestedPlanId && dto.planId && dto.planId !== application.requestedPlanId);
    // The applicant's choice stands, except a trial that can no longer be given: staff agree on a paid plan with them.
    if (overridesRequest && !(await this.isTrialPlanId(application.requestedPlanId!))) {
      throw new BadRequestException('Approve the plan selected by the applicant');
    }
    const planId = dto.planId ?? application.requestedPlanId;
    if (!planId) throw new BadRequestException('Select a service plan before approval');
    const plan = await this.prisma.servicePlan.findFirst({ where: { id: planId } });
    if (!plan) throw new NotFoundException('Active service plan not found');
    if (plan.code === 'TRIAL') {
      if (planId !== application.requestedPlanId) throw new BadRequestException('Chỉ duyệt gói dùng thử khi người nộp đã chọn gói này. Với gói trả phí, họ vẫn chọn dùng thử được ở trang kích hoạt.');
      if (!plan.isActive) throw new ConflictException(apiError('TRIAL_NOT_OFFERED', 'Gói dùng thử đang ngừng bán. Hãy liên hệ người nộp và chọn một gói trả phí để duyệt.'));
      if (!(await this.isTrialAvailable(application))) throw new ConflictException(apiError('TRIAL_ALREADY_USED', 'Mã số thuế này đã từng dùng thử. Hãy liên hệ người nộp và chọn một gói trả phí để duyệt.'));
    } else {
      if (!plan.isActive) throw new NotFoundException('Active service plan not found');
      if (plan.monthlyPrice.lte(0)) throw new BadRequestException('Approve a paid plan or the free trial');
    }
    // Last line of defence: the account may have been created after the application was submitted (BR-139).
    if ((await this.prisma.user.count({ where: { email: application.representativeEmail } })) > 0) {
      throw new ConflictException(apiError('EMAIL_IN_USE', 'Email người đại diện đã thuộc về một tài khoản Smart F&B (có thể được tạo sau khi hồ sơ được nộp). Không thể duyệt hồ sơ này: hãy Từ chối và ghi rõ lý do để người nộp đăng ký lại bằng email khác.'));
    }
    if ((await this.prisma.user.count({ where: { phone: application.representativePhone } })) > 0) {
      throw new ConflictException(apiError('PHONE_IN_USE', 'Số điện thoại người đại diện đã thuộc về một tài khoản Smart F&B. Không thể duyệt hồ sơ này: hãy Từ chối với lý do "Số điện thoại đã được dùng cho một tài khoản, vui lòng nộp hồ sơ mới với số khác".'));
    }

    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    const approvalExpiresAt = new Date(now.getTime() + APPROVAL_TTL_MS);
    const expiresAt = activationLinkExpiry(now, approvalExpiresAt);
    const checklist = Object.fromEntries(APPROVAL_CHECKLIST_KEYS.map((key) => [key, true]));
    const email = await this.prisma.$transaction(async (tx) => {
      // Conditional on the current state: two reviewers clicking at once cannot both win.
      const updated = await tx.registrationApplication.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'APPROVED', approvedPlanId: plan.id, reviewedById: adminUserId, reviewedAt: now, rejectionReason: null, approvalExpiresAt, activationTokenHash: this.hashToken(token), activationExpiresAt: expiresAt, activationIssuedAt: now, activationSentAt: null, activationLastOpenedAt: null },
      });
      if (updated.count !== 1) return null;
      // BR-06: review decisions are audited with actor, time, the approved plan and the checklist snapshot (BR-96).
      await this.audit(tx, { actorUserId: adminUserId, applicationId: id, action: 'APPROVE_APPLICATION', note: dto.note?.trim() || 'Duyệt hồ sơ đăng ký', details: { fromStatus: 'PENDING', toStatus: 'APPROVED', planId: plan.id, activationExpiresAt: expiresAt.toISOString(), approvalExpiresAt: approvalExpiresAt.toISOString(), checklist } });
      return tx.emailOutbox.create({ data: {
        recipient: application.representativeEmail,
        subject: 'Kích hoạt doanh nghiệp Smart F&B',
        template: 'REGISTRATION_ACTIVATION',
        payload: { businessName: application.businessName, employeeName: application.representativeName, setupTokenEncrypted: this.emails.sealSetupToken(token), setupPath: '/activate', expiresAt: expiresAt.toISOString(), planName: plan.name, monthlyPrice: Number(plan.monthlyPrice) },
      } });
    });
    if (!email) throw await this.alreadyHandled(id);
    await this.emails.deliver(email.id);

    return this.getRegistrationApplication(id);
  }

  /** BR-68: false once the normalised tax code has had a free trial (any business, ever). */
  private async isTrialAvailable(application: { taxCodeKey: string | null; taxCode: string | null }, db: Pick<PrismaService, 'trialTaxCodeUsage'> = this.prisma) {
    const key = application.taxCodeKey ?? taxCodeKeyFromStored(application.taxCode);
    if (!key) return true;
    return (await db.trialTaxCodeUsage.findUnique({ where: { taxCodeKey: key }, select: { id: true } })) === null;
  }

  async getActivation(token: string) {
    const application = await this.findActivation(token);
    // PS-01 / 30.3: Platform Staff sees when the current link was last opened. Best effort only.
    await this.prisma.registrationApplication.updateMany({ where: { id: application.id, activationTokenHash: this.hashToken(token) }, data: { activationLastOpenedAt: new Date() } }).catch(() => undefined);
    const taxCodeUnused = await this.isTrialAvailable(application);
    const trialAvailable = taxCodeUnused && (await this.findTrialPlan()) !== null;
    return {
      businessName: application.businessName,
      representativeEmail: application.representativeEmail,
      approvedPlan: application.approvedPlan,
      expiresAt: application.activationExpiresAt,
      // A paid approval offers both ways; an approved TRIAL has nothing to pay. The trial button is hidden when the tax code already had one (BR-68)
      // or when the platform has switched the trial plan off.
      options: { paid: application.approvedPlan?.code !== 'TRIAL', trial: trialAvailable },
      trialAvailable,
      trialUnavailableReason: trialAvailable ? null : taxCodeUnused ? 'TRIAL_NOT_OFFERED' : 'TAX_CODE_ALREADY_TRIED',
      trialDays: 14,
    };
  }

  async activateTrial(token: string) {
    const application = await this.findActivation(token);
    const trialPlan = await this.getTrialPlan();
    const emailId = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${application.id}))`;
      const fresh = await tx.registrationApplication.findUniqueOrThrow({ where: { id: application.id } });
      if (fresh.status !== 'APPROVED' || fresh.activationTokenHash !== this.hashToken(token) || fresh.approvedPlanId !== application.approvedPlanId || !fresh.activationExpiresAt || fresh.activationExpiresAt <= new Date()) throw new ConflictException(apiError('ACTIVATION_INVALID', 'Activation link is expired or already used'));
      const checkout = await tx.registrationCheckout.findFirst({
        where: { applicationId: fresh.id, status: { in: ['PENDING', 'PAID', 'NEEDS_REVIEW'] } },
      });
      if (checkout) throw new ConflictException('Hồ sơ đã có giao dịch thanh toán. Vui lòng kiểm tra giao dịch trước khi kích hoạt.');
      // BR-113: same check as the paid path, so a taken email/phone is a clear refusal and not a unique-key error.
      if (await this.isAccountInfoTaken(tx, fresh)) throw this.accountInfoInUse();
      // BR-68 inside the activation transaction; the unique key on the ledger also stops two concurrent activations.
      if (!(await this.isTrialAvailable(fresh, tx))) throw this.trialAlreadyUsed();
      return this.provisionRegistration(tx, fresh, trialPlan, true, { type: 'APPLICANT' });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch(async (error: unknown) => {
      // A concurrent activation with the same tax code can win the unique ledger key between our check and insert.
      if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2002' || error.code === 'P2034')) {
        if (!(await this.isTrialAvailable(application))) throw this.trialAlreadyUsed();
        // Likewise an account created between our check and insert.
        if (await this.isAccountInfoTaken(this.prisma, application)) throw this.accountInfoInUse();
      }
      throw error;
    });
    const emailStatus = await this.emails.deliver(emailId);
    return { emailStatus, activated: true, loginEmail: application.representativeEmail };
  }

  private trialAlreadyUsed() {
    return new ConflictException(apiError('TRIAL_ALREADY_USED', 'Mã số thuế này đã từng dùng thử. Vui lòng chọn thanh toán tháng đầu.'));
  }

  private async isAccountInfoTaken(db: Pick<Prisma.TransactionClient, 'user'>, application: { representativeEmail: string; representativePhone: string }) {
    return (await db.user.count({ where: { OR: [{ email: application.representativeEmail }, { phone: application.representativePhone }] } })) > 0;
  }

  private accountInfoInUse() {
    return new ConflictException(apiError('ACCOUNT_INFO_IN_USE', 'Thông tin đăng ký đã được dùng cho một tài khoản khác. Vui lòng liên hệ nền tảng để được hỗ trợ.'));
  }

  async createActivationCheckout(token: string) {
    const application = await this.findActivation(token);
    const plan = application.approvedPlan;
    if (!plan || !plan.isActive || plan.monthlyPrice.lte(0)) throw new BadRequestException('Approved paid plan is unavailable');
    const amount = Number(plan.monthlyPrice);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new BadRequestException('Plan price must be a whole VND amount');
    const orderCode = String(Date.now() * 1000 + Math.floor(Math.random() * 1000));
    const webUrl = this.config.getOrThrow<string>('PUBLIC_WEB_URL').replace(/\/+$/, '');
    const credentials = this.payosCredentials();
    const existing = await this.prisma.registrationCheckout.findFirst({
      where: { applicationId: application.id, status: 'PENDING' }, orderBy: { createdAt: 'desc' },
    });
    const expired = existing && Date.now() - existing.createdAt.getTime() >= 15 * 60_000 ? existing : null;
    if (expired) await this.retireRegistrationQr(expired);
    const checkout = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${application.id}))`;
      const fresh = await tx.registrationApplication.findUniqueOrThrow({ where: { id: application.id } });
      if (fresh.status !== 'APPROVED' || fresh.activationTokenHash !== this.hashToken(token) || fresh.approvedPlanId !== plan.id || !fresh.activationExpiresAt || fresh.activationExpiresAt <= new Date()) throw new ConflictException('Activation link or approved plan changed');
      if (await this.isAccountInfoTaken(tx, application)) throw this.accountInfoInUse();
      if (await tx.registrationCheckout.findFirst({ where: { applicationId: application.id, status: 'NEEDS_REVIEW' } }))
        throw new ConflictException('Đã ghi nhận khoản thu cần đối soát. Không thanh toán lại.');
      const pending = await tx.registrationCheckout.findFirst({ where: { applicationId: application.id, status: 'PENDING' }, orderBy: { createdAt: 'desc' } });
      if (pending && !pending.checkoutUrl && Date.now() - pending.createdAt.getTime() < 15 * 60_000) throw new ConflictException('QR đang được tạo. Vui lòng thử lại sau.');
      if (pending && Date.now() - pending.createdAt.getTime() < 15 * 60_000 && pending.planId === plan.id && pending.checkoutUrl) return pending;
      if (pending && pending.id !== expired?.id) throw new ConflictException('Trạng thái QR đã thay đổi. Vui lòng tải lại.');
      if (pending) await tx.registrationCheckout.update({ where: { id: pending.id }, data: { status: 'FAILED' } });
      return tx.registrationCheckout.create({ data: { applicationId: application.id, planId: plan.id, providerOrderCode: orderCode, amount } });
    });
    if (checkout.checkoutUrl) return { id: checkout.id, checkoutUrl: checkout.checkoutUrl, status: checkout.status };
    try {
      const payment = await this.payos.createPayment(credentials, {
        orderCode: Number(orderCode), amount, description: `SmartFnB ${plan.code}`.slice(0, 25),
        returnUrl: `${webUrl}/activate?token=${encodeURIComponent(token)}&checkout=${checkout.id}`,
        cancelUrl: `${webUrl}/activate?token=${encodeURIComponent(token)}&checkout=${checkout.id}&cancelled=1`,
        expiredAt: Math.floor(Date.now() / 1000) + 15 * 60,
      });
      const updated = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${application.id}))`;
        const fresh = await tx.registrationApplication.findUniqueOrThrow({ where: { id: application.id } });
        const currentCheckout = await tx.registrationCheckout.findUniqueOrThrow({ where: { id: checkout.id } });
        if (fresh.status !== 'APPROVED' || fresh.activationTokenHash !== this.hashToken(token) || fresh.approvedPlanId !== plan.id || currentCheckout.status !== 'PENDING') throw new ConflictException('Activation changed while creating payment link');
        return tx.registrationCheckout.update({ where: { id: checkout.id }, data: { checkoutUrl: payment.checkoutUrl, paymentLinkId: payment.paymentLinkId } });
      });
      return { id: updated.id, checkoutUrl: updated.checkoutUrl, status: updated.status };
    } catch (error) {
      if (error instanceof PayosApiError && !error.temporary) {
        await this.prisma.registrationCheckout.updateMany({ where: { id: checkout.id, status: 'PENDING' }, data: { status: 'FAILED' } });
      }
      throw error;
    }
  }

  async getActivationCheckout(token: string, checkoutId: string) {
    let application = await this.findActivation(token, true);
    let checkout = await this.prisma.registrationCheckout.findFirst({ where: { id: checkoutId, applicationId: application.id } });
    if (!checkout) throw new NotFoundException('Activation checkout not found');
    // Do not wait for the PayOS webhook: ask PayOS directly and activate as soon as the money is recorded.
    if (await this.recheckActivationPayment(checkout)) {
      checkout = await this.prisma.registrationCheckout.findUniqueOrThrow({ where: { id: checkout.id } });
      application = await this.prisma.registrationApplication.findUniqueOrThrow({ where: { id: application.id }, include: { approvedPlan: { select: servicePlanSelect } } });
    }
    const mail = checkout.status === 'PAID' && application.ownerUserId
      ? await this.prisma.emailOutbox.findFirst({ where: { recipient: application.representativeEmail, template: 'OWNER_ACCOUNT_CREATED', createdAt: { gte: checkout.createdAt } }, orderBy: { createdAt: 'asc' }, select: { status: true } })
      : null;
    return { id: checkout.id, status: checkout.status, checkoutUrl: checkout.checkoutUrl, reviewReason: checkout.reviewReason, emailStatus: mail?.status ?? 'PENDING' };
  }

  /** Last PayOS status read per activation checkout, so page polling cannot hammer PayOS. */
  private readonly activationRechecks = new Map<string, number>();
  static readonly ACTIVATION_RECHECK_INTERVAL_MS = 3_000;

  /**
   * Server-to-server PayOS status read for a pending activation checkout. When PayOS has recorded
   * money, run the same idempotent completion as the webhook (amount and state are re-checked there).
   * Never trusts the browser's return URL. Returns true when a completion was attempted.
   */
  private async recheckActivationPayment(checkout: { id: string; status: string; checkoutUrl: string | null; paymentLinkId: string | null; providerOrderCode: string }): Promise<boolean> {
    if (checkout.status !== 'PENDING' || !checkout.checkoutUrl) return false;
    const now = Date.now();
    const last = this.activationRechecks.get(checkout.id) ?? 0;
    if (now - last < PlatformAdminService.ACTIVATION_RECHECK_INTERVAL_MS) return false;
    this.activationRechecks.set(checkout.id, now);
    if (this.activationRechecks.size > 1_000) {
      for (const [id, at] of this.activationRechecks) if (now - at > 60_000) this.activationRechecks.delete(id);
    }
    try {
      const state = await this.payos.getPayment(this.payosCredentials(), checkout.paymentLinkId ?? checkout.providerOrderCode);
      const paid = Number(state.amountPaid ?? 0);
      if (state.status !== 'PAID' && !(paid > 0)) return false;
      const amount = Number.isSafeInteger(paid) && paid > 0 ? paid : Number(state.amount);
      await this.completePaidActivation(checkout.providerOrderCode, amount);
      return true;
    } catch {
      // PayOS unreachable or a concurrent completion: keep PENDING; the next poll or the webhook finishes it.
      return false;
    }
  }

  async completePaidActivation(orderCode: string, amount: number): Promise<boolean> {
    const checkout = await this.prisma.registrationCheckout.findUnique({ where: { providerOrderCode: orderCode } });
    if (!checkout) return false;
    const emailId = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderCode}))`;
      const fresh = await tx.registrationCheckout.findUniqueOrThrow({ where: { id: checkout.id } });
      if (fresh.status === SubscriptionCheckoutStatus.PAID || fresh.status === SubscriptionCheckoutStatus.NEEDS_REVIEW) return null;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${fresh.applicationId}))`;
      const application = await tx.registrationApplication.findUniqueOrThrow({ where: { id: fresh.applicationId } });
      if (!Number.isSafeInteger(amount) || !fresh.amount.equals(amount) || fresh.status !== SubscriptionCheckoutStatus.PENDING || application.status !== 'APPROVED' || application.approvedPlanId !== fresh.planId || !application.activationExpiresAt || application.activationExpiresAt <= new Date()) {
        await tx.registrationCheckout.update({ where: { id: fresh.id }, data: { status: 'NEEDS_REVIEW', paidAt: new Date(), reviewReason: 'AMOUNT_OR_ACTIVATION_STATE_MISMATCH' } });
        return null;
      }
      const plan = await tx.servicePlan.findUniqueOrThrow({ where: { id: fresh.planId } });
      const sentEmailId = await this.provisionRegistration(tx, application, plan, false, { type: 'SYSTEM' });
      await tx.registrationCheckout.update({ where: { id: fresh.id }, data: { status: 'PAID', paidAt: new Date() } });
      return sentEmailId;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable  }).catch(async error => {
      // A concurrent signup can still claim the unique email/phone after QR creation.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      await this.prisma.registrationCheckout.updateMany({
        where: { id: checkout.id, status: { notIn: ['PAID', 'NEEDS_REVIEW'] } },
        data: { status: 'NEEDS_REVIEW', paidAt: new Date(), reviewReason: 'Thông tin tạo doanh nghiệp hoặc tài khoản đã tồn tại' },
      });
      return null;
    });
    if (emailId) await this.emails.deliver(emailId);
    return true;
  }

  async confirmRegistrationCheckoutManually(checkoutId: string, note: string, actorUserId: string) {
    const emailId = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${checkoutId}))`;
        const checkout = await tx.registrationCheckout.findUnique({ where: { id: checkoutId } });
        if (!checkout) throw new NotFoundException('Registration invoice not found');
        if (checkout.status !== SubscriptionCheckoutStatus.NEEDS_REVIEW) {
          throw new ConflictException('Only an invoice that needs review can be confirmed manually');
        }
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${checkout.applicationId}))`;
        const application = await tx.registrationApplication.findUnique({
          where: { id: checkout.applicationId },
        });
        if (!application || application.status !== 'APPROVED' || application.approvedPlanId !== checkout.planId) {
          throw new ConflictException('Registration state changed; this invoice cannot be confirmed manually');
        }
        const plan = await tx.servicePlan.findUniqueOrThrow({ where: { id: checkout.planId } });
        const ownerEmailId = await this.provisionRegistration(tx, application, plan, false, { type: 'USER', userId: actorUserId });
        const now = new Date();
        await tx.registrationCheckout.update({
          where: { id: checkout.id },
          data: { status: SubscriptionCheckoutStatus.PAID, paidAt: checkout.paidAt ?? now },
        });
        await tx.platformSupportAction.create({
          data: {
            actorUserId,
            applicationId: application.id,
            action: 'CONFIRM_REGISTRATION_INVOICE',
            note: note.trim(),
            details: { checkoutId: checkout.id, previousReviewReason: checkout.reviewReason },
          },
        });
        return ownerEmailId;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    await this.emails.deliver(emailId);
    return this.prisma.registrationCheckout.findUniqueOrThrow({
      where: { id: checkoutId },
      select: { id: true, status: true, paidAt: true, reviewReason: true },
    });
  }


  /** Resend and change-plan are closed once the 30-day approval window is over (the worker then expires the application). */
  private assertApprovalOpen(application: { approvalExpiresAt?: Date | null }, now = new Date()) {
    if (approvalIsOver(application.approvalExpiresAt, now)) {
      throw new ConflictException(apiError('APPROVAL_EXPIRED', 'Hồ sơ đã quá 30 ngày kể từ khi được duyệt nên không thể cấp lại liên kết kích hoạt.'));
    }
  }

  /** Staff resend right after someone else (the applicant, or another staff member) got a link: do not replace it again. */
  private assertNotJustRenewed(application: { activationIssuedAt?: Date | null }, now = new Date()) {
    const issuedAt = application.activationIssuedAt;
    if (issuedAt && now.getTime() - issuedAt.getTime() < LINK_RENEWED_GUARD_MS) {
      throw new ConflictException(apiError('LINK_ALREADY_RENEWED', 'Vừa có liên kết kích hoạt mới được gửi tới khách. Tải lại hồ sơ để xem.', { issuedAt: issuedAt.toISOString() }));
    }
  }

  private errorCode(error: unknown): string | undefined {
    if (!(error instanceof HttpException)) return undefined;
    const body = error.getResponse();
    return typeof body === 'object' && body !== null ? (body as { code?: string }).code : undefined;
  }

  async changeApprovedPlan(id: string, planId: string, note: string, actorUserId: string) {
    if (note.trim().length < 3) throw new BadRequestException('Nhập ghi chú yêu cầu ít nhất 3 ký tự');
    const plan = await this.getActivePlan(planId);
    if (plan.code === 'TRIAL' || plan.monthlyPrice.lte(0)) throw new BadRequestException('Chọn một gói trả phí. Dùng thử do người nộp chọn ở trang kích hoạt.');
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    const emailId = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
      const application = await tx.registrationApplication.findUnique({ where: { id } });
      if (!application || application.status !== 'APPROVED') throw new ConflictException('Only approved applications awaiting activation can change plan');
      this.assertApprovalOpen(application, now);
      const checkout = await tx.registrationCheckout.findFirst({ where: { applicationId: id }, select: { id: true } });
      if (checkout) throw new ConflictException('Hồ sơ đã tạo hóa đơn kỳ đầu. Sau khi kích hoạt, có thể đăng ký đổi gói cho kỳ kế tiếp.');
      if (application.approvedPlanId === planId) throw new BadRequestException('Chọn gói khác với gói đã duyệt');
      const expiresAt = activationLinkExpiry(now, application.approvalExpiresAt);
      await tx.registrationApplication.update({ where: { id }, data: { approvedPlanId: planId, activationTokenHash: this.hashToken(token), activationExpiresAt: expiresAt, activationIssuedAt: now, activationSentAt: null, activationLastOpenedAt: null } });
      await tx.platformSupportAction.create({ data: { actorUserId, actorType: 'USER', applicationId: id, action: 'CHANGE_APPROVED_PLAN', note: note.trim(), details: { fromPlanId: application.approvedPlanId, toPlanId: planId, activationExpiresAt: expiresAt.toISOString() } } });
      const email = await tx.emailOutbox.create({ data: { recipient: application.representativeEmail, subject: 'Cập nhật gói kích hoạt Smart F&B', template: 'REGISTRATION_ACTIVATION', payload: { businessName: application.businessName, employeeName: application.representativeName, setupTokenEncrypted: this.emails.sealSetupToken(token), setupPath: '/activate', expiresAt: expiresAt.toISOString(), planName: plan.name } } });
      return email.id;
    });
    await this.emails.deliver(emailId);
    return this.getRegistrationApplication(id);
  }

  private async retireRegistrationQr(pending: { providerOrderCode: string; paymentLinkId: string | null }) {
    const credentials = this.payosCredentials();
    const key = pending.paymentLinkId ?? pending.providerOrderCode;
    const checkPending = () => new ConflictException(apiError('PAYMENT_CHECK_PENDING', 'Chưa xác minh được trạng thái QR với PayOS. Vui lòng thử lại sau.'));
    const readState = () => this.payos.getPayment(credentials, key).catch(() => { throw checkPending(); });
    let state = await readState();
    if (state.status === 'PENDING' && !state.amountPaid) {
      try { await this.payos.cancelPayment(credentials, key, 'Thay liên kết thanh toán kích hoạt'); }
      catch { /* The provider may already have processed a payment. Re-read its state. */ }
      state = await readState();
    }
    if (state.status === 'PAID' || Number(state.amountPaid) > 0) {
      if (Number.isSafeInteger(state.amountPaid) && Number(state.amountPaid) > 0)
        await this.completePaidActivation(pending.providerOrderCode, Number(state.amountPaid));
      throw new ConflictException(apiError('PAYMENT_RECORDED', 'PayOS đã ghi nhận tiền. Kiểm tra trạng thái kích hoạt hoặc đối soát trước khi tiếp tục.'));
    }
    if (!['CANCELLED', 'EXPIRED'].includes(state.status ?? '')) throw checkPending();
  }

  /** PS-01: Platform Staff sends a new activation link (note required). */
  async resendActivation(id: string, note: string, actorUserId: string) {
    await this.reissueActivation(id, { actor: { type: 'USER', userId: actorUserId }, note: note.trim(), subject: 'Liên kết kích hoạt Smart F&B mới' });
    return this.getRegistrationApplication(id);
  }

  /**
   * Issues a new activation link for an APPROVED application: a waiting first-period QR is retired with PayOS first,
   * then, under the application lock, the old link dies (new hash), pending checkouts fail, the action is audited
   * and the email is queued. `onlyIfTokenHash` is the applicant path: the link they hold must still be the current,
   * expired one, so a link renewed meanwhile (by Platform Staff, say) is not replaced a second time.
   */
  private async reissueActivation(id: string, options: { actor: { type: 'USER' | 'APPLICANT'; userId?: string }; note: string; subject: string; onlyIfTokenHash?: string }) {
    const before = await this.prisma.registrationApplication.findUnique({ where: { id }, select: { status: true, approvalExpiresAt: true, activationIssuedAt: true } });
    if (!before || before.status !== 'APPROVED') throw new ConflictException('Only approved applications awaiting activation can receive a new link');
    this.assertApprovalOpen(before);
    if (options.actor.type === 'USER') this.assertNotJustRenewed(before);
    const pending = await this.prisma.registrationCheckout.findFirst({
      where: { applicationId: id, status: 'PENDING' }, orderBy: { createdAt: 'desc' },
    });
    if (pending) await this.retireRegistrationQr(pending);
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    const issued = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
      const application = await tx.registrationApplication.findUnique({ where: { id }, include: { approvedPlan: true } });
      if (!application || application.status !== 'APPROVED') throw new ConflictException('Only approved applications awaiting activation can receive a new link');
      if (options.onlyIfTokenHash) {
        if (application.activationTokenHash !== options.onlyIfTokenHash) throw new ConflictException(apiError('LINK_ALREADY_RENEWED', 'Một liên kết mới đã được gửi tới email của bạn. Hãy mở liên kết trong email gần nhất.'));
        if (application.activationExpiresAt && application.activationExpiresAt > now) throw new ConflictException(apiError('LINK_STILL_VALID', 'Liên kết hiện tại vẫn còn hiệu lực.'));
      }
      this.assertApprovalOpen(application, now);
      if (options.actor.type === 'USER') this.assertNotJustRenewed(application, now);
      const current = await tx.registrationCheckout.findFirst({
        where: { applicationId: id, status: { in: ['PENDING', 'NEEDS_REVIEW'] } }, orderBy: { createdAt: 'desc' },
      });
      if (current && (current.status === 'NEEDS_REVIEW' || current.id !== pending?.id))
        throw new ConflictException('Thanh toán đã thay đổi. Tải lại hồ sơ để kiểm tra.');
      const expiresAt = activationLinkExpiry(now, application.approvalExpiresAt);
      await tx.registrationApplication.update({ where: { id }, data: { activationTokenHash: this.hashToken(token), activationExpiresAt: expiresAt, activationIssuedAt: now, activationSentAt: null, activationLastOpenedAt: null } });
      await tx.registrationCheckout.updateMany({ where: { applicationId: id, status: 'PENDING' }, data: { status: 'FAILED' } });
      await this.audit(tx, { actorType: options.actor.type, actorUserId: options.actor.userId ?? null, applicationId: id, action: 'RESEND_ACTIVATION', note: options.note, details: { activationExpiresAt: expiresAt.toISOString() } });
      const email = await tx.emailOutbox.create({ data: { recipient: application.representativeEmail, subject: options.subject, template: 'REGISTRATION_ACTIVATION', payload: { businessName: application.businessName, employeeName: application.representativeName, setupTokenEncrypted: this.emails.sealSetupToken(token), setupPath: '/activate', expiresAt: expiresAt.toISOString(), planName: application.approvedPlan?.name, monthlyPrice: application.approvedPlan ? Number(application.approvedPlan.monthlyPrice) : undefined } } });
      return { emailId: email.id, expiresAt, recipient: application.representativeEmail };
    });
    await this.emails.deliver(issued.emailId);
    return issued;
  }

  /**
   * The applicant asks for a new link from the "link expired" page. Limits (per IP, then per application) apply before
   * anything is issued; the answer carries only the masked address and the new expiry.
   */
  async resendActivationToApplicant(token: string, ipAddress?: string) {
    await this.ipLimit.hitResendIp(ipAddress);
    const application = await this.findActivation(token, false, true);
    if (application.activationExpiresAt && application.activationExpiresAt > new Date()) {
      throw new ConflictException(apiError('LINK_STILL_VALID', 'Liên kết hiện tại vẫn còn hiệu lực. Hãy mở liên kết trong email gần nhất.'));
    }
    await this.ipLimit.hitResendApplication(application.id);
    try {
      const issued = await this.reissueActivation(application.id, {
        actor: { type: 'APPLICANT' },
        note: 'Người nộp hồ sơ tự gửi lại liên kết kích hoạt',
        subject: 'Liên kết kích hoạt Smart F&B mới',
        onlyIfTokenHash: this.hashToken(token),
      });
      return { maskedEmail: maskEmail(issued.recipient), expiresAt: issued.expiresAt };
    } catch (error) {
      if (this.errorCode(error) === 'PAYMENT_RECORDED') {
        // PayOS had already taken the money: the payment is settled above, so the page should go to "activated".
        const fresh = await this.prisma.registrationApplication.findUnique({ where: { id: application.id }, select: { status: true } });
        if (fresh?.status === 'ACTIVATED') throw new ConflictException(apiError('ALREADY_ACTIVATED', 'Doanh nghiệp đã được kích hoạt. Vui lòng đăng nhập.'));
      }
      throw error;
    }
  }

  /**
   * Worker step: an APPROVED application past its 30-day approval window. A first-period QR is checked with PayOS first:
   * paid → activate instead; otherwise the waiting QR is cancelled. Then the application becomes EXPIRED (APPROVAL_TIMEOUT)
   * and is closed (the evidence-file retention starts). The link hash is kept so the page can say why it no longer works.
   */
  async expireApproval(id: string): Promise<'EXPIRED' | 'ACTIVATED' | 'SKIPPED'> {
    const pending = await this.prisma.registrationCheckout.findFirst({ where: { applicationId: id, status: 'PENDING' }, orderBy: { createdAt: 'desc' } });
    if (pending) {
      try {
        await this.retireRegistrationQr(pending);
      } catch (error) {
        const code = this.errorCode(error);
        if (code === 'PAYMENT_RECORDED') {
          const fresh = await this.prisma.registrationApplication.findUnique({ where: { id }, select: { status: true } });
          return fresh?.status === 'ACTIVATED' ? 'ACTIVATED' : 'SKIPPED';
        }
        if (code === 'PAYMENT_CHECK_PENDING') return 'SKIPPED';
        throw error;
      }
    }
    const now = new Date();
    const emailId = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
      // Money was recorded for this application: Platform Staff settles it, the application must not expire under them.
      if (await tx.registrationCheckout.findFirst({ where: { applicationId: id, status: { in: ['PAID', 'NEEDS_REVIEW'] } }, select: { id: true } })) return null;
      const result = await tx.registrationApplication.updateMany({
        where: { id, status: 'APPROVED', approvalExpiresAt: { lte: now } },
        data: { status: 'EXPIRED', expiredReason: 'APPROVAL_TIMEOUT', closedAt: now, activationExpiresAt: now },
      });
      if (result.count !== 1) return null;
      await tx.registrationCheckout.updateMany({ where: { applicationId: id, status: 'PENDING' }, data: { status: 'FAILED' } });
      await this.audit(tx, { actorType: 'SYSTEM', applicationId: id, action: 'EXPIRE_APPROVAL', note: 'Quá 30 ngày kể từ khi duyệt mà chưa kích hoạt', details: { fromStatus: 'APPROVED', toStatus: 'EXPIRED', expiredReason: 'APPROVAL_TIMEOUT' } });
      const application = await tx.registrationApplication.findUniqueOrThrow({ where: { id }, select: { applicationCode: true, businessName: true, representativeName: true, representativeEmail: true } });
      const email = await tx.emailOutbox.create({ data: {
        recipient: application.representativeEmail,
        subject: 'Hồ sơ đăng ký Smart F&B đã hết hạn kích hoạt',
        template: 'REGISTRATION_APPROVAL_EXPIRED',
        payload: { applicationCode: application.applicationCode, businessName: application.businessName, representativeName: application.representativeName, setupPath: '/signup' },
      } });
      return email.id;
    });
    if (!emailId) return 'SKIPPED';
    await this.emails.deliver(emailId).catch(() => undefined);
    return 'EXPIRED';
  }

  /**
   * Resolves an activation link. Failures carry a stable `code` so the web can show the right page:
   * INVALID (unknown, or the link was replaced), EXPIRED (past its 7 days; carries the masked address and `canResend`),
   * APPROVAL_EXPIRED (30 days since approval), ALREADY_ACTIVATED, CANCELLED.
   * `allowExpiredLink` is for the applicant's "send me a new link" call, which needs the application of an expired link.
   */
  private async findActivation(token: string, allowActivated = false, allowExpiredLink = false) {
    const application = await this.prisma.registrationApplication.findUnique({ where: { activationTokenHash: this.hashToken(token) }, include: { approvedPlan: { select: servicePlanSelect } } });
    if (!application) throw new NotFoundException(apiError('INVALID', 'Liên kết kích hoạt không hợp lệ.'));
    if (application.status === 'ACTIVATED') {
      if (allowActivated) return application;
      throw new ConflictException(apiError('ALREADY_ACTIVATED', 'Doanh nghiệp đã được kích hoạt. Vui lòng đăng nhập.'));
    }
    if (application.status === 'CANCELLED') throw new GoneException(apiError('CANCELLED', 'Hồ sơ đã được hủy.'));
    const approvalExpired = apiError('APPROVAL_EXPIRED', 'Hồ sơ đã quá 30 ngày kể từ khi được duyệt mà chưa kích hoạt. Vui lòng nộp hồ sơ mới.');
    if (application.status === 'EXPIRED' && application.expiredReason === 'APPROVAL_TIMEOUT') throw new GoneException(approvalExpired);
    if (application.status !== 'APPROVED') throw new NotFoundException(apiError('INVALID', 'Liên kết kích hoạt không hợp lệ.'));
    // The worker does the bookkeeping within minutes; the link must not work, or say the wrong thing, in the meantime.
    if (approvalIsOver(application.approvalExpiresAt)) throw new GoneException(approvalExpired);
    if (!application.activationExpiresAt || application.activationExpiresAt <= new Date()) {
      if (allowExpiredLink) return application;
      const recorded = await this.prisma.registrationCheckout.findFirst({ where: { applicationId: application.id, status: { in: ['PAID', 'NEEDS_REVIEW'] } }, select: { id: true } });
      throw new GoneException(apiError('EXPIRED', 'Liên kết kích hoạt đã hết hạn.', { maskedEmail: maskEmail(application.representativeEmail), canResend: !recorded }));
    }
    return application;
  }

  private async provisionRegistration(tx: Prisma.TransactionClient, application: { id: string; businessName: string; representativeName: string; representativeEmail: string; representativePhone: string; taxCode: string | null; taxCodeKey?: string | null; headquartersAddress: string | null; reviewedById: string | null }, plan: { id: string; monthlyPrice: Prisma.Decimal }, trial: boolean, actor: { type: 'USER' | 'APPLICANT' | 'SYSTEM'; userId?: string } = { type: 'SYSTEM' }): Promise<string> {
    const ownerRole = await tx.role.findUnique({ where: { code: AppRole.OWNER } });
    if (!ownerRole) throw new ConflictException('OWNER role is not configured');
    const now = new Date();
    const expiresAt = trial ? new Date(now.getTime() + 14 * 24 * 60 * 60_000) : this.addMonths(now, 1);
    const setupExpiresAt = new Date(now.getTime() + 24 * 60 * 60_000);
    const setupToken = randomBytes(32).toString('base64url');
    const passwordHash = await this.passwordService.hash(randomBytes(48).toString('base64url'));
    const names = this.splitName(application.representativeName);
    const chain = await tx.restaurantChain.create({ data: { code: this.generateCode('BIZ'), name: application.businessName, email: application.representativeEmail, phone: application.representativePhone, taxCode: application.taxCode, headquartersAddress: application.headquartersAddress } });
    const user = await tx.user.create({ data: { email: application.representativeEmail, phone: application.representativePhone, passwordHash, roleId: ownerRole.id, status: UserStatus.INACTIVE } });
    const owner = await tx.owner.create({ data: { ownerCode: this.generateCode('OWN'), userId: user.id, firstName: names.firstName, lastName: names.lastName } });
    await tx.ownerChainAssignment.create({ data: { ownerId: owner.id, chainId: chain.id, assignedById: application.reviewedById } });
    await tx.businessBranding.create({ data: { chainId: chain.id, displayName: application.businessName } });
    const subscription = await tx.businessSubscription.create({ data: { chainId: chain.id, planId: plan.id, monthlyPrice: plan.monthlyPrice, startsAt: now, expiresAt, trialStartedAt: trial ? now : null, trialEndsAt: trial ? expiresAt : null } });
    // Freeze the first period like every later one (BR-72); trial periods carry the TRIAL limits.
    const fullPlan = await tx.servicePlan.findUniqueOrThrow({ where: { id: plan.id } });
    await this.schedule.recordPeriod(tx, {
      subscriptionId: subscription.id, chainId: chain.id, plan: fullPlan, selection: { extraBranches: 0, accountPacks: 0 },
      monthlyPrice: Math.round(Number(plan.monthlyPrice)), extraBranchPrice: 0, accountPackPrice: 0,
      startsAt: now, endsAt: expiresAt, invoiceId: null, source: trial ? 'TRIAL' : 'ACTIVATION', keepBranchIds: null, keepAccountIds: null,
    });
    await tx.subscriptionPeriod.updateMany({ where: { subscriptionId: subscription.id, startsAt: now }, data: { appliedAt: now } });
    await tx.businessSubscriptionEvent.create({ data: { subscriptionId: subscription.id, type: SubscriptionEventType.CREATED, toPlanId: plan.id, changedById: application.reviewedById, note: trial ? 'Free trial chosen during activation' : 'First month paid through platform PayOS' } });
    if (trial) {
      // BR-68 ledger: one trial per tax code, enforced by the unique key even under concurrency.
      const key = application.taxCodeKey ?? taxCodeKeyFromStored(application.taxCode);
      if (key) await tx.trialTaxCodeUsage.create({ data: { taxCodeKey: key, chainId: chain.id, applicationId: application.id } });
    }
    await tx.passwordSetupToken.create({ data: { userId: user.id, tokenHash: this.hashToken(setupToken), expiresAt: setupExpiresAt } });
    const email = await tx.emailOutbox.create({ data: { recipient: user.email, subject: 'Thiết lập tài khoản Brand Manager Smart F&B', template: 'OWNER_ACCOUNT_CREATED', payload: { businessName: application.businessName, employeeName: application.representativeName, loginEmail: user.email, setupTokenEncrypted: this.emails.sealSetupToken(setupToken), setupPath: '/setup-password', expiresAt: setupExpiresAt.toISOString() } } });
    // The tracking link dies with the application (BR-95); the activation link stays so reopening it shows ALREADY_ACTIVATED.
    await tx.registrationApplication.update({ where: { id: application.id }, data: { status: 'ACTIVATED', activatedAt: now, closedAt: now, approvedChainId: chain.id, ownerUserId: user.id } });
    // BR-06: activation is audited for both ways (trial or first month paid), also when nobody is logged in.
    await this.audit(tx, {
      actorType: actor.type,
      actorUserId: actor.userId ?? null,
      applicationId: application.id,
      chainId: chain.id,
      action: trial ? 'ACTIVATE_TRIAL' : 'ACTIVATE_PAID',
      note: trial ? 'Kích hoạt dùng thử 14 ngày' : 'Kích hoạt sau khi thanh toán tháng đầu',
      details: { planId: plan.id, expiresAt: expiresAt.toISOString() },
    });
    return email.id;
  }

  private payosCredentials() {
    const clientId = this.config.get<string>('PLATFORM_PAYOS_CLIENT_ID')?.trim();
    const apiKey = this.config.get<string>('PLATFORM_PAYOS_API_KEY')?.trim();
    const checksumKey = this.config.get<string>('PLATFORM_PAYOS_CHECKSUM_KEY')?.trim();
    if (!clientId || !apiKey || !checksumKey) throw new ConflictException('Platform PayOS credentials are not configured');
    return { clientId, apiKey, checksumKey };
  }

  async rejectRegistrationApplication(id: string, reason: string, adminUserId: string) {
    const rejectionReason = reason.trim();
    const emailId = await this.prisma.$transaction(async (transaction) => {
      const now = new Date();
      const result = await transaction.registrationApplication.updateMany({
        where: { id, status: 'PENDING' },
        data: {
          status: 'REJECTED',
          rejectionReason,
          reviewedById: adminUserId,
          reviewedAt: now,
          closedAt: now,
        },
      });
      if (result.count === 0) return null;
      await this.audit(transaction, { actorUserId: adminUserId, applicationId: id, action: 'REJECT_APPLICATION', note: rejectionReason, details: { fromStatus: 'PENDING', toStatus: 'REJECTED' } });

      const application = await transaction.registrationApplication.findUniqueOrThrow({
        where: { id },
        select: {
          applicationCode: true,
          businessName: true,
          representativeName: true,
          representativeEmail: true,
        },
      });
      const email = await transaction.emailOutbox.create({
        data: {
          recipient: application.representativeEmail,
          subject: 'Kết quả hồ sơ đăng ký Smart F&B',
          template: 'REGISTRATION_APPLICATION_REJECTED',
          payload: {
            applicationCode: application.applicationCode,
            businessName: application.businessName,
            representativeName: application.representativeName,
            rejectionReason,
          },
        },
      });
      return email.id;
    });
    if (!emailId) throw await this.alreadyHandled(id);
    await this.emails.deliver(emailId);
    return this.getRegistrationApplication(id);
  }

  /** Staff asks for specific evidence again: PENDING → NEEDS_INFO (BR-96). The tracking link is rotated so the email can carry it. */
  async requestRegistrationInfo(id: string, documentTypes: string[], note: string, actorUserId: string) {
    const text = note.trim();
    if (text.length < 3) throw new BadRequestException('Nhập ghi chú yêu cầu ít nhất 3 ký tự');
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + NEEDS_INFO_TTL_MS);
    const emailId = await this.prisma.$transaction(async (tx) => {
      const result = await tx.registrationApplication.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'NEEDS_INFO', needsInfoTypes: documentTypes, needsInfoNote: text, needsInfoAt: now, needsInfoExpiresAt: expiresAt, reviewedById: actorUserId, reviewedAt: now, trackingTokenHash: this.hashToken(token) },
      });
      if (result.count === 0) return null;
      await this.audit(tx, { actorUserId, applicationId: id, action: 'REQUEST_INFO', note: text, details: { fromStatus: 'PENDING', toStatus: 'NEEDS_INFO', documentTypes, expiresAt: expiresAt.toISOString() } });
      const application = await tx.registrationApplication.findUniqueOrThrow({ where: { id }, select: { applicationCode: true, businessName: true, representativeName: true, representativeEmail: true } });
      const email = await tx.emailOutbox.create({ data: {
        recipient: application.representativeEmail,
        subject: 'Hồ sơ đăng ký Smart F&B cần bổ sung',
        template: 'REGISTRATION_NEEDS_INFO',
        payload: { applicationCode: application.applicationCode, businessName: application.businessName, representativeName: application.representativeName, setupTokenEncrypted: this.emails.sealSetupToken(token), setupPath: TRACKING_PATH, expiresAt: expiresAt.toISOString(), documentTypes, noteText: text },
      } });
      return email.id;
    });
    if (!emailId) throw await this.alreadyHandled(id);
    await this.emails.deliver(emailId);
    return this.getRegistrationApplication(id);
  }

  /**
   * Cancels an open application (PENDING, NEEDS_INFO or APPROVED). For an approved one the activation link dies
   * and a waiting PayOS QR is cancelled first, with the same logic as resending the activation link.
   */
  async cancelRegistration(id: string, actor: { type: 'APPLICANT' | 'USER'; userId?: string }, note = 'Người nộp hồ sơ tự hủy') {
    const pending = await this.prisma.registrationCheckout.findFirst({ where: { applicationId: id, status: 'PENDING' }, orderBy: { createdAt: 'desc' } });
    if (pending) await this.retireRegistrationQr(pending);
    const emailId = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
      const recorded = await tx.registrationCheckout.findFirst({ where: { applicationId: id, status: { in: ['PAID', 'NEEDS_REVIEW'] } }, select: { id: true } });
      if (recorded) throw new ConflictException(apiError('PAYMENT_RECORDED', 'Đã ghi nhận thanh toán cho hồ sơ này nên không thể hủy. Vui lòng liên hệ hỗ trợ.'));
      const now = new Date();
      const result = await tx.registrationApplication.updateMany({
        where: { id, status: { in: ['PENDING', 'NEEDS_INFO', 'APPROVED'] } },
        data: { status: 'CANCELLED', closedAt: now, needsInfoTypes: Prisma.DbNull, needsInfoNote: null, needsInfoExpiresAt: null },
      });
      if (result.count === 0) return null;
      await tx.registrationCheckout.updateMany({ where: { applicationId: id, status: 'PENDING' }, data: { status: 'FAILED' } });
      await this.audit(tx, { actorType: actor.type, actorUserId: actor.userId ?? null, applicationId: id, action: 'CANCEL_APPLICATION', note, details: { toStatus: 'CANCELLED' } });
      const application = await tx.registrationApplication.findUniqueOrThrow({ where: { id }, select: { applicationCode: true, businessName: true, representativeName: true, representativeEmail: true } });
      const email = await tx.emailOutbox.create({ data: {
        recipient: application.representativeEmail,
        subject: 'Hồ sơ đăng ký Smart F&B đã được hủy',
        template: 'REGISTRATION_CANCELLED',
        payload: { applicationCode: application.applicationCode, businessName: application.businessName, representativeName: application.representativeName },
      } });
      return email.id;
    });
    if (!emailId) throw new ConflictException(apiError('NOT_CANCELLABLE', 'Hồ sơ không còn ở trạng thái có thể hủy.'));
    await this.emails.deliver(emailId);
    return { cancelled: true };
  }

  listServicePlans() {
    return this.prisma.servicePlan.findMany({
      select: servicePlanSelect,
      orderBy: [{ isActive: 'desc' }, { monthlyPrice: 'asc' }],
    });
  }

  /** Plans on sale. The registration form also asks for the free trial; price lists and upgrades do not. */
  listPublicServicePlans(includeTrial = false) {
    const paid = { isActive: true, code: { not: 'TRIAL' }, monthlyPrice: { gt: 0 } };
    return this.prisma.servicePlan.findMany({
      where: includeTrial ? { OR: [paid, { isActive: true, code: 'TRIAL' }] } : paid,
      select: publicServicePlanSelect,
      orderBy: [{ monthlyPrice: 'asc' }, { name: 'asc' }],
    });
  }

  async createServicePlan(dto: CreateServicePlanDto) {
    if (dto.code === 'TRIAL') {
      throw new BadRequestException('Mã TRIAL dành riêng cho gói dùng thử có sẵn. Hãy sửa gói đó hoặc dùng mã khác.');
    }
    this.assertAddonPricing(dto);
    try {
      return await this.prisma.servicePlan.create({
        data: { ...dto, maxTables: dto.maxTables ?? 1 },
        select: servicePlanSelect,
      });
    } catch (error) {
      this.rethrowUniqueConflict(error, 'Service plan code already exists');
    }
  }

  /** An add-on that is switched on must have a price; a 0 price used to silently stop the sale. */
  private assertAddonPricing(plan: { extraBranchEnabled?: boolean; extraBranchPrice?: number; extraAccountPackEnabled?: boolean; extraAccountPackPrice?: number }) {
    if (plan.extraBranchEnabled && !((plan.extraBranchPrice ?? 0) > 0))
      throw new BadRequestException('Bật bán thêm chi nhánh thì giá thêm 1 chi nhánh phải lớn hơn 0');
    if ((plan.extraAccountPackEnabled ?? true) && !((plan.extraAccountPackPrice ?? 50000) > 0))
      throw new BadRequestException('Bật bán gói tài khoản thì giá gói phải lớn hơn 0');
  }

  /** TRIAL is edited like any plan, but its code is how trials are recognised, and a trial is free with nothing to buy on top. */
  private assertTrialPlanRules(currentCode: string, dto: UpdateServicePlanDto) {
    if (currentCode !== 'TRIAL') {
      if (dto.code === 'TRIAL') throw new BadRequestException('Mã TRIAL dành riêng cho gói dùng thử.');
      return;
    }
    if (dto.code !== undefined && dto.code !== 'TRIAL') throw new BadRequestException('Không đổi được mã của gói dùng thử.');
    if (dto.monthlyPrice !== undefined && dto.monthlyPrice !== 0) throw new BadRequestException('Gói dùng thử luôn miễn phí, giá phải là 0.');
    if (dto.extraBranchEnabled || dto.extraAccountPackEnabled) throw new BadRequestException('Gói dùng thử không bán thêm chi nhánh hay tài khoản.');
  }

  async updateServicePlan(id: string, dto: UpdateServicePlanDto) {
    await this.ensurePlanExists(id);
    const existing = await this.prisma.servicePlan.findUniqueOrThrow({ where: { id } });
    this.assertTrialPlanRules(existing.code, dto);
    this.assertAddonPricing({ ...existing, ...dto });
    try {
      return await this.prisma.servicePlan.update({
        where: { id },
        data: dto,
        select: servicePlanSelect,
      });
    } catch (error) {
      this.rethrowUniqueConflict(error, 'Service plan code already exists');
    }
  }

  async listBusinesses(query: PaginationQueryDto) {
    const search = query.search?.trim();
    const where: Prisma.RestaurantChainWhereInput = {
      deletedAt: null,
      ...(search
        ? {
            OR: [
              { code: { contains: search, mode: Prisma.QueryMode.insensitive } },
              { name: { contains: search, mode: Prisma.QueryMode.insensitive } },
              { taxCode: { contains: search, mode: Prisma.QueryMode.insensitive } },
              {
                registrationApplication: {
                  representativeName: { contains: search, mode: Prisma.QueryMode.insensitive },
                },
              },
            ],
          }
        : {}),
    };
    const [chains, total] = await Promise.all([
      this.prisma.restaurantChain.findMany({
        where,
        select: this.businessBaseSelect(),
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.restaurantChain.count({ where }),
    ]);
    const items = await Promise.all(chains.map((chain) => this.addBusinessUsage(chain)));
    return this.paginate(items, total, query.page, query.limit);
  }

  async getBusiness(id: string) {
    const chain = await this.prisma.restaurantChain.findFirst({
      where: { id, deletedAt: null },
      select: this.businessBaseSelect(),
    });
    if (!chain) {
      throw new NotFoundException('Business not found');
    }
    return this.addBusinessUsage(chain);
  }

  /** Legacy single-plan endpoint; same audited registration as {@link scheduleNextPeriod}. */
  async scheduleNextPlan(businessId: string, planId: string, note: string, actorUserId: string, role: 'PLATFORM_STAFF' | 'PLATFORM_ADMIN' = 'PLATFORM_STAFF') {
    await this.ensureBusiness(businessId);
    await this.schedule.putNextPlan(businessId, planId, {}, { role, userId: actorUserId, note });
    return this.getBusiness(businessId);
  }

  /**
   * Platform Staff (and Admin) register the next period on the customer's request: plan, add-ons and
   * the BR-11 keep lists, with a mandatory note and an audit row. Never pays and never changes the
   * current period (BR-10, BR-74).
   */
  async scheduleNextPeriod(
    businessId: string,
    dto: { planId?: string; extraBranches?: number; accountPacks?: number; keepBranchIds?: string[]; keepAccountIds?: string[]; clear?: boolean; note: string },
    actorUserId: string,
    role: 'PLATFORM_STAFF' | 'PLATFORM_ADMIN',
  ) {
    await this.ensureBusiness(businessId);
    const actor = { role, userId: actorUserId, note: dto.note };
    const keep = { keepBranchIds: dto.keepBranchIds, keepAccountIds: dto.keepAccountIds };
    return dto.clear
      ? this.schedule.clearNextPlan(businessId, keep, actor)
      : this.schedule.register(businessId, { planId: dto.planId, extraBranches: dto.extraBranches, accountPacks: dto.accountPacks, ...keep }, actor);
  }

  async getNextPeriod(businessId: string, draft?: { planId?: string; extraBranches?: number; accountPacks?: number }) {
    await this.ensureBusiness(businessId);
    const [preview, candidates, invoices] = await Promise.all([
      this.schedule.preview(businessId, draft),
      this.schedule.keepCandidates(businessId),
      this.prisma.subscriptionInvoice.findMany({ where: { chainId: businessId }, include: { lines: true }, orderBy: { createdAt: 'desc' }, take: 12 }),
    ]);
    return { preview, candidates, invoices };
  }

  private async ensureBusiness(id: string) {
    const exists = await this.prisma.restaurantChain.count({ where: { id, deletedAt: null } });
    if (!exists) throw new NotFoundException('Business not found');
  }

  async renewSubscription(businessId: string, dto: RenewSubscriptionDto, adminUserId: string) {
    const subscription = await this.getSubscription(businessId);
    const pendingCheckout = await this.prisma.subscriptionCheckout.findFirst({ where: { chainId: businessId, status: 'PENDING' }, select: { id: true } });
    if (pendingCheckout) throw new ConflictException('A PayOS payment is still pending; reconcile or cancel it before manual renewal');
    const scheduledPlan = subscription.nextPlanId ? await this.getActivePlan(subscription.nextPlanId) : null;
    if (subscription.plan.code === 'TRIAL') {
      throw new ConflictException('The 14-day trial cannot be renewed');
    }
    const baseDate = subscription.expiresAt > new Date() ? subscription.expiresAt : new Date();
    if (subscription.pendingStartsAt) throw new ConflictException('Upcoming period has already been paid');
    const early = baseDate > new Date();
    const extraBranches = subscription.nextExtraBranches ?? (scheduledPlan && scheduledPlan.id !== subscription.planId ? 0 : subscription.activeExtraBranches);
    const accountPacks = subscription.nextAccountPacks ?? subscription.activeAccountPacks;
    const periodPlan = await this.prisma.servicePlan.findUniqueOrThrow({ where: { id: scheduledPlan?.id ?? subscription.planId } });
    await this.prisma.$transaction(async (transaction) => {
      await transaction.subscriptionInvoice.updateMany({ where: { chainId: businessId, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      await transaction.businessSubscription.update({
        where: { id: subscription.id },
        data: {
          expiresAt: this.addMonths(baseDate, dto.months),
          nextPlanId: null,
          nextExtraBranches: null,
          nextAccountPacks: null,
          ...(early ? {
            pendingPlanId: scheduledPlan?.id ?? subscription.planId,
            pendingMonthlyPrice: scheduledPlan?.monthlyPrice ?? subscription.monthlyPrice,
            pendingExtraBranches: extraBranches,
            pendingAccountPacks: accountPacks,
            pendingStartsAt: baseDate,
          } : {
            planId: scheduledPlan?.id ?? subscription.planId,
            monthlyPrice: scheduledPlan?.monthlyPrice ?? subscription.monthlyPrice,
            activeExtraBranches: extraBranches,
            activeAccountPacks: accountPacks,
            startsAt: baseDate,
          }),
        },
      });
      const period = await this.schedule.recordPeriod(transaction, {
        subscriptionId: subscription.id, chainId: businessId, plan: periodPlan, selection: { extraBranches, accountPacks },
        monthlyPrice: Math.round(Number(periodPlan.monthlyPrice)), extraBranchPrice: periodPlan.extraBranchPrice, accountPackPrice: periodPlan.extraAccountPackPrice,
        startsAt: baseDate, endsAt: this.addMonths(baseDate, dto.months), invoiceId: null, source: 'MANUAL_ADMIN',
        keepBranchIds: Array.isArray(subscription.nextKeepBranchIds) ? (subscription.nextKeepBranchIds as string[]) : null,
        keepAccountIds: Array.isArray(subscription.nextKeepAccountIds) ? (subscription.nextKeepAccountIds as string[]) : null,
      });
      await transaction.businessSubscription.update({ where: { id: subscription.id }, data: { nextKeepBranchIds: Prisma.DbNull, nextKeepAccountIds: Prisma.DbNull, nextRegisteredByRole: null, nextRegisteredAt: null } });
      if (!early) {
        await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'quota:' + businessId}))`;
        await this.schedule.applyPeriodStart(transaction, period);
      }
      await transaction.businessSubscriptionEvent.create({
        data: {
          subscriptionId: subscription.id,
          type: SubscriptionEventType.RENEWED,
          fromPlanId: subscription.planId,
          toPlanId: subscription.nextPlanId ?? subscription.planId,
          effectiveAt: baseDate,
          changedById: adminUserId,
          note: dto.note?.trim(),
        },
      });
    });
    return this.getBusiness(businessId);
  }

  async suspendBusiness(businessId: string, dto: SubscriptionStatusReasonDto, adminUserId: string) {
    const subscription = await this.getSubscription(businessId);
    if (subscription.status === BusinessSubscriptionStatus.SUSPENDED) {
      throw new ConflictException('Business is already suspended');
    }
    const userIds = await this.getBusinessUserIds(businessId);
    const now = new Date();
    await this.prisma.$transaction(async (transaction) => {
      await transaction.businessSubscription.update({
        where: { id: subscription.id },
        data: { status: BusinessSubscriptionStatus.SUSPENDED, suspendedAt: now },
      });
      await transaction.restaurantChain.update({
        where: { id: businessId },
        data: { status: RestaurantChainStatus.INACTIVE },
      });
      await transaction.authSession.updateMany({
        where: { userId: { in: userIds }, revokedAt: null },
        data: { revokedAt: now },
      });
      await transaction.businessSubscriptionEvent.create({
        data: {
          subscriptionId: subscription.id,
          type: SubscriptionEventType.SUSPENDED,
          fromPlanId: subscription.planId,
          toPlanId: subscription.planId,
          changedById: adminUserId,
          note: dto.reason?.trim(),
        },
      });
    });
    return this.getBusiness(businessId);
  }

  async reactivateBusiness(
    businessId: string,
    dto: SubscriptionStatusReasonDto,
    adminUserId: string,
  ) {
    const subscription = await this.getSubscription(businessId);
    if (subscription.expiresAt <= new Date()) {
      throw new ConflictException('Renew the expired subscription before reactivation');
    }
    await this.prisma.$transaction(async (transaction) => {
      await transaction.businessSubscription.update({
        where: { id: subscription.id },
        data: { status: BusinessSubscriptionStatus.ACTIVE, suspendedAt: null },
      });
      await transaction.restaurantChain.update({
        where: { id: businessId },
        data: { status: RestaurantChainStatus.ACTIVE },
      });
      await transaction.businessSubscriptionEvent.create({
        data: {
          subscriptionId: subscription.id,
          type: SubscriptionEventType.REACTIVATED,
          fromPlanId: subscription.planId,
          toPlanId: subscription.planId,
          changedById: adminUserId,
          note: dto.reason?.trim(),
        },
      });
    });
    return this.getBusiness(businessId);
  }

  private businessBaseSelect() {
    return {
      id: true,
      code: true,
      name: true,
      taxCode: true,
      status: true,
      createdAt: true,
      registrationApplication: {
        select: {
          representativeName: true,
          representativeEmail: true,
          representativePhone: true,
        },
      },
      subscription: {
        include: {
          plan: { select: servicePlanSelect },
          nextPlan: { select: servicePlanSelect },
          events: { orderBy: { effectiveAt: 'desc' as const }, take: 20 },
        },
      },
      ownerAssignments: {
        select: {
          owner: {
            select: {
              id: true,
              ownerCode: true,
              firstName: true,
              lastName: true,
              user: { select: { id: true, email: true, phone: true, status: true } },
            },
          },
        },
      },
      _count: { select: { branches: { where: { deletedAt: null } } } },
    } satisfies Prisma.RestaurantChainSelect;
  }

  private async addBusinessUsage<T extends { id: string; _count: { branches: number } }>(chain: T) {
    const usage = await this.getBusinessUsageCounts(chain.id);
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const monthlyOrderCount = await this.prisma.order.count({
      where: { branch: { chainId: chain.id }, placedAt: { gte: monthStart } },
    });
    return {
      ...chain,
      usage: { ...usage, monthlyOrderCount },
    };
  }

  /** Same counting and limits as the Brand Manager screen and every quota check (subscription-usage.ts). */
  private async getBusinessUsageCounts(chainId: string) {
    const [usage, limits] = await Promise.all([countUsage(this.prisma, chainId), effectiveLimits(this.prisma, chainId)]);
    return {
      branchCount: usage.branches,
      accountCount: usage.accounts,
      tableCount: usage.tables,
      ownerCount: usage.owners,
      pendingInvitationCount: usage.pendingInvitations,
      branchLimit: limits?.branchLimit ?? null,
      accountLimit: limits?.accountLimit ?? null,
      activeExtraBranches: limits?.extraBranches ?? 0,
      activeAccountPacks: limits?.accountPacks ?? 0,
      limitsPeriodEndsAt: limits?.periodEndsAt ?? null,
    };
  }

  private async getBusinessUserIds(chainId: string): Promise<string[]> {
    const [owners, employees] = await Promise.all([
      this.prisma.ownerChainAssignment.findMany({
        where: { chainId },
        select: { owner: { select: { userId: true } } },
      }),
      this.prisma.employee.findMany({
        where: { branch: { chainId }, deletedAt: null },
        select: { userId: true },
      }),
    ]);
    return [
      ...new Set([
        ...owners.map(({ owner }) => owner.userId),
        ...employees.map(({ userId }) => userId),
      ]),
    ];
  }

  private async getSubscription(chainId: string) {
    const subscription = await this.prisma.businessSubscription.findUnique({
      where: { chainId },
      include: { plan: true },
    });
    if (!subscription) {
      throw new NotFoundException('Business subscription not found');
    }
    return subscription;
  }

  private async getActivePlan(id: string) {
    const plan = await this.prisma.servicePlan.findFirst({ where: { id, isActive: true } });
    if (!plan) {
      throw new NotFoundException('Active service plan not found');
    }
    return plan;
  }

  private async isTrialPlanId(id: string) {
    return (await this.prisma.servicePlan.findUnique({ where: { id }, select: { code: true } }))?.code === 'TRIAL';
  }

  /** The free trial is a plan of its own: admins edit its limits and features, nothing is copied from another plan. */
  private async findTrialPlan() {
    const trial = await this.prisma.servicePlan.findUnique({ where: { code: 'TRIAL' } });
    return trial?.isActive ? trial : null;
  }

  private async getTrialPlan() {
    const trial = await this.findTrialPlan();
    if (!trial) throw new ConflictException(apiError('TRIAL_NOT_OFFERED', 'Nền tảng đang tạm ngừng dùng thử. Vui lòng chọn thanh toán tháng đầu.'));
    return trial;
  }

  private async ensurePlanExists(id: string): Promise<void> {
    if ((await this.prisma.servicePlan.count({ where: { id } })) === 0) {
      throw new NotFoundException('Service plan not found');
    }
  }

  private paginate<T>(items: T[], total: number, page: number, limit: number) {
    return { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  private generateCode(prefix: string): string {
    return `${prefix}-${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`;
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private addMonths(date: Date, months: number): Date {
    const result = new Date(date);
    const day = result.getUTCDate();
    result.setUTCDate(1);
    result.setUTCMonth(result.getUTCMonth() + months);
    const lastDay = new Date(
      Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
    ).getUTCDate();
    result.setUTCDate(Math.min(day, lastDay));
    return result;
  }

  private splitName(fullName: string): { firstName: string; lastName: string } {
    const parts = fullName.trim().split(/\s+/);
    if (parts.length === 1) {
      return { firstName: parts[0], lastName: parts[0] };
    }
    return { firstName: parts.slice(0, -1).join(' '), lastName: parts.at(-1) ?? parts[0] };
  }

  private rethrowUniqueConflict(error: unknown, message: string): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictException(message);
    }
    throw error;
  }
}
