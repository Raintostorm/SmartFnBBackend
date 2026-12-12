import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PasswordResetService } from '../auth/password-reset.service.js';
import { AppRole } from '../auth/app-role.enum.js';
import { SWAGGER_ACCESS_TOKEN } from '../auth/auth.constants.js';
import type { AuthenticatedUser } from '../auth/auth.interfaces.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { RegistrationDocumentsService } from './registration/registration-documents.service.js';
import { RequestRegistrationInfoDto } from './registration/registration.dto.js';
import { ApproveRegistrationApplicationDto, ChangeApprovedPlanDto, ListRegistrationApplicationsQueryDto, NextPeriodDraftQueryDto, PaginationQueryDto, PlatformSupportNoteDto, RejectRegistrationApplicationDto, SupportNextPeriodDto } from './dto/platform-admin.dto.js';
import { PlatformAdminService } from './platform-admin.service.js';

@Roles(AppRole.PLATFORM_STAFF)
@ApiTags('Platform staff')
@ApiBearerAuth(SWAGGER_ACCESS_TOKEN)
@Controller('platform-staff')
export class PlatformStaffController {
  constructor(private readonly service: PlatformAdminService, private readonly resets: PasswordResetService, private readonly documents: RegistrationDocumentsService) {}

  @Get('registration-applications')
  listApplications(@Query() query: ListRegistrationApplicationsQueryDto) { return this.service.listRegistrationApplications(query); }

  /** PS-01 / 30.3 list: link sent/expiry/last opened and whether the first-period PayOS QR exists (not "paid"). */
  @Get('registration-applications/awaiting-activation')
  @ApiOperation({ summary: 'Approved applications awaiting activation, with activation-link and first-period QR tracking' })
  awaitingActivation(@Query() query: PaginationQueryDto) { return this.service.listAwaitingActivation(query); }

  @Get('registration-applications/:id')
  getApplication(@Param('id', new ParseUUIDPipe()) id: string) { return this.service.getRegistrationApplication(id); }

  @Post('registration-applications/:id/approve')
  approve(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: ApproveRegistrationApplicationDto, @CurrentUser() user: AuthenticatedUser) { return this.service.approveRegistrationApplication(id, dto, user.id); }

  @Post('registration-applications/:id/request-info')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Ask the applicant to re-submit specific evidence: PENDING → NEEDS_INFO (note ≥ 3 characters)' })
  requestInfo(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: RequestRegistrationInfoDto, @CurrentUser() user: AuthenticatedUser) { return this.service.requestRegistrationInfo(id, dto.documentTypes, dto.note, user.id); }

  /** Metadata only. Opening a file goes through view-link, which is audited. */
  @Get('registration-applications/:id/documents')
  listDocuments(@Param('id', new ParseUUIDPipe()) id: string) { return this.documents.listCurrent(id); }

  @Post('registration-applications/:id/documents/:documentId/view-link')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Short-lived (≤ 5 minutes) signed link to one evidence file; writes a DOCUMENT_VIEWED audit row' })
  viewDocument(@Param('id', new ParseUUIDPipe()) id: string, @Param('documentId', new ParseUUIDPipe()) documentId: string, @CurrentUser() user: AuthenticatedUser) { return this.documents.createViewLink(id, documentId, user.id); }

  @Post('registration-applications/:id/reject')
  reject(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: RejectRegistrationApplicationDto, @CurrentUser() user: AuthenticatedUser) { return this.service.rejectRegistrationApplication(id, dto.reason, user.id); }

  @Post('registration-applications/:id/change-approved-plan')
  changeApprovedPlan(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: ChangeApprovedPlanDto, @CurrentUser() user: AuthenticatedUser) { return this.service.changeApprovedPlan(id, dto.planId, dto.note, user.id); }

  @Post('registration-applications/:id/resend-activation')
  resendActivation(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: PlatformSupportNoteDto, @CurrentUser() user: AuthenticatedUser) { return this.service.resendActivation(id, dto.note, user.id); }

  /** PS-01 / BR-56: direct reset after out-of-band verification; same policy as approving a forgot-password request. */
  @Post('owners/:ownerId/reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset a Brand Manager password: revoke password and sessions, email a one-time 24-hour link (note required)' })
  resetOwnerPassword(@Param('ownerId', new ParseUUIDPipe()) ownerId: string, @Body() dto: PlatformSupportNoteDto, @CurrentUser() user: AuthenticatedUser, @Req() request: Request) {
    return this.resets.resetBrandManager(user, ownerId, dto.note, { ipAddress: request.ip });
  }

  @Get('service-plans')
  listPlans() { return this.service.listServicePlans(); }

  @Get('businesses')
  listBusinesses(@Query() query: PaginationQueryDto) { return this.service.listBusinesses(query); }

  @Get('businesses/:id')
  getBusiness(@Param('id', new ParseUUIDPipe()) id: string) { return this.service.getBusiness(id); }

  @Post('businesses/:id/next-plan')
  scheduleNextPlan(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: ChangeApprovedPlanDto, @CurrentUser() user: AuthenticatedUser) { return this.service.scheduleNextPlan(id, dto.planId, dto.note, user.id); }

  /** Preview, keep candidates and invoices of the next period for the support screen (PS-01). */
  @Get('businesses/:id/next-period')
  nextPeriod(@Param('id', new ParseUUIDPipe()) id: string, @Query() query: NextPeriodDraftQueryDto) {
    const draft = query.planId !== undefined || query.extraBranches !== undefined || query.accountPacks !== undefined ? query : undefined;
    return this.service.getNextPeriod(id, draft);
  }

  /** Register plan + add-ons (+ BR-11 keep lists) for the next period on the customer's request; note required. */
  @Put('businesses/:id/next-period')
  scheduleNextPeriod(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: SupportNextPeriodDto, @CurrentUser() user: AuthenticatedUser) {
    return this.service.scheduleNextPeriod(id, dto, user.id, 'PLATFORM_STAFF');
  }
}
