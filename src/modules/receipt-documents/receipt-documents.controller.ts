import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { AppRole } from '../auth/app-role.enum.js';
import { SWAGGER_ACCESS_TOKEN } from '../auth/auth.constants.js';
import type { AuthenticatedUser } from '../auth/auth.interfaces.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { ReceiptDocumentsService } from './receipt-documents.service.js';
import { parseReceiptLocale } from './receipt-labels.js';

/** `?locale=en` → bill tiếng Anh; thiếu / giá trị khác → tiếng Việt. */
const LocaleQuery = () =>
  ApiQuery({ name: 'locale', required: false, enum: ['vi', 'en'], description: 'Language of the printed labels (default vi)' });

@ApiTags('Cashier receipt documents')
@ApiBearerAuth(SWAGGER_ACCESS_TOKEN)
@Roles(AppRole.OWNER, AppRole.MANAGER, AppRole.CASHIER)
@Controller('cashier/orders/:orderId/receipt-document')
export class ReceiptDocumentsController {
  constructor(private readonly service: ReceiptDocumentsService) {}

  @Get()
  @ApiOperation({ summary: 'Get the immutable PDF receipt status and temporary download URL' })
  @ApiOkResponse({ description: 'Receipt PDF metadata' })
  @LocaleQuery()
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Query('locale') locale?: string,
  ) {
    return this.service.get(user, orderId, parseReceiptLocale(locale));
  }

  @Post('retry')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Retry a failed receipt PDF generation' })
  @LocaleQuery()
  retry(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Query('locale') locale?: string,
  ) {
    return this.service.retry(user, orderId, parseReceiptLocale(locale));
  }

  @Get('print-image')
  @ApiProduces('image/png')
  @ApiOperation({
    summary:
      'PNG (768px wide, trailing blank space trimmed) rendered from the stored PDF for thermal printing',
  })
  @LocaleQuery()
  async printImage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Res() response: Response,
    @Query('locale') locale?: string,
  ) {
    const { data } = await this.service.printImage(user, orderId, parseReceiptLocale(locale));
    response.setHeader('Content-Type', 'image/png');
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(data);
  }

  @Get('download')
  @ApiProduces('application/pdf')
  @ApiOperation({ summary: 'Download a locally stored receipt PDF' })
  @LocaleQuery()
  async download(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Res() response: Response,
    @Query('locale') locale?: string,
  ) {
    const file = await this.service.download(user, orderId, parseReceiptLocale(locale));
    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader(
      'Content-Disposition',
      `inline; filename="${file.fileName.replace(/"/g, '')}"`,
    );
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(file.data);
  }
}
