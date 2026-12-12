import { HttpException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { HOUR_MS, apiError } from './registration-rules.js';

export type RegistrationIpKind = 'OTP_SEND' | 'OTP_VERIFY' | 'SUBMIT';

/** Per-IP hourly limits (BR-95). Same counting pattern as PasswordResetAttempt, kept in the database so it survives restarts and instances. */
export const REGISTRATION_IP_LIMITS: Record<RegistrationIpKind, number> = {
  OTP_SEND: 10,
  OTP_VERIFY: 30,
  SUBMIT: 5,
};

@Injectable()
export class RegistrationIpLimitService {
  constructor(private readonly prisma: PrismaService) {}

  /** Records one attempt and throws 429 once the IP has used its hourly allowance. */
  async hit(ipAddress: string | undefined, kind: RegistrationIpKind, limit = REGISTRATION_IP_LIMITS[kind]): Promise<void> {
    const ip = (ipAddress || 'unknown').slice(0, 64);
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
