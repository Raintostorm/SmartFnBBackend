import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../database/prisma.service.js';
import { EmailOutboxService } from '../../email/email-outbox.service.js';
import { RegistrationDocumentsService } from './registration-documents.service.js';
import { RegistrationIpLimitService } from './registration-ip-limit.service.js';

/** Registration emails that the worker re-sends. OTP codes are deliberately absent: a lost code is requested again. */
export const RETRYABLE_REGISTRATION_TEMPLATES = [
  'REGISTRATION_ACTIVATION',
  'OWNER_ACCOUNT_CREATED',
  'REGISTRATION_SUBMITTED',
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

/** Periodic registration upkeep: NEEDS_INFO expiry, evidence-file deletion, email retries and housekeeping (same setInterval pattern as the other workers). */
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
      const result = { expired: 0, filesDeleted: 0, emailsRetried: 0 };
      result.expired = await this.expireNeedsInfo().catch((error: unknown) => this.fail('expire NEEDS_INFO', error));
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
          data: { status: 'EXPIRED', closedAt: now },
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
