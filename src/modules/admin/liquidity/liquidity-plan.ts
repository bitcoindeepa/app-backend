/**
 * When the DCA hot wallet needs a top-up, and by how much.
 *
 * The DCA wallet pays out every settled buy and DCA payment, so what it must
 * hold is what it already owes (SUCCESS payments not settled yet) plus some
 * days of its recent outflow:
 *   - low:      spendable < owed + LOW_DAYS of outflow
 *   - critical: spendable < owed (payouts are failing or about to)
 *   - top-up:   up to owed + TARGET_DAYS of outflow, rounded up
 * Sats collected from sales come into the same wallet, but they're left out:
 * a quiet week of sales shouldn't hide that buys drain the wallet.
 */
export const LIQUIDITY_LOOKBACK_DAYS = 14;
export const LIQUIDITY_LOW_DAYS = 3;
export const LIQUIDITY_TARGET_DAYS = 14;
/** Top-ups are suggested in round amounts */
export const TOP_UP_STEP_SATS = 10_000;

export type LiquidityStatus = 'ok' | 'low' | 'critical';

export interface LiquidityPlanInput {
  /** What the DCA wallet can send now (pots excluded) */
  availableSats: number;
  /** SUCCESS payments still to be paid out */
  owedSats: number;
  /** Settled payout sats over the lookback window */
  outflowSats: number;
  lookbackDays?: number;
}

export interface LiquidityPlan {
  status: LiquidityStatus;
  lookbackDays: number;
  avgDailyOutflowSats: number;
  owedSats: number;
  lowDays: number;
  targetDays: number;
  /** Below this the wallet is low */
  lowThresholdSats: number;
  /** A top-up fills the wallet up to this */
  targetSats: number;
  /** 0 when the wallet is at or above the target */
  suggestedTopUpSats: number;
  /** Days the spendable balance lasts after paying what is owed; null with no outflow */
  daysOfCover: number | null;
}

export function liquidityPlan({
  availableSats,
  owedSats,
  outflowSats,
  lookbackDays = LIQUIDITY_LOOKBACK_DAYS,
}: LiquidityPlanInput): LiquidityPlan {
  const avgDailyOutflowSats = Math.ceil(outflowSats / lookbackDays);
  const lowThresholdSats = owedSats + avgDailyOutflowSats * LIQUIDITY_LOW_DAYS;
  const targetSats = owedSats + avgDailyOutflowSats * LIQUIDITY_TARGET_DAYS;
  const shortfall = Math.max(0, targetSats - availableSats);
  const suggestedTopUpSats =
    Math.ceil(shortfall / TOP_UP_STEP_SATS) * TOP_UP_STEP_SATS;
  const status: LiquidityStatus =
    availableSats < owedSats
      ? 'critical'
      : availableSats < lowThresholdSats
        ? 'low'
        : 'ok';
  const daysOfCover =
    avgDailyOutflowSats > 0
      ? Math.max(0, availableSats - owedSats) / avgDailyOutflowSats
      : null;
  return {
    status,
    lookbackDays,
    avgDailyOutflowSats,
    owedSats,
    lowDays: LIQUIDITY_LOW_DAYS,
    targetDays: LIQUIDITY_TARGET_DAYS,
    lowThresholdSats,
    targetSats,
    suggestedTopUpSats,
    daysOfCover:
      daysOfCover === null ? null : Math.floor(daysOfCover * 10) / 10,
  };
}
