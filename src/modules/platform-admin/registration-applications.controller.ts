import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../auth/decorators/public.decorator.js';
import { ActivationTokenDto } from './dto/platform-admin.dto.js';
import { PlatformAdminService } from './platform-admin.service.js';

@ApiTags('Business registration')
@Controller('registration-applications')
export class RegistrationApplicationsController {
  constructor(private readonly platformAdminService: PlatformAdminService) {}

  @Public()
  @Get('activation')
  @ApiOperation({ summary: 'Activation page data. Errors carry a code: INVALID, EXPIRED (with maskedEmail and canResend), APPROVAL_EXPIRED, ALREADY_ACTIVATED, CANCELLED' })
  getActivation(@Query() query: ActivationTokenDto) {
    return this.platformAdminService.getActivation(query.token);
  }

  @Public()
  @Post('activation/resend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Applicant asks for a new activation link after the old one expired. Answers { maskedEmail, expiresAt }; 429 carries retryAfterSeconds' })
  resendActivation(@Body() dto: ActivationTokenDto, @Req() request: Request) {
    return this.platformAdminService.resendActivationToApplicant(dto.token, request.ip);
  }

  @Public()
  @Post('activation/trial')
  activateTrial(@Body() dto: ActivationTokenDto) {
    return this.platformAdminService.activateTrial(dto.token);
  }

  @Public()
  @Post('activation/checkout')
  createActivationCheckout(@Body() dto: ActivationTokenDto) {
    return this.platformAdminService.createActivationCheckout(dto.token);
  }

  @Public()
  @Get('activation/checkouts/:id')
  getActivationCheckout(@Param('id') id: string, @Query() query: ActivationTokenDto) {
    return this.platformAdminService.getActivationCheckout(query.token, id);
  }
}
