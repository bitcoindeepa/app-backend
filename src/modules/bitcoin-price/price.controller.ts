import {
  Controller,
  Get,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Response } from 'express';
import { BitcoinPriceService, BtcLkrRate } from './bitcoin-price.service';

/** How long a browser or CDN may reuse a price (BTC/USD is cached 30s here) */
const PUBLIC_PRICE_MAX_AGE_SECONDS = 30;

/**
 * Public: the one BTC/LKR price buys, DCA, sells and the wallet use
 * (`getBtcLkrRate`, cached), with the two rates it is made of, so the website
 * shows the same price as the app. An estimate, never a quote. 503 while
 * either rate is down.
 */
@Controller('price')
export class PriceController {
  constructor(private readonly bitcoinPrice: BitcoinPriceService) {}

  @Get()
  async price(@Res({ passthrough: true }) res: Response): Promise<BtcLkrRate> {
    const rate = await this.bitcoinPrice.getBtcLkrRate();
    if (!rate) {
      throw new ServiceUnavailableException(
        'Bitcoin price is unavailable right now, please try again shortly',
      );
    }
    // Only a price is cacheable, not the outage
    res.setHeader(
      'Cache-Control',
      `public, max-age=${PUBLIC_PRICE_MAX_AGE_SECONDS}`,
    );
    return { btcLkr: rate.btcLkr, btcUsd: rate.btcUsd, usdtLkr: rate.usdtLkr };
  }
}
