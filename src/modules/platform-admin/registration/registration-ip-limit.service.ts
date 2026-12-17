import { createHash } from 'node:crypto';
import { HttpException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  DAY_MS,
  HOUR_MS,
  RESEND_MIN_INTERVAL_MS,
  RESEND_PER_APPLICATION_PER_DAY,
  RESEND_PER_IP_PER_HOUR,
  SUBMIT_PER_EMAIL_PER_HOUR,
  apiError,
} from './registration-rules.js';

/** `kind` is a varchar(20) column: SUBMIT*, and RESEND_* for the applicant asking for a new activation link. */
export type RegistrationIpKind = 'SUBMIT' | 'SUBMIT_EMAIL' | 'RESEND_IP' | 'RESEND_APP';

/** Per-IP hourly limits (BR-100). Same counting pattern as PasswordResetAttempt, kept in the database so it survives restarts and instances. */
export const REGISTRATION_IP_LIMITS: Record<RegistrationIpKind, number> = {
  SUBMIT: 5,
  SUBMIT_EMAIL: SUBMIT_PER_EMAIL_PER_HOUR,
  RESEND_IP: RESEND_PER_IP_PER_HOUR,
  RESEND_APP: RESEND_PER_APPLICATION_PER_DAY,
};

@Injectable()
export class RegistrationIpLimitService {
  constructor(private readonly prisma: PrismaService) {}

  /** Records one attempt and throws 429 once the IP has used its hourly allowance. */
  async hit(ipAddress: string | undefined, kind: RegistrationIpKind, limit = REGISTRATION_IP_LIMITS[kind]): Promise<void> {
    await this.count((ipAddress || 'unknown').slice(0, 64), kind, limit);
  }

  /**
   * BR-100: per-email allowance. Stored in the same table under the hash of the address (64 hex characters fit the key column),
   * so no address is kept in clear and no migration is needed. The answer is identical for every address.
   */
  async hitEmail(email: string): Promise<void> {
    await this.count(createHash('sha256').update(`registration-email:${email}`).digest('hex'), 'SUBMIT_EMAIL', REGISTRATION_IP_LIMITS.SUBMIT_EMAIL);
  }

  /** Applicant asks for a new activation link: 10 per hour per IP. Counted for every call, so guessing tokens uses it up too. */
  async hitResendIp(ipAddress: string | undefined): Promise<void> {
    await this.count((ipAddress || 'unknown').slice(0, 64), 'RESEND_IP', REGISTRATION_IP_LIMITS.RESEND_IP);
  }

  /**
   * Applicant asks for a new activation link for one application: at most one per 10 minutes and three per day.
   * The 429 carries `retryAfterSeconds` so the page can count down.
   */
  async hitResendApplication(applicationId: string): Promise<void> {
    await this.count(applicationId, 'RESEND_APP', REGISTRATION_IP_LIMITS.RESEND_APP, DAY_MS, RESEND_MIN_INTERVAL_MS);
  }

  private async count(key: string, kind: RegistrationIpKind, limit: number, windowMs = HOUR_MS, minGapMs = 0): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reg-ip:${kind}:${key}`}))`;
      const recent = await tx.registrationIpAttempt.findMany({
        where: { ipAddress: key, kind, createdAt: { gt: new Date(now.getTime() - windowMs) } },
        select: { createdAt: true },
      });
      const times = recent.map((row) => row.createdAt.getTime()).sort((a, b) => b - a);
      let retryAt = 0;
      if (minGapMs && times.length) retryAt = Math.max(retryAt, times[0]! + minGapMs);
      if (times.length >= limit) retryAt = Math.max(retryAt, times[limit - 1]! + windowMs);
      if (retryAt > now.getTime()) {
        const retryAfterSeconds = Math.max(1, Math.ceil((retryAt - now.getTime()) / 1000));
        throw new HttpException(apiError('TOO_MANY_REQUESTS', 'Bạn thao tác quá nhanh. Vui lòng thử lại sau ít phút.', { retryAfterSeconds }), 429);
      }
      await tx.registrationIpAttempt.create({ data: { ipAddress: key, kind } });
    });
  }

  /** Housekeeping for the maintenance job. */
  async purgeOld(olderThanMs = 24 * HOUR_MS): Promise<number> {
    const result = await this.prisma.registrationIpAttempt.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - olderThanMs) } } });
    return result.count;
  }
}
