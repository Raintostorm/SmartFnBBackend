import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../database/prisma.service.js';
import { EmailOutboxService } from '../../email/email-outbox.service.js';
import { PlatformAdminService } from '../platform-admin.service.js';
import { RegistrationDocumentsService } from './registration-documents.service.js';
import { RegistrationIpLimitService } from './registration-ip-limit.service.js';
import { ACTIVATION_REMINDER_BEFORE_MS, approvalIsOver, hashToken, newToken } from './registration-rules.js';

/** Registration emails that the worker re-sends. OTP codes are deliberately absent: a lost code is requested again. */
export const RETRYABLE_REGISTRATION_TEMPLATES = [
  'REGISTRATION_ACTIVATION',
  'REGISTRATION_ACTIVATION_REMINDER',
  'REGISTRATION_APPROVAL_EXPIRED',
  'OWNER_ACCOUNT_CREATED',
  'REGISTRATION_SUBMITTED',
  'REGISTRATION_EMAIL_IN_USE',
  'REGISTRATION_NEEDS_INFO',
  'REGISTRATION_CANCELLED',
  'REGISTRATION_EXPIRED',
  'REGISTRATION_APPLICATION_REJECTED',
] as const;

export const EMAIL_MAX_ATTEMPTS = 5;
/** Minutes to wait after the last try before the next one, indexed by attempts already made (grows with each failure). */
export const EMAIL_BACKOFF_MINUTES = [2, 5, 15, 60, 240];

export function emailRetryDue(attempts: number, updatedAt: Date, now = Date.now()): boolean {
  if (attempts >= EMAIL_MAX_ATTEMPTS) return false;
  return now - updatedAt.getTime() >= (EMAIL_BACKOFF_MINUTES[attempts] ?? 240) * 60_000;
}

