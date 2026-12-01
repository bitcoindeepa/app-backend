import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';

export class CancelPlanDto {
  /**
   * true = someone already cancelled it in the PayHere portal: only record
   * it (PayHere's API would now refuse). Default: ask PayHere to cancel it.
   */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  alreadyCancelled?: boolean;
}
