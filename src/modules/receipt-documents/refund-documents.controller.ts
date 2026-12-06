import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiProduces, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Response } from 'express';
import { AppRole } from '../auth/app-role.enum.js';
import { SWAGGER_ACCESS_TOKEN } from '../auth/auth.constants.js';
import type { AuthenticatedUser } from '../auth/auth.interfaces.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { RefundDocumentsService } from './refund-documents.service.js';
import { parseReceiptLocale } from './receipt-labels.js';

/** `?locale=en` → phiếu hoàn tiếng Anh; thiếu / giá trị khác → tiếng Việt. */
const LocaleQuery = () =>
  ApiQuery({ name: 'locale', required: false, enum: ['vi', 'en'], description: 'Language of the printed labels (default vi)' });

export class RefundSlipPrintDto {
  /** Không bắt buộc: thu ngân in lại phiếu hoàn ngay từ modal xem PDF, không cần nhập lý do (giống in lại hoá đơn). */
  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional() @IsString() @MaxLength(500)
  reason?: string;

  @ApiPropertyOptional({ default: true, description: 'false only for the first print right after the refund' })
  @IsOptional() @IsBoolean()
  isReprint?: boolean;
}

export class RefundSlipPrintResultDto {
  @ApiProperty({ enum: ['PRINTED', 'FAILED'] }) @IsIn(['PRINTED', 'FAILED']) status!: 'PRINTED' | 'FAILED';
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @IsString() @MaxLength(500) errorMessage?: string;
}

@ApiTags('Cashier refund documents')
@ApiBearerAuth(SWAGGER_ACCESS_TOKEN)
@Roles(AppRole.OWNER, AppRole.MANAGER, AppRole.CASHIER)
@Controller('cashier/orders/:orderId/refunds/:refundId/document')
export class RefundDocumentsController {
  constructor(private readonly service: RefundDocumentsService) {}

  @Get()
  @ApiOperation({ summary: 'Refund slip PDF status and a download link (S3/R2: signed, 10 minutes). Never returns the storage key.' })
  @ApiOkResponse({ description: 'id, refundId, orderId, status (PENDING|READY|FAILED), locale, fileName, fileSize, checksum, generatedAt, attempts, errorMessage, downloadUrl, expiresAt, printImageUrl' })
  @LocaleQuery()
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Param('refundId', new ParseUUIDPipe()) refundId: string,
    @Query('locale') locale?: string,
  ) {
    return this.service.get(user, orderId, refundId, parseReceiptLocale(locale));
  }

  @Post('retry')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Generate the refund slip PDF again after a failure (never creates a second PDF or refund)' })
  @LocaleQuery()
  retry(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Param('refundId', new ParseUUIDPipe()) refundId: string,
    @Query('locale') locale?: string,
  ) {
    return this.service.retry(user, orderId, refundId, parseReceiptLocale(locale));
  }

  @Get('print-image')
  @ApiProduces('image/png')
  @ApiOperation({ summary: 'PNG (768 px wide, blank tail trimmed) rasterised from the stored refund PDF for 58 mm thermal printing' })
  @LocaleQuery()
  async printImage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Param('refundId', new ParseUUIDPipe()) refundId: string,
    @Res() response: Response,
    @Query('locale') locale?: string,
  ) {
    const { data } = await this.service.printImage(user, orderId, refundId, parseReceiptLocale(locale));
    response.setHeader('Content-Type', 'image/png');
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(data);
  }

  @Get('download')
  @ApiProduces('application/pdf')
  @ApiOperation({ summary: 'Download the stored refund slip PDF (used when storage is local)' })
  @LocaleQuery()
  async download(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Param('refundId', new ParseUUIDPipe()) refundId: string,
    @Res() response: Response,
    @Query('locale') locale?: string,
  ) {
    const file = await this.service.download(user, orderId, refundId, parseReceiptLocale(locale));
    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader('Content-Disposition', `inline; filename="${file.fileName.replace(/"/g, '')}"`);
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(file.data);
  }

  @Post('prints')
  @ApiOperation({ summary: 'Record a print / reprint of the refund slip (BR-53); the reason is optional' })
  recordPrint(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Param('refundId', new ParseUUIDPipe()) refundId: string,
    @Body() dto: RefundSlipPrintDto,
  ) {
    return this.service.recordPrint(user, orderId, refundId, dto);
  }

  @Get('prints')
  @ApiOperation({ summary: 'Print and reprint history of the refund slip' })
  listPrints(@CurrentUser() user: AuthenticatedUser, @Param('orderId', new ParseUUIDPipe()) orderId: string, @Param('refundId', new ParseUUIDPipe()) refundId: string) {
    return this.service.listPrints(user, orderId, refundId);
  }
}

@ApiTags('Cashier refund documents')
@ApiBearerAuth(SWAGGER_ACCESS_TOKEN)
@Roles(AppRole.OWNER, AppRole.MANAGER, AppRole.CASHIER)
@Controller('cashier/refund-print-logs')
export class RefundPrintLogsController {
  constructor(private readonly service: RefundDocumentsService) {}

  @Post(':printLogId/result')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Report the printer outcome of a refund slip print; never changes the refund' })
  result(@CurrentUser() user: AuthenticatedUser, @Param('printLogId', new ParseUUIDPipe()) id: string, @Body() dto: RefundSlipPrintResultDto) {
    return this.service.reportPrintResult(user, id, dto);
  }
}
