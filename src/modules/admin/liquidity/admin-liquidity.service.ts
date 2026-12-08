import { Injectable, Logger } from '@nestjs/common';
import { toApiNumber } from '../../../common/money';
import { errorMessage } from '../../../common/error-message';
import {
  BitcoinDeepaService,
  potSats,
  spendableSats,
} from '../../bitcoindeepa/bitcoindeepa.service';
import {
  BitcoinPriceService,
  lkrValueOfSats,
} from '../../bitcoin-price/bitcoin-price.service';
import { KnexService } from '../../knex/knex.service';
import { MAX_SETTLEMENT_ATTEMPTS } from '../../settlement/settlement.constants';
import {
  LIQUIDITY_LOOKBACK_DAYS,
  liquidityPlan,
  type LiquidityPlan,
} from './liquidity-plan';

export type LiquidityWalletKey = 'dca' | 'ceyloncash_multisig';

/** Bitcoin Deepa's own wallets on the bot, read by their Telegram IDs */
const WALLETS: {
  key: LiquidityWalletKey;
  label: string;
  description: string;
  env: string;
}[] = [
  {
    key: 'dca',
    label: 'DCA hot wallet',
    description: 'Pays out every buy and DCA payment; sales are paid into it',
    env: 'BITCOINDEEPA_TG_ID_DCA',
  },
  {
    key: 'ceyloncash_multisig',
    label: 'Ceylon Cash multisig',
    description: 'Reserve the DCA wallet is topped up from',
    env: 'BITCOINDEEPA_TG_ID_CEYLONCASH_MULTISIG',
  },
];

export interface LiquidityWallet {
  key: LiquidityWalletKey;
  label: string;
  description: string;
  /** False when its Telegram ID env var isn't set */
  configured: boolean;
  /** The bot answered with a balance */
  ok: boolean;
  error: string | null;
  /** Whole wallet, savings pots included */
  balanceSats: number | null;
  /** What can be sent now */
  availableSats: number | null;
  potSats: number | null;
  /** At our BTC/LKR, rounded down to cents; null while the price is down */
  balanceLkr: string | null;
  availableLkr: string | null;
}

export interface LiquidityOverview {
  checkedAt: string;
  /** LKR per BTC used for the LKR values; null while the price is down */
  btcLkr: number | null;
  wallets: LiquidityWallet[];
  /** The DCA wallet's top-up plan; null when its balance couldn't be read */
  dca:
    | (LiquidityPlan & {
        owedCount: number;
        /** Stopped settlements: not in owedSats, sent only after a person retries them */
        stoppedSats: number;
        stoppedCount: number;
        /** Owed payments with no price yet (no sats): not in owedSats */
        unpricedCount: number;
        suggestedTopUpLkr: string | null;
        owedLkr: string | null;
      })
    | null;
}

