import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, Res } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { UploadedFiles, UseInterceptors } from '@nestjs/common';
import { ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Public } from '../../auth/decorators/public.decorator.js';
import { RegistrationDocumentsService, type UploadedFileLike } from './registration-documents.service.js';
import { RegistrationIntakeService } from './registration-intake.service.js';
import { RegistrationOtpService } from './registration-otp.service.js';
import { TurnstileService } from './turnstile.service.js';
import { SendRegistrationOtpDto, SubmitRegistrationDto, TrackingTokenDto, VerifyRegistrationOtpDto } from './registration.dto.js';
import { DOCUMENT_TYPES, MAX_DOCUMENT_BYTES } from './registration-rules.js';

const uploadFields = FileFieldsInterceptor(
  DOCUMENT_TYPES.map((name) => ({ name, maxCount: 1 })),
  // A bit above 5MB so the service can answer with its own DOCUMENT_TOO_LARGE; anything larger is cut by multer (413).
  { limits: { fileSize: MAX_DOCUMENT_BYTES + 1024, files: DOCUMENT_TYPES.length, fields: 30, fieldSize: 16 * 1024 } },
);

type Files = Record<string, UploadedFileLike[] | undefined>;

/** Public (no login) registration endpoints: requirements, email OTP, submit, applicant tracking link. */
@ApiTags('Business registration')
@Public()
@Controller('registration-applications')
export class RegistrationIntakeController {
  constructor(
    private readonly intake: RegistrationIntakeService,
    private readonly otp: RegistrationOtpService,
    private readonly turnstile: TurnstileService,
  ) {}

  @Get('requirements')
  @ApiOperation({ summary: 'Form rules: consent version, limits, accepted file formats' })
  requirements() {
    return this.intake.requirements();
  }

  @Post('otp/send')
  @HttpCode(200)
  @ApiOperation({ summary: 'Email a 6-digit code. The response is the same whatever happened.' })
  async sendOtp(@Body() dto: SendRegistrationOtpDto, @Req() request: Request) {
    await this.turnstile.verify(dto.turnstileToken, request.ip);
    return this.otp.sendOtp(dto.email, request.ip);
  }

  @Post('otp/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Exchange the code for a one-use verification ticket (valid 30 minutes)' })
  verifyOtp(@Body() dto: VerifyRegistrationOtpDto, @Req() request: Request) {
    return this.otp.verifyOtp(dto.email, dto.code, request.ip);
  }

  @Post()
  @HttpCode(201)
  @UseInterceptors(uploadFields)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Submit an application with BUSINESS_CERT, ID_FRONT and ID_BACK files (multipart/form-data)' })
  submit(@Body() dto: SubmitRegistrationDto, @UploadedFiles() files: Files, @Req() request: Request) {
    return this.intake.submit(dto, files, request.ip);
  }

  @Get('tracking')
  @ApiOperation({ summary: 'Applicant view of the application (no files, no file links)' })
  tracking(@Query() query: TrackingTokenDto) {
    return this.intake.getTracking(query.token);
  }

  @Post('tracking/supplement')
  @HttpCode(200)
  @UseInterceptors(uploadFields)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Replace exactly the requested evidence (multipart: token + the requested file fields)' })
  supplement(@Body() dto: TrackingTokenDto, @UploadedFiles() files: Files, @Req() request: Request) {
    return this.intake.supplement(dto.token, files, request.ip);
  }

  @Post('tracking/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel an open application (PENDING, NEEDS_INFO, APPROVED)' })
  cancel(@Body() dto: TrackingTokenDto) {
    return this.intake.cancel(dto.token);
  }
}

/** Locally signed evidence download, used only when private storage is not S3/R2. The signature is checked in the service. */
@ApiTags('Business registration')
@Public()
@Controller('registration-documents')
export class RegistrationDocumentFilesController {
  constructor(private readonly documents: RegistrationDocumentsService) {}

  @Get('files/:id')
  async file(@Param('id', new ParseUUIDPipe()) id: string, @Query('exp') exp: string, @Query('sig') sig: string, @Res() response: Response) {
    const file = await this.documents.readSigned(id, Number(exp), String(sig ?? ''));
    response.setHeader('Content-Type', file.mimeType);
    response.setHeader('Content-Disposition', 'inline');
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    // A sandboxed frame makes the browser's PDF viewer refuse to render, so PDFs (already scanned for active content) get a CSP without it.
    response.setHeader('Content-Security-Policy', file.mimeType === 'application/pdf' ? "default-src 'none'; style-src 'unsafe-inline'; object-src 'self'" : "default-src 'none'; sandbox");
    response.send(file.data);
  }
}
