import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsEmail,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  RegistrationApplicationStatus,
  RegistrationExpiredReason,
  SubscriptionCheckoutStatus,
} from '../../../generated/prisma/client.js';

/** Vietnamese tax code (MST): 10 digits, or 13 digits with an optional dash before the branch suffix. */
export const VN_TAX_CODE = /^\d{10}(-?\d{3})?$/;

export class PaginationQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(150)
  search?: string;
}

export class ListRegistrationApplicationsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: RegistrationApplicationStatus })
  @IsOptional()
  @IsEnum(RegistrationApplicationStatus)
  status?: RegistrationApplicationStatus;

  @ApiPropertyOptional({ enum: RegistrationExpiredReason, description: 'With status=EXPIRED: no supplement in time, or approved but never activated' })
  @IsOptional()
  @IsEnum(RegistrationExpiredReason)
  expiredReason?: RegistrationExpiredReason;
}

/** BR-96: the reviewer confirms every check before approving; all five must be true. */
export class ApprovalChecklistDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() mstActive?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() businessNameMatches?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() representativeMatchesId?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() idCardValid?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() noDuplicateConcern?: boolean;
}

export class ApproveRegistrationApplicationDto {
  @ApiProperty({ type: ApprovalChecklistDto, description: 'All five items must be true (mstActive, businessNameMatches, representativeMatchesId, idCardValid, noDuplicateConcern)' })
  @IsOptional()
  @ValidateNested()
  @Type(() => ApprovalChecklistDto)
  checklist?: ApprovalChecklistDto;

  @ApiPropertyOptional({ format: 'uuid', description: 'Overrides the requested plan' })
  @IsOptional()
  @IsUUID()
  planId?: string;

  @ApiPropertyOptional({ type: Number, default: 1, minimum: 1, maximum: 60 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  subscriptionMonths = 1;

  @ApiPropertyOptional({ maxLength: 1000, description: 'Internal review note kept in the audit log (BR-06)' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class RejectRegistrationApplicationDto {
  @ApiProperty({ maxLength: 1000 })
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  reason!: string;
}

export class PlatformSupportNoteDto {
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  note!: string;
}

export class ChangeApprovedPlanDto extends PlatformSupportNoteDto {
  @IsUUID()
  planId!: string;
}

/** Platform Staff/Admin registering the next period on the customer's request (BR-74, 31.5). */
export class SupportNextPeriodDto extends PlatformSupportNoteDto {
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() planId?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(10) extraBranches?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(4) accountPacks?: number;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(100) @ArrayUnique() @IsUUID('all', { each: true }) keepBranchIds?: string[];
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(500) @ArrayUnique() @IsUUID('all', { each: true }) keepAccountIds?: string[];
  @ApiPropertyOptional({ description: 'Cancel the registration instead' }) @IsOptional() @IsBoolean() clear?: boolean;
}

export class NextPeriodDraftQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() planId?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(10) extraBranches?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(4) accountPacks?: number;
}

export class ActivationTokenDto {
  @IsString()
  @MinLength(32)
  @MaxLength(128)
  token!: string;
}

export class CreateServicePlanDto {
  @ApiProperty({ example: 'PRO', maxLength: 50 })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsString()
  @Matches(/^[A-Z0-9_-]+$/)
  @MaxLength(50)
  code!: string;

  @ApiProperty({ example: 'Professional' })
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiProperty({ example: 499000, minimum: 0 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  monthlyPrice!: number;

  @ApiProperty({ example: 5, minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  maxBranches!: number;

  @ApiProperty({ example: 50, minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  maxAccounts!: number;

  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  extraBranchPrice?: number;

  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  extraBranchAccounts?: number;

  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  extraAccountPackPrice?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  extraBranchEnabled?: boolean;

  @ApiPropertyOptional({ minimum: 0, maximum: 100, default: 5, description: 'Most extra branches per period' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100)
  maxExtraBranches?: number;

  @ApiPropertyOptional({ default: true, description: 'Sell account packs on this plan' })
  @IsOptional()
  @IsBoolean()
  extraAccountPackEnabled?: boolean;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 5, description: 'Accounts added by one pack' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  accountPackSize?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: 100, default: 4, description: 'Most account packs per period' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100)
  maxAccountPacks?: number;

  @ApiPropertyOptional({
    example: 100,
    minimum: 1,
    description: 'Legacy v7 table quota; omitted plans default to 1',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  maxTables?: number;

  @ApiProperty({
    example: true,
    description: 'Allows the business to customize its branding',
  })
  @IsBoolean()
  brandingEnabled!: boolean;

  @ApiProperty({
    example: false,
    description: 'Allows cross-branch comparison reports',
  })
  @IsBoolean()
  multiBranchComparisonEnabled!: boolean;

  @ApiPropertyOptional({ default: false, description: 'Businesses approved for this plan may try it for 14 days, with its own limits and features' })
  @IsOptional()
  @IsBoolean()
  trialEnabled?: boolean;

  @ApiPropertyOptional({ default: true, description: 'On sale: shown on the public registration form' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateServicePlanDto extends PartialType(CreateServicePlanDto) {}

export class RenewSubscriptionDto {
  @ApiProperty({ example: 1, minimum: 1, maximum: 60 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  months!: number;

  @ApiProperty({ minLength: 3, maxLength: 1000 })
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  note!: string;
}

export class SubscriptionStatusReasonDto {
  @ApiProperty({ minLength: 3, maxLength: 1000 })
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  reason!: string;
}

export enum PlatformRevenueGroupBy {
  DAY = 'day',
  MONTH = 'month',
  YEAR = 'year',
}

export class PlatformRevenueQueryDto {
  @ApiPropertyOptional({ example: '2026-01-01' })
  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @ApiPropertyOptional({ example: '2026-12-31' })
  @IsOptional()
  @IsDateString({ strict: true })
  to?: string;

  @ApiPropertyOptional({
    enum: PlatformRevenueGroupBy,
    default: PlatformRevenueGroupBy.MONTH,
  })
  @IsOptional()
  @IsEnum(PlatformRevenueGroupBy)
  groupBy = PlatformRevenueGroupBy.MONTH;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  planId?: string;
}

export class ListPlatformInvoicesQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: SubscriptionCheckoutStatus })
  @IsOptional()
  @IsEnum(SubscriptionCheckoutStatus)
  status?: SubscriptionCheckoutStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  chainId?: string;
}

export class ConfirmPlatformInvoiceDto extends PlatformSupportNoteDto {}
