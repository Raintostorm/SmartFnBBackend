import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { apiError } from './registration-rules.js';

/** Cloudflare Turnstile verification, always done on the server. */
@Injectable()
export class TurnstileService {
  private readonly logger = new Logger(TurnstileService.name);
  private warned = false;

  constructor(private readonly config: ConfigService) {}

  async verify(token: string | undefined, remoteIp?: string): Promise<void> {
    const secret = this.config.get<string>('TURNSTILE_SECRET_KEY')?.trim();
    if (!secret) {
      // Outside production a missing key skips the check (local development); production fails closed.
      if (this.config.get<string>('NODE_ENV') === 'production') {
        throw new ServiceUnavailableException(apiError('CAPTCHA_UNAVAILABLE', 'Chưa thể xác minh captcha. Vui lòng thử lại sau.'));
      }
      if (!this.warned) {
        this.warned = true;
        this.logger.warn('TURNSTILE_SECRET_KEY is not set: captcha verification is skipped (non-production only).');
      }
      return;
    }
    if (!token) throw new BadRequestException(apiError('CAPTCHA_FAILED', 'Vui lòng hoàn thành captcha.'));
    let success = false;
    try {
      const body = new URLSearchParams({ secret, response: token });
      if (remoteIp) body.set('remoteip', remoteIp);
      const response = await fetch(this.config.get<string>('TURNSTILE_VERIFY_URL') || 'https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(5_000),
      });
      success = response.ok && ((await response.json()) as { success?: boolean }).success === true;
    } catch {
      throw new ServiceUnavailableException(apiError('CAPTCHA_UNAVAILABLE', 'Chưa thể xác minh captcha. Vui lòng thử lại sau.'));
    }
    if (!success) throw new BadRequestException(apiError('CAPTCHA_FAILED', 'Captcha không hợp lệ hoặc đã hết hạn.'));
  }
}
