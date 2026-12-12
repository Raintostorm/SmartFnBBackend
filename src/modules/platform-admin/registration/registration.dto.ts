import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  Equals,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { DOCUMENT_TYPES, type RegistrationDocumentTypeName } from './registration-rules.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const lower = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value);
/** Multipart fields arrive as strings. */
const toBoolean = ({ value }: { value: unknown }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value);

export class RegistrationEmailDto {
  @ApiProperty({ example: 'owner@example.com' })
  @Transform(lower)
  @IsEmail()
  @MaxLength(255)
  email!: string;
}

/** Sending a code is behind the same captcha as the submit step. */
export class SendRegistrationOtpDto extends RegistrationEmailDto {
  @ApiPropertyOptional({ description: 'Cloudflare Turnstile token (skipped only outside production when no secret is configured)' })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstileToken?: string;
}

export class VerifyRegistrationOtpDto extends RegistrationEmailDto {
  @ApiProperty({ example: '123456' })
  @Transform(trim)
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code!: string;
}

/** Submitted as multipart/form-data together with the files BUSINESS_CERT, ID_FRONT and ID_BACK. */
export class SubmitRegistrationDto {
  @ApiProperty({ maxLength: 150 }) @Transform(trim) @IsString() @MinLength(2) @MaxLength(150) businessName!: string;

  @ApiProperty({ enum: ['ENTERPRISE', 'HOUSEHOLD'] })
  @IsIn(['ENTERPRISE', 'HOUSEHOLD'])
  businessType!: 'ENTERPRISE' | 'HOUSEHOLD';

  @ApiProperty({ example: '0312345678-001', description: 'Spaces and hyphens are ignored. ENTERPRISE: 10 or 13 digits. HOUSEHOLD: 10, 12 or 13 digits.' })
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  taxCode!: string;

  @ApiProperty({ maxLength: 150 }) @Transform(trim) @IsString() @MinLength(2) @MaxLength(150) representativeName!: string;

  @ApiProperty() @Transform(lower) @IsEmail() @MaxLength(255) representativeEmail!: string;

  @ApiProperty({ example: '+84901234567' })
  @Transform(trim)
  @Matches(/^\+?[0-9]{8,15}$/, { message: 'representativePhone must contain 8 to 15 digits' })
  representativePhone!: string;

  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @Transform(trim) @IsString() @MaxLength(500) headquartersAddress?: string;

  @ApiProperty({ format: 'uuid', description: 'A paid plan. The free trial is chosen later, on the activation page.' })
  @IsUUID()
  requestedPlanId!: string;

  @ApiProperty({ minimum: 1, maximum: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  expectedBranchCount!: number;

  @ApiProperty({ description: 'Must be true: consent to processing of sensitive personal data' })
  @Transform(toBoolean)
  @IsBoolean()
  @Equals(true, { message: 'consent must be accepted' })
  consent!: boolean;

  @ApiProperty({ description: 'Version returned by GET /registration-applications/requirements' })
  @IsString()
  @MaxLength(40)
  consentVersion!: string;

  @ApiProperty({ description: 'Ticket returned by POST /registration-applications/otp/verify for the same email' })
  @IsString()
  @MinLength(32)
  @MaxLength(128)
  emailTicket!: string;

  @ApiPropertyOptional({ description: 'Cloudflare Turnstile response token' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  turnstileToken?: string;
}

export class TrackingTokenDto {
  @ApiProperty() @IsString() @MinLength(32) @MaxLength(128) token!: string;
}

export class RequestRegistrationInfoDto {
  @ApiProperty({ enum: DOCUMENT_TYPES, isArray: true })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(DOCUMENT_TYPES.length)
  @ArrayUnique()
  @IsEnum(Object.fromEntries(DOCUMENT_TYPES.map((type) => [type, type])), { each: true })
  documentTypes!: RegistrationDocumentTypeName[];

  @ApiProperty({ minLength: 3, maxLength: 1000 })
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  note!: string;
}
