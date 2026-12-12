import { createHash } from 'node:crypto';
import { HttpException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { HOUR_MS, SUBMIT_PER_EMAIL_PER_HOUR, apiError } from './registration-rules.js';

export type RegistrationIpKind = 'SUBMIT' | 'SUBMIT_EMAIL';

/** Per-IP hourly limits (BR-95). Same counting pattern as PasswordResetAttempt, kept in the database so it survives restarts and instances. */
export const REGISTRATION_IP_LIMITS: Record<RegistrationIpKind, number> = {
  SUBMIT: 5,
  SUBMIT_EMAIL: SUBMIT_PER_EMAIL_PER_HOUR,
};

@Injectable()
export class RegistrationIpLimitService {
  constructor(private readonly prisma: PrismaService) {}

  /** Records one attempt and throws 429 once the IP has used its hourly allowance. */
  async hit(ipAddress: string | undefined, kind: RegistrationIpKind, limit = REGISTRATION_IP_LIMITS[kind]): Promise<void> {
    await this.count((ipAddress || 'unknown').slice(0, 64), kind, limit);
  }

  /**
   * BR-117: per-email allowance. Stored in the same table under the hash of the address (64 hex characters fit the key column),
   * so no address is kept in clear and no migration is needed. The answer is identical for every address.
   */
  async hitEmail(email: string): Promise<void> {
    await this.count(createHash('sha256').update(`registration-email:${email}`).digest('hex'), 'SUBMIT_EMAIL', REGISTRATION_IP_LIMITS.SUBMIT_EMAIL);
  }

  private async count(ip: string, kind: RegistrationIpKind, limit: number): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reg-ip:${kind}:${ip}`}))`;
      const used = await tx.registrationIpAttempt.count({
        where: { ipAddress: ip, kind, createdAt: { gt: new Date(now.getTime() - HOUR_MS) } },
      });
      if (used >= limit) {
        throw new HttpException(apiError('TOO_MANY_REQUESTS', 'Bạn thao tác quá nhanh. Vui lòng thử lại sau ít phút.'), 429);
      }
      await tx.registrationIpAttempt.create({ data: { ipAddress: ip, kind } });
    });
  }

  /** Housekeeping for the maintenance job. */
  async purgeOld(olderThanMs = 24 * HOUR_MS): Promise<number> {
    const result = await this.prisma.registrationIpAttempt.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - olderThanMs) } } });
    return result.count;
  }
}
