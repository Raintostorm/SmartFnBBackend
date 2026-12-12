import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../../../database/prisma.service.js';
import { EmailOutboxService } from '../../email/email-outbox.service.js';
import { RegistrationIpLimitService } from './registration-ip-limit.service.js';
import {
  HOUR_MS,
  DAY_MS,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_PER_HOUR,
  OTP_RESEND_COOLDOWN_MS,
  OTP_TTL_MS,
  TICKET_TTL_MS,
  apiError,
  hashToken,
  newToken,
  normalizeEmail,
} from './registration-rules.js';

/** Same body for every outcome of "send OTP", so the response never tells whether anything was sent (BR-95). */
export const OTP_SEND_RESPONSE = { sent: true, resendAfterSeconds: OTP_RESEND_COOLDOWN_MS / 1000, expiresInSeconds: OTP_TTL_MS / 1000 } as const;

/** Prisma transaction client as far as this file needs it. */
type Tx = Pick<PrismaService, 'registrationEmailTicket' | 'registrationEmailOtp' | '$executeRaw'>;

@Injectable()
export class RegistrationOtpService {
  private readonly logger = new Logger(RegistrationOtpService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emails: EmailOutboxService,
    private readonly config: ConfigService,
    private readonly ipLimit: RegistrationIpLimitService,
  ) {}

  /** OTP hashes are peppered and bound to the email, so a leaked table cannot be brute-forced offline without the server secret. */
  hashCode(email: string, code: string): string {
    const pepper = this.config.getOrThrow<string>('JWT_REFRESH_SECRET');
    return createHash('sha256').update(`otp:${email}:${code}:${pepper}`).digest('hex');
  }

  async sendOtp(emailInput: string, ipAddress?: string) {
    await this.ipLimit.hit(ipAddress, 'OTP_SEND');
    const email = normalizeEmail(emailInput);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const now = new Date();
    const emailId = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reg-otp:${email}`}))`;
      const last = await tx.registrationEmailOtp.findFirst({ where: { email }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
      if (last && now.getTime() - last.createdAt.getTime() < OTP_RESEND_COOLDOWN_MS) return null;
      const lastHour = await tx.registrationEmailOtp.count({ where: { email, createdAt: { gt: new Date(now.getTime() - HOUR_MS) } } });
      if (lastHour >= OTP_MAX_PER_HOUR) return null;
      await tx.registrationEmailOtp.create({ data: { email, codeHash: this.hashCode(email, code), expiresAt: new Date(now.getTime() + OTP_TTL_MS) } });
      const row = await tx.emailOutbox.create({
        data: {
          recipient: email,
          subject: 'Mã xác minh email Smart F&B',
          template: 'REGISTRATION_OTP',
          payload: { setupTokenEncrypted: this.emails.sealSetupToken(code), expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString() },
        },
        select: { id: true },
      });
      return row.id;
    });
    if (emailId) {
      // OTP mails are never retried by the worker: a failed send just means the applicant asks for a new code.
      await this.emails.deliver(emailId).catch((error: unknown) => this.logger.warn(`OTP email failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    return OTP_SEND_RESPONSE;
  }

  async verifyOtp(emailInput: string, code: string, ipAddress?: string) {
    await this.ipLimit.hit(ipAddress, 'OTP_VERIFY');
    const email = normalizeEmail(emailInput);
    const invalid = () => new BadRequestException(apiError('OTP_INVALID', 'Mã xác minh không đúng hoặc đã hết hạn.'));
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reg-otp:${email}`}))`;
      // Only the latest code counts, so asking for a new code retires the older ones.
      const otp = await tx.registrationEmailOtp.findFirst({ where: { email }, orderBy: { createdAt: 'desc' } });
      if (!otp || otp.consumedAt || otp.expiresAt <= now || otp.attempts >= OTP_MAX_ATTEMPTS) return null;
      const expected = Buffer.from(otp.codeHash, 'hex');
      const actual = Buffer.from(this.hashCode(email, code), 'hex');
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        await tx.registrationEmailOtp.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
        return null;
      }
      await tx.registrationEmailOtp.update({ where: { id: otp.id }, data: { consumedAt: now } });
      const ticket = newToken();
      const expiresAt = new Date(now.getTime() + TICKET_TTL_MS);
      await tx.registrationEmailTicket.create({ data: { email, tokenHash: hashToken(ticket), expiresAt } });
      return { ticket, expiresAt };
    });
    if (!result) throw invalid();
    return { ticket: result.ticket, expiresAt: result.expiresAt };
  }

  /** Burns the ticket for this email inside the caller's transaction; false when it is unknown, used, expired or for another email. */
  async consumeTicket(tx: Tx, emailInput: string, ticket: string): Promise<boolean> {
    const result = await tx.registrationEmailTicket.updateMany({
      where: { tokenHash: hashToken(ticket), email: normalizeEmail(emailInput), usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    return result.count === 1;
  }

  async purgeExpired(): Promise<void> {
    const cutoff = new Date(Date.now() - DAY_MS);
    await this.prisma.registrationEmailOtp.deleteMany({ where: { createdAt: { lt: cutoff } } });
    await this.prisma.registrationEmailTicket.deleteMany({ where: { createdAt: { lt: cutoff } } });
  }
}
