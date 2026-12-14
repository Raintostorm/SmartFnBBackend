import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  CashDrawerMovementType,
  CashDrawerReason,
  CashDrawerResolution,
} from '../../generated/prisma/client.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const MAX_AMOUNT = 1_000_000_000;

export class CashierDrawerQueryDto {
  @ApiProperty({ format: 'uuid', description: 'Quầy thu ngân đang đứng' })
  @IsUUID()
  stationId!: string;
}

export class ChangeCheckQueryDto extends CashierDrawerQueryDto {
  @ApiProperty({ minimum: 1, description: 'Tiền phải thối cho khách' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_AMOUNT)
  amount!: number;
}

export class CreateDrawerMovementDto {
  @ApiProperty({ enum: CashDrawerMovementType })
  @IsEnum(CashDrawerMovementType)
  type!: CashDrawerMovementType;
  @ApiProperty({ enum: CashDrawerReason }) @IsEnum(CashDrawerReason) reason!: CashDrawerReason;
  @ApiProperty({ minimum: 1 }) @IsInt() @Min(1) @Max(MAX_AMOUNT) amount!: number;
  @ApiProperty({ maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  note!: string;
}

export class CashierDrawerMovementDto extends CreateDrawerMovementDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() stationId!: string;
}

export class DrawerCountDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() stationId!: string;
  @ApiProperty({ minimum: 0 }) @IsInt() @Min(0) @Max(MAX_AMOUNT) amount!: number;
  @ApiPropertyOptional({
    description:
      'Số tờ theo mệnh giá, ví dụ { "500000": 1, "10000": 3 }; nếu có thì tổng phải bằng amount',
    type: 'object',
    additionalProperties: { type: 'integer' },
  })
  @IsOptional()
  @IsObject()
  denominations?: Record<string, number>;
}

export class CloseDrawerCountDto {
  @ApiProperty({ minimum: 0, description: 'Số tiền để lại trong két cho kỳ sau' })
  @IsInt()
  @Min(0)
  @Max(MAX_AMOUNT)
  keptAmount!: number;
  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  explanation?: string;
}

export class ExplainDrawerCountDto {
  @ApiProperty({ maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  explanation!: string;
}

export class InitDrawerDto {
  @ApiProperty({ minimum: 0, description: 'Tiền đã bỏ vào két khi khởi tạo' })
  @IsInt()
  @Min(0)
  @Max(MAX_AMOUNT)
  openingAmount!: number;
  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_AMOUNT)
  defaultKeep?: number;
}

export class UpdateDrawerDto {
  @ApiProperty({ minimum: 0 }) @IsInt() @Min(0) @Max(MAX_AMOUNT) defaultKeep!: number;
}

export class ReviewDrawerMovementDto {
  @ApiProperty() @IsBoolean() approve!: boolean;
  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ReceiveHandoverDto {
  @ApiProperty({ minimum: 0, description: 'Số tiền Store Manager đếm được khi nhận' })
  @IsInt()
  @Min(0)
  @Max(MAX_AMOUNT)
  receivedAmount!: number;
}

export class ResolveDrawerCountDto {
  @ApiProperty({ enum: CashDrawerResolution })
  @IsEnum(CashDrawerResolution)
  resolution!: CashDrawerResolution;
  @ApiProperty({ maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  note!: string;
}

export const OWNER_DRAWER_FILTERS = ['open', 'escalated', 'all'] as const;

export class OwnerDrawerQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Chỉ lấy lần chốt của một chi nhánh' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    enum: OWNER_DRAWER_FILTERS,
    default: 'open',
    description:
      'open: còn chênh lệch chưa xử lý; escalated: lần Store Manager tự chốt, chờ Brand Manager; all: tất cả',
  })
  @IsOptional()
  @IsIn(OWNER_DRAWER_FILTERS)
  filter?: (typeof OWNER_DRAWER_FILTERS)[number];
}

export class UpdateCashDrawerPolicyDto {
  @ApiProperty({ description: 'Thu ngân không thấy số dự kiến trước khi đếm' })
  @IsBoolean()
  blindCount!: boolean;

  @ApiProperty({ minimum: 0, description: 'Mức để lại gợi ý khi khởi tạo két' })
  @IsInt()
  @Min(0)
  @Max(MAX_AMOUNT)
  defaultKeep!: number;

  @ApiProperty({ minimum: 0, description: 'Khoản chi của thu ngân lớn hơn mức này phải chờ duyệt' })
  @IsInt()
  @Min(0)
  @Max(MAX_AMOUNT)
  cashierSpendLimit!: number;

  @ApiProperty({ minimum: 0, description: 'Lệch trong khoảng ± này thì tự chấp nhận' })
  @IsInt()
  @Min(0)
  @Max(MAX_AMOUNT)
  autoAcceptVariance!: number;

  @ApiProperty({ minimum: 0, description: 'Lần đếm đầu lệch quá ± này thì phải đếm lại' })
  @IsInt()
  @Min(0)
  @Max(MAX_AMOUNT)
  recountThreshold!: number;

  @ApiProperty({
    minimum: 0,
    description: 'Dự kiến trong két dưới mức này thì báo sắp hết tiền lẻ',
  })
  @IsInt()
  @Min(0)
  @Max(MAX_AMOUNT)
  minChangeFloat!: number;
}