/** Periodic registration upkeep: NEEDS_INFO and approval expiry, activation reminders, evidence-file deletion, email retries and housekeeping (same setInterval pattern as the other workers). */
@Injectable()
export class RegistrationMaintenanceWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RegistrationMaintenanceWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly emails: EmailOutboxService,
    private readonly documents: RegistrationDocumentsService,
    private readonly ipLimit: RegistrationIpLimitService,
    private readonly registrations: PlatformAdminService,
  ) {}

  /** The email OTP step was removed; its tables stay (no destructive migration) and any old rows are cleared after a day. */
  private async purgeLegacyOtp(): Promise<void> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60_000);
    await this.prisma.registrationEmailOtp.deleteMany({ where: { createdAt: { lt: cutoff } } });
    await this.prisma.registrationEmailTicket.deleteMany({ where: { createdAt: { lt: cutoff } } });
  }

  onModuleInit() {
    if (!this.config.get<boolean>('REGISTRATION_JOBS_ENABLED', true)) return;
    const interval = this.config.get<number>('REGISTRATION_JOBS_INTERVAL_MS', 5 * 60_000);
    this.timer = setInterval(() => void this.runOnce(), interval);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce() {
    if (this.running) return null;
    this.running = true;
    try {
      const result = { expired: 0, approvalsExpired: 0, remindersSent: 0, filesDeleted: 0, emailsRetried: 0 };
      result.expired = await this.expireNeedsInfo().catch((error: unknown) => this.fail('expire NEEDS_INFO', error));
      result.approvalsExpired = await this.expireApprovals().catch((error: unknown) => this.fail('expire approvals', error));
      result.remindersSent = await this.sendActivationReminders().catch((error: unknown) => this.fail('activation reminders', error));
      result.filesDeleted = await this.documents.deleteExpiredFiles().catch((error: unknown) => this.fail('delete evidence files', error));
      result.emailsRetried = await this.retryEmails().catch((error: unknown) => this.fail('retry emails', error));
      await this.purgeLegacyOtp().catch((error: unknown) => this.fail('purge legacy OTP rows', error));
      await this.ipLimit.purgeOld().catch((error: unknown) => this.fail('purge IP attempts', error));
      return result;
    } finally {
      this.running = false;
    }
  }

  private fail(task: string, error: unknown): number {
    this.logger.error(`Registration job failed (${task})`, error instanceof Error ? error.stack : String(error));
    return 0;
  }

  /** NEEDS_INFO untouched for 7 days becomes EXPIRED; the conditional update keeps a late supplement from losing a race silently. */
  async expireNeedsInfo(batchSize = 100): Promise<number> {
    const now = new Date();
    const due = await this.prisma.registrationApplication.findMany({
      where: { status: 'NEEDS_INFO', needsInfoExpiresAt: { lte: now } },
      select: { id: true, applicationCode: true, businessName: true, representativeName: true, representativeEmail: true },
      orderBy: { needsInfoExpiresAt: 'asc' },
      take: batchSize,
    });
    let expired = 0;
    for (const application of due) {
      const emailId = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${application.id}))`;
        const result = await tx.registrationApplication.updateMany({
          where: { id: application.id, status: 'NEEDS_INFO', needsInfoExpiresAt: { lte: now } },
          data: { status: 'EXPIRED', expiredReason: 'NEEDS_INFO_TIMEOUT', closedAt: now },
        });
        if (result.count !== 1) return null;
        await tx.platformSupportAction.create({
          data: { actorType: 'SYSTEM', applicationId: application.id, action: 'EXPIRE_APPLICATION', note: 'Quá 7 ngày không bổ sung minh chứng', details: { fromStatus: 'NEEDS_INFO', toStatus: 'EXPIRED' } },
        });
        const email = await tx.emailOutbox.create({
          data: {
            recipient: application.representativeEmail,
            subject: 'Hồ sơ đăng ký Smart F&B đã hết hạn bổ sung',
            template: 'REGISTRATION_EXPIRED',
            payload: { applicationCode: application.applicationCode, businessName: application.businessName, representativeName: application.representativeName },
          },
          select: { id: true },
        });
        return email.id;
      });
      if (emailId) {
        expired += 1;
        await this.emails.deliver(emailId).catch(() => undefined);
      }
    }
    return expired;
  }

  /**
   * APPROVED for 30 days and still not activated (`approvalExpiresAt` passed): the service checks the first-period QR with PayOS
   * (paid → activates instead), cancels a waiting QR and moves the application to EXPIRED (APPROVAL_TIMEOUT). One bad application
   * (PayOS unreachable, say) is skipped and tried again on the next run.
   */
  async expireApprovals(batchSize = 50): Promise<number> {
    const due = await this.prisma.registrationApplication.findMany({
      where: { status: 'APPROVED', approvalExpiresAt: { lte: new Date() } },
      select: { id: true },
      orderBy: { approvalExpiresAt: 'asc' },
      take: batchSize,
    });
    let expired = 0;
    for (const application of due) {
      try {
        if ((await this.registrations.expireApproval(application.id)) === 'EXPIRED') expired += 1;
      } catch (error) {
        this.fail(`expire approval ${application.id}`, error);
      }
    }
    return expired;
  }

  /**
   * Reminder when the current activation link has at most 2 days left: a new token replaces the one in the earlier email,
   * the expiry stays as it was (so the reminder cannot extend anything) and `dedupeKey` allows one reminder per link.
   * Skipped while the first email is still undelivered, while a first-period QR is waiting or under review, and for links
   * that were issued with less than the reminder window to start with.
   */
  async sendActivationReminders(batchSize = 100): Promise<number> {
    const now = new Date();
    const due = await this.prisma.registrationApplication.findMany({
      where: { status: 'APPROVED', activationSentAt: { not: null }, activationExpiresAt: { gt: now, lte: new Date(now.getTime() + ACTIVATION_REMINDER_BEFORE_MS) } },
      select: { id: true },
      orderBy: { activationExpiresAt: 'asc' },
      take: batchSize,
    });
    let sent = 0;
    for (const { id } of due) {
      try {
        const emailId = await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
          const application = await tx.registrationApplication.findUnique({ where: { id }, include: { approvedPlan: { select: { name: true, monthlyPrice: true, trialEnabled: true } } } });
          const expiresAt = application?.activationExpiresAt;
          if (!application || application.status !== 'APPROVED' || !expiresAt || !application.activationSentAt) return null;
          if (expiresAt <= now || expiresAt.getTime() - now.getTime() > ACTIVATION_REMINDER_BEFORE_MS) return null;
          if (approvalIsOver(application.approvalExpiresAt, now)) return null;
          if (expiresAt.getTime() - application.activationSentAt.getTime() <= ACTIVATION_REMINDER_BEFORE_MS) return null;
          if (await tx.registrationCheckout.findFirst({ where: { applicationId: id, status: { in: ['PENDING', 'NEEDS_REVIEW'] } }, select: { id: true } })) return null;
          const token = newToken();
          // The unique dedupeKey is the guard against a second reminder for the same link; a clash rolls the whole transaction back.
          const email = await tx.emailOutbox.create({
            data: {
              dedupeKey: `activation-reminder:${id}:${expiresAt.toISOString()}`,
              recipient: application.representativeEmail,
              subject: 'Nhắc: liên kết kích hoạt Smart F&B sắp hết hạn',
              template: 'REGISTRATION_ACTIVATION_REMINDER',
              payload: {
                businessName: application.businessName,
                employeeName: application.representativeName,
                setupTokenEncrypted: this.emails.sealSetupToken(token),
                setupPath: '/activate',
                expiresAt: expiresAt.toISOString(),
                planName: application.approvedPlan?.name,
                monthlyPrice: application.approvedPlan ? Number(application.approvedPlan.monthlyPrice) : undefined,
                trialOffered: application.approvedPlan?.trialEnabled,
              },
            },
            select: { id: true },
          });
          await tx.registrationApplication.update({ where: { id }, data: { activationTokenHash: hashToken(token), activationIssuedAt: now, activationLastOpenedAt: null } });
          return email.id;
        });
        if (emailId) {
          sent += 1;
          await this.emails.deliver(emailId).catch(() => undefined);
        }
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'P2002') continue;
        this.fail(`activation reminder ${id}`, error);
      }
    }
    return sent;
  }

  /** Re-sends registration emails that are still PENDING or FAILED, at most 5 tries with growing gaps. Skipped when no mail provider is configured. */
  async retryEmails(batchSize = 50): Promise<number> {
    if (!this.config.get<string>('EMAIL_API_KEY')?.trim()) return 0;
    const candidates = await this.prisma.emailOutbox.findMany({
      where: { template: { in: [...RETRYABLE_REGISTRATION_TEMPLATES] }, status: { in: ['PENDING', 'FAILED'] }, attempts: { lt: EMAIL_MAX_ATTEMPTS } },
      select: { id: true, attempts: true, updatedAt: true },
      orderBy: { createdAt: 'asc' },
      take: batchSize,
    });
    let retried = 0;
    for (const candidate of candidates) {
      if (!emailRetryDue(candidate.attempts, candidate.updatedAt)) continue;
      await this.emails.deliver(candidate.id).catch(() => undefined);
      retried += 1;
    }
    return retried;
  }
}
