import { Injectable } from '@nestjs/common';
import {
  sellBankChargeLkr,
  sellFeeBasisPoints,
} from '../../../common/sell-fees';
import { BitcoinPriceService } from '../../bitcoin-price/bitcoin-price.service';

/** Live BTC/LKR and both sides' fees; the rates are null while the price is down */
export interface AnalyticsPrice {
  available: boolean;
  btcLkrRate: number | null;
  btcUsd: number | null;
  usdtLkr: number | null;
  buy: {
    paymentProcessorFeeBasisPoints: number;
    bitcoindeepaFeeBasisPoints: number;
  };
  sell: { feeBasisPoints: number; bankChargeLkr: number };
}

const bps = (name: string): number => parseInt(process.env[name] || '0', 10);

/**
 * The dashboard's BTC price widget: the same BTC/LKR buys, DCA, sells and the
 * wallet use (`getBtcLkrRate`, cached), with the configured fees. Never 503s:
 * a price outage is `available: false`, so the widget can say so.
 */
@Injectable()
export class AdminPriceService {
  constructor(private readonly bitcoinPrice: BitcoinPriceService) {}

  async price(): Promise<AnalyticsPrice> {
    const rate = await this.bitcoinPrice.getBtcLkrRate();
    return {
      available: rate !== null,
      btcLkrRate: rate?.btcLkr ?? null,
      btcUsd: rate?.btcUsd ?? null,
      usdtLkr: rate?.usdtLkr ?? null,
      buy: {
        paymentProcessorFeeBasisPoints: bps('PAYHERE_FEE_BASIS_POINTS'),
        bitcoindeepaFeeBasisPoints: bps('BITCOINDEEPA_FEE_BASIS_POINTS'),
      },
      sell: {
        feeBasisPoints: sellFeeBasisPoints(),
        bankChargeLkr: sellBankChargeLkr(),
      },
    };
  }
}
