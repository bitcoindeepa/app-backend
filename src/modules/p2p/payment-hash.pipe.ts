import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

/** A Lightning payment hash: 64 hex characters, any case (sent lower case) */
@Injectable()
export class PaymentHashPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!/^[0-9a-fA-F]{64}$/.test(value)) {
      throw new BadRequestException('Invalid payment hash');
    }
    return value.toLowerCase();
  }
}
