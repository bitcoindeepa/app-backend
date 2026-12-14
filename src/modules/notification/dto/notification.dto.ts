import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PUSH_PLATFORMS, type PushPlatform } from '../notification.types';

export class PushEndpointDto {
  /** PushSubscription.endpoint of this browser / installed app */
  @IsUrl({ protocols: ['https'], require_protocol: true, require_tld: true })
  @MaxLength(1000)
  endpoint!: string;
}

/** PushSubscription.toJSON(), flattened */
export class RegisterPushDto extends PushEndpointDto {
  /** keys.p256dh (base64url) */
  @IsString()
  @MaxLength(200)
  p256dh!: string;

  /** keys.auth (base64url) */
  @IsString()
  @MaxLength(100)
  auth!: string;

  @IsIn(PUSH_PLATFORMS)
  platform!: PushPlatform;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  userAgent?: string;
}

/** Per-device category switches; omitted ones stay as they are */
export class UpdatePushDto extends PushEndpointDto {
  /** Buys, DCA purchases, sales */
  @IsOptional()
  @IsBoolean()
  money?: boolean;

  /** Identity verification, payout bank accounts */
  @IsOptional()
  @IsBoolean()
  account?: boolean;
}

export class NotificationListQueryDto {
  /** The `next` of the previous page */
  @IsOptional()
  @IsUUID('all')
  before?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class MarkReadDto {
  /** Omit to mark everything read */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  ids?: string[];
}
