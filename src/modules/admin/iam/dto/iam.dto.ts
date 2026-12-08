import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** { [feature]: { read, write } }; checked against ADMIN_FEATURES by the service */
export type PermissionsInput = Record<
  string,
  { read?: unknown; write?: unknown }
>;

export class CreateRoleDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsObject()
  permissions!: PermissionsInput;
}

export class UpdateRoleDto {
  @Transform(trim)
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  /** Replaces the role's whole permission set */
  @IsOptional()
  @IsObject()
  permissions?: PermissionsInput;
}

export class SetAdminRoleDto {
  /** null removes the role: the admin can sign in but sees nothing */
  @ValidateIf((_o, value) => value !== null)
  @IsUUID()
  roleId!: string | null;
}

export class SetAdminActiveDto {
  @IsBoolean()
  active!: boolean;
}