const telegramIdFrom = (value: string | undefined): number | null => {
  const id = Number(value?.trim());
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

/**
 * Bitcoin Deepa's liquidity: the balances of its own bot wallets (never a
 * member's) and when the DCA hot wallet needs a top-up. Read-only.
 */
@Injectable()
export class AdminLiquidityService {
  private readonly logger = new Logger(AdminLiquidityService.name);

  constructor(
    private readonly knexService: KnexService,
    private readonly bitcoinDeepa: BitcoinDeepaService,
    private readonly price: BitcoinPriceService,
  ) {}

  async overview(): Promise<LiquidityOverview> {
    const [rate, flows, ...wallets] = await Promise.all([
      this.price.getBtcLkrRate().catch(() => null),
      this.dcaFlows(),
      ...WALLETS.map((w) => this.readWallet(w)),
    ]);
    const btcLkr = rate?.btcLkr ?? null;
    const toLkr = (s: number | null) =>
      s === null || btcLkr === null ? null : lkrValueOfSats(s, btcLkr);

    const priced = wallets.map((w) => ({
      ...w,
      balanceLkr: toLkr(w.balanceSats),
      availableLkr: toLkr(w.availableSats),
    }));

    const dcaWallet = priced.find((w) => w.key === 'dca');
    const plan =
      dcaWallet?.availableSats != null
        ? liquidityPlan({
            availableSats: dcaWallet.availableSats,
            owedSats: flows.owedSats,
            outflowSats: flows.outflowSats,
          })
        : null;

    return {
      checkedAt: new Date().toISOString(),
      btcLkr,
      wallets: priced,
      dca: plan && {
        ...plan,
        owedCount: flows.owedCount,
        stoppedSats: flows.stoppedSats,
        stoppedCount: flows.stoppedCount,
        unpricedCount: flows.unpricedCount,
        owedLkr: toLkr(plan.owedSats),
        suggestedTopUpLkr: toLkr(plan.suggestedTopUpSats),
      },
    };
  }

  private async readWallet(
    w: (typeof WALLETS)[number],
  ): Promise<LiquidityWallet> {
    const base = {
      key: w.key,
      label: w.label,
      description: w.description,
      balanceLkr: null,
      availableLkr: null,
    };
    const empty = { balanceSats: null, availableSats: null, potSats: null };
    const telegramId = telegramIdFrom(process.env[w.env]);
    if (telegramId === null) {
      return {
        ...base,
        ...empty,
        configured: false,
        ok: false,
        error: `${w.env} is not set`,
      };
    }
    try {
      const b = await this.bitcoinDeepa.getUserBalance(String(telegramId));
      const available = spendableSats(b);
      if (
        !b.success ||
        typeof b.balance !== 'number' ||
        available === undefined
      ) {
        return {
          ...base,
          ...empty,
          configured: true,
          ok: false,
          error: b.message || 'The bot returned no balance',
        };
      }
      return {
        ...base,
        configured: true,
        ok: true,
        error: null,
        balanceSats: b.balance,
        availableSats: available,
        potSats: potSats(b),
      };
    } catch (error) {
      this.logger.error(`Liquidity: ${w.key} balance: ${errorMessage(error)}`);
      return {
        ...base,
        ...empty,
        configured: true,
        ok: false,
        error: 'Balance fetch failed',
      };
    }
  }

  /**
   * What the DCA wallet paid out recently and what it still owes.
   *
   * Outflow: settled SUCCESS payments created in the lookback window. There is
   * no settled-at column, so this goes by payment date, not by when the sats
   * left the wallet: a backlog settled after an outage counts on the days it
   * was paid. Read it as payouts by payment date, not exact wallet outflow.
   *
   * Owed: SUCCESS, not settled, held or refunded, priced, and still in
   * settlement's hands. Stopped settlements (attempts used up, not waiting on
   * a bot approval; the review page's stopped queue) won't be sent without a
   * person, so they're counted apart. Unpriced payments (waiting for the price
   * backfill) have no sats yet: counted apart so an outage is visible.
   */
  private async dcaFlows() {
    const { rows } = await this.knexService.knex.raw<{
      rows: Record<
        | 'outflow'
        | 'owed'
        | 'owed_count'
        | 'stopped'
        | 'stopped_count'
        | 'unpriced_count',
        string
      >[];
    }>(
      `
      with pending as (
        select satoshis_purchased as sats,
               (retry_count >= :maxAttempts and bot_send_id is null) as stopped
        from "transaction"
        where status = 'SUCCESS' and not settled
          and hold_reason is null and refunded_at is null
      )
      select
        (select coalesce(sum(satoshis_purchased), 0) from "transaction"
          where status = 'SUCCESS' and settled
            and created_at >= now() - make_interval(days => :days::int)) as outflow,
        coalesce(sum(sats) filter (where sats is not null and not stopped), 0) as owed,
        count(*) filter (where sats is not null and not stopped) as owed_count,
        coalesce(sum(sats) filter (where sats is not null and stopped), 0) as stopped,
        count(*) filter (where sats is not null and stopped) as stopped_count,
        count(*) filter (where sats is null) as unpriced_count
      from pending
      `,
      { days: LIQUIDITY_LOOKBACK_DAYS, maxAttempts: MAX_SETTLEMENT_ATTEMPTS },
    );
    const r = rows[0];
    // Whole sats: a double holds them exactly
    return {
      outflowSats: toApiNumber(r.outflow),
      owedSats: toApiNumber(r.owed),
      owedCount: Number(r.owed_count),
      stoppedSats: toApiNumber(r.stopped),
      stoppedCount: Number(r.stopped_count),
      unpricedCount: Number(r.unpriced_count),
    };
  }
}
