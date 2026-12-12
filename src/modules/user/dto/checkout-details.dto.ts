import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  Matches,
} from 'class-validator';

/**
 * What the checkout step asks for when a PayHere checkout answered 409
 * `checkout_details_required`: the phone (ours: CeyPass doesn't verify
 * phones) and, until CeyPass has the address on their ID, an address.
 * `address` and `city` come together.
 */
export class CheckoutDetailsDto {
  @IsOptional()
  @IsString()
  @Matches(/^\+94\d{9}$/, {
    message: 'Please provide a valid phone number (e.g., +94771234567)',
  })
  phone?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @Length(5, 200)
  address?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @Length(2, 50)
  city?: string;
}
