import { IsOptional, IsString, MaxLength } from 'class-validator';

/** POST /user/kyc/initiate */
export class KycInitiateDto {
  /**
   * A path in the app to come back to once verification ends (`?kyc=done` is
   * added). Not a same-app path (or left out): `/verification`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  returnTo?: string;
}
