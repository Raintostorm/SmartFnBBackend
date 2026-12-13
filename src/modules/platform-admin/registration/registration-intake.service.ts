import { BadRequestException, ConflictException, GoneException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { EmailOutboxService } from '../../email/email-outbox.service.js';
import { PlatformAdminService } from '../platform-admin.service.js';
import { RegistrationDocumentsService, type PreparedDocument, type StoredDocument, type UploadedFileLike } from './registration-documents.service.js';
import { RegistrationIpLimitService } from './registration-ip-limit.service.js';
import type { SubmitRegistrationDto } from './registration.dto.js';
import {
  CONSENT_VERSION,
  DOCUMENT_TYPES,
  MAX_DOCUMENT_BYTES,
  OPEN_STATUSES,
  TRACKING_PATH,
  apiError,
  generateApplicationCode,
  hashToken,
  maskEmail,
  newToken,
  normalizeEmail,
  normalizeTaxCode,
  type RegistrationDocumentTypeName,
} from './registration-rules.js';

type FileMap = Record<string, UploadedFileLike[] | undefined> | undefined;

/** Same answer for a new application and for a repeat one, so the response never reveals that an email already has one (BR-95). */
export const SUBMIT_RESPONSE = { received: true, message: 'Chúng tôi đã gửi email xác nhận kèm liên kết theo dõi hồ sơ.' } as const;

@Injectable()
export class RegistrationIntakeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emails: EmailOutboxService,
    private readonly config: ConfigService,
    private readonly documents: RegistrationDocumentsService,
    private readonly ipLimit: RegistrationIpLimitService,
    private readonly platform: PlatformAdminService,
  ) {}

  /** What the web needs to build the form; nothing here is secret. */
  requirements() {
    return {
      consentVersion: CONSENT_VERSION,
      businessTypes: ['ENTERPRISE', 'HOUSEHOLD'],
      taxCode: { ENTERPRISE: [10, 13], HOUSEHOLD: [10, 12, 13], note: 'Dấu cách và dấu gạch được bỏ qua' },
      expectedBranchCount: { min: 1, max: 100 },
      documents: {
        required: DOCUMENT_TYPES,
        formats: ['image/jpeg', 'image/png', 'application/pdf'],
        maxBytes: MAX_DOCUMENT_BYTES,
      },
    };
  }

  async submit(dto: SubmitRegistrationDto, files: FileMap, ipAddress?: string) {
    await this.ipLimit.hit(ipAddress, 'SUBMIT');
    if (dto.consentVersion !== CONSENT_VERSION) {
      throw new BadRequestException(apiError('CONSENT_VERSION_MISMATCH', 'Nội dung đồng ý đã thay đổi. Vui lòng tải lại trang và xác nhận lại.', { consentVersion: CONSENT_VERSION }));
    }
    const tax = normalizeTaxCode(dto.taxCode, dto.businessType);
    if (!tax) {
      throw new BadRequestException(apiError('TAX_CODE_INVALID', dto.businessType === 'HOUSEHOLD' ? 'Mã số thuế gồm 10, 12 hoặc 13 chữ số.' : 'Mã số thuế gồm 10 hoặc 13 chữ số.'));
    }
    const plan = await this.prisma.servicePlan.findFirst({ where: { id: dto.requestedPlanId, isActive: true } });
    if (!plan || plan.code === 'TRIAL' || plan.monthlyPrice.lte(0)) {
      throw new BadRequestException(apiError('PLAN_INVALID', 'Vui lòng chọn một gói trả phí đang mở bán.'));
    }
    const email = normalizeEmail(dto.representativeEmail);
    // Files are checked before anything is stored, whether or not this email already has an application (same behaviour either way).
    const prepared = await this.documents.prepareAll(this.documents.pickFiles(files, DOCUMENT_TYPES));
    // BR-100: counted only once the submission is otherwise acceptable, so fixing a typo does not use up the allowance.
    await this.ipLimit.hitEmail(email);

    const openBefore = await this.prisma.registrationApplication.findFirst({ where: { representativeEmail: email, status: { in: [...OPEN_STATUSES] } }, select: { id: true } });
    // BR-139: an address that already has an account gets no application; only its mailbox is told.
    if (!openBefore && (await this.prisma.user.count({ where: { email } })) > 0) return this.answerAccountHolder(email, prepared);
    const stored = openBefore ? [] : await this.documents.store(prepared);
    const trackingToken = newToken();
    const now = new Date();
    let emailId: string | null = null;
    let filesUsed = false;
    try {
      emailId = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reg-email:${email}`}))`;
        const open = await tx.registrationApplication.findFirst({ where: { representativeEmail: email, status: { in: [...OPEN_STATUSES] } }, select: { id: true } });
        if (open) {
          // A repeat submission only re-sends the tracking link to that mailbox (the old link stops working).
          await tx.registrationApplication.update({ where: { id: open.id }, data: { trackingTokenHash: hashToken(trackingToken) } });
          return this.queueSubmittedEmail(tx, open.id, trackingToken);
        }
        // The earlier application closed between the pre-check and now: nothing was stored. 
        if (!stored.length) throw new ConflictException(apiError('SUBMIT_CONFLICT', 'Không thể gửi hồ sơ lúc này. Vui lòng thử lại.'));
        filesUsed = true;
        const application = await tx.registrationApplication.create({
          data: {
            applicationCode: generateApplicationCode(),
            businessName: dto.businessName.trim(),
            businessType: dto.businessType,
            taxCode: tax.digits,
            taxCodeKey: tax.key,
            representativeName: dto.representativeName.trim(),
            representativeEmail: email,
            representativePhone: dto.representativePhone.trim(),
            headquartersAddress: dto.headquartersAddress?.trim() || null,
            requestedPlanId: plan.id,
            expectedBranchCount: dto.expectedBranchCount,
            consentVersion: CONSENT_VERSION,
            consentAt: now,
            consentIp: (ipAddress || 'unknown').slice(0, 64),
            trackingTokenHash: hashToken(trackingToken),
            documents: { create: stored.map((file) => this.documentRow(file)) },
          },
          select: { id: true },
        });
        await tx.platformSupportAction.create({
          data: { actorType: 'APPLICANT', applicationId: application.id, action: 'SUBMIT_APPLICATION', note: 'Nộp hồ sơ đăng ký', details: { documents: stored.map((file) => file.type), consentVersion: CONSENT_VERSION } },
        });
        return this.queueSubmittedEmail(tx, application.id, trackingToken);
      });
    } catch (error) {
      await this.documents.discard(stored);
      throw error;
    }
    // A repeat submission (or a lost race) leaves the new files unreferenced: remove them.
    if (!filesUsed) await this.documents.discard(stored);
    if (emailId) await this.emails.deliver(emailId).catch(() => undefined);
    return SUBMIT_RESPONSE;
  }

  /**
   * BR-139. Same answer and about the same work as a new application (writes to storage, one locked transaction,
   * one email), so neither the response nor its timing says that the account exists. What goes to storage is random
   * filler of the same sizes, deleted right away: nothing the applicant sent is kept.
   */
  private async answerAccountHolder(email: string, prepared: PreparedDocument[]) {
    const filler = await this.documents.store(prepared.map((document) => ({ ...document, data: randomBytes(document.data.length) })));
    let emailId: string;
    try {
      emailId = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reg-email:${email}`}))`;
        // Nothing the sender typed goes into this mail: it may be read by someone who never filled in the form.
        const queued = await tx.emailOutbox.create({
          data: { recipient: email, subject: 'Email này đã được dùng cho một tài khoản Smart F&B', template: 'REGISTRATION_EMAIL_IN_USE', payload: {} },
          select: { id: true },
        });
        return queued.id;
      });
    } finally {
      // Not awaited: a new application deletes nothing, so waiting here would make this answer slower.
      void this.documents.discard(filler);
    }
    await this.emails.deliver(emailId).catch(() => undefined);
    return SUBMIT_RESPONSE;
  }

  private documentRow(file: StoredDocument) {
    return { type: file.type, version: 1, storageKey: file.storageKey, mimeType: file.mimeType, sizeBytes: file.data.length, checksum: file.checksum };
  }

  private async queueSubmittedEmail(tx: Prisma.TransactionClient, applicationId: string, trackingToken: string): Promise<string> {
    const application = await tx.registrationApplication.findUniqueOrThrow({
      where: { id: applicationId },
      select: { applicationCode: true, businessName: true, representativeName: true, representativeEmail: true },
    });
    const email = await tx.emailOutbox.create({
      data: {
        recipient: application.representativeEmail,
        subject: 'Smart F&B đã nhận hồ sơ đăng ký của bạn',
        template: 'REGISTRATION_SUBMITTED',
        payload: {
          applicationCode: application.applicationCode,
          businessName: application.businessName,
          representativeName: application.representativeName,
          setupTokenEncrypted: this.emails.sealSetupToken(trackingToken),
          setupPath: TRACKING_PATH,
        },
      },
      select: { id: true },
    });
    return email.id;
  }

  // ---------------------------------------------------------------- tracking link (applicant)

  /** Tracking links only work while the application is open; every final state makes the link invalid (BR-95). */
  private async findTracked(token: string) {
    const application = await this.prisma.registrationApplication.findUnique({
      where: { trackingTokenHash: hashToken(token) },
      include: { requestedPlan: { select: { id: true, code: true, name: true, monthlyPrice: true } } },
    });
    if (!application) throw new NotFoundException(apiError('INVALID', 'Liên kết theo dõi không hợp lệ hoặc đã hết hiệu lực.'));
    if (!(OPEN_STATUSES as readonly string[]).includes(application.status)) {
      // The link still identifies the application but serves nothing; the holder only learns that it is closed and how.
      throw new GoneException(apiError('TRACKING_CLOSED', 'Hồ sơ đã kết thúc nên liên kết theo dõi không còn dùng được.', { status: application.status, expiredReason: application.expiredReason ?? null }));
    }
    return application;
  }

  /** Basic data and which evidence types were submitted. Never a file, a file URL or the checklist. */
  async getTracking(token: string) {
    const application = await this.findTracked(token);
    const documents = await this.documents.listCurrent(application.id);
    const needsInfo = application.status === 'NEEDS_INFO' && application.needsInfoExpiresAt && application.needsInfoExpiresAt > new Date();
    return {
      applicationCode: application.applicationCode,
      status: application.status,
      businessName: application.businessName,
      businessType: application.businessType,
      taxCode: application.taxCode,
      representativeName: application.representativeName,
      representativeEmail: maskEmail(application.representativeEmail),
      expectedBranchCount: application.expectedBranchCount,
      requestedPlan: application.requestedPlan,
      submittedAt: application.createdAt,
      // Only while waiting for activation: the date by which the application must be activated (30 days after approval).
      approvalExpiresAt: application.status === 'APPROVED' ? application.approvalExpiresAt : null,
      documents: documents.map((document) => ({ type: document.type, version: document.version, uploadedAt: document.uploadedAt })),
      needsInfo: needsInfo ? { documentTypes: application.needsInfoTypes, note: application.needsInfoNote, expiresAt: application.needsInfoExpiresAt } : null,
      canSupplement: Boolean(needsInfo),
      canCancel: true,
    };
  }

  /** Replaces exactly the evidence types that were requested, then returns the application to PENDING. */
  async supplement(token: string, files: FileMap, ipAddress?: string) {
    await this.ipLimit.hit(ipAddress, 'SUBMIT');
    const application = await this.findTracked(token);
    const requested = (Array.isArray(application.needsInfoTypes) ? application.needsInfoTypes : []) as RegistrationDocumentTypeName[];
    if (application.status !== 'NEEDS_INFO' || !application.needsInfoExpiresAt || application.needsInfoExpiresAt <= new Date() || requested.length === 0) {
      throw new ConflictException(apiError('NOT_NEEDS_INFO', 'Hồ sơ hiện không yêu cầu bổ sung minh chứng.'));
    }
    const prepared = await this.documents.prepareAll(this.documents.pickFiles(files, requested));
    const stored = await this.documents.store(prepared);
    try {
      const now = new Date();
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${application.id}))`;
        const moved = await tx.registrationApplication.updateMany({
          where: { id: application.id, status: 'NEEDS_INFO', needsInfoExpiresAt: { gt: now } },
          data: { status: 'PENDING', needsInfoTypes: Prisma.DbNull, needsInfoNote: null, needsInfoExpiresAt: null },
        });
        if (moved.count !== 1) throw new ConflictException(apiError('NOT_NEEDS_INFO', 'Hồ sơ hiện không yêu cầu bổ sung minh chứng.'));
        for (const file of stored) {
          const latest = await tx.registrationDocument.findFirst({ where: { applicationId: application.id, type: file.type }, orderBy: { version: 'desc' }, select: { version: true } });
          await tx.registrationDocument.updateMany({ where: { applicationId: application.id, type: file.type, supersededAt: null }, data: { supersededAt: now } });
          await tx.registrationDocument.create({ data: { applicationId: application.id, ...this.documentRow(file), version: (latest?.version ?? 0) + 1 } });
        }
        await tx.platformSupportAction.create({
          data: { actorType: 'APPLICANT', applicationId: application.id, action: 'SUPPLEMENT_SUBMITTED', note: 'Người nộp bổ sung minh chứng', details: { documentTypes: stored.map((file) => file.type) } },
        });
      });
    } catch (error) {
      await this.documents.discard(stored);
      throw error;
    }
    return { submitted: true, status: 'PENDING' };
  }

  async cancel(token: string) {
    const application = await this.findTracked(token);
    return this.platform.cancelRegistration(application.id, { type: 'APPLICANT' });
  }
}
