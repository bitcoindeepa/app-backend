export const BUYERS_PERIODS = [
  'dip',
  '24h',
  '7d',
  '30d',
  '3m',
  '1y',
  'all',
] as const;
export type BuyersPeriod = (typeof BUYERS_PERIODS)[number];

interface PeriodConfig {
  /** Window length in days; null = "dip" (from the last 7 days' high) or all time */
  days: number | null;
  /** Seconds per point of the price line (keeps it to a few hundred points) */
  priceBucket: number;
  /** Buys by one member within this many seconds are drawn as one avatar */
  buyBucket: number;
}

export const PERIOD_CONFIG: Record<BuyersPeriod, PeriodConfig> = {
  dip: { days: null, priceBucket: 1800, buyBucket: 900 },
  '24h': { days: 1, priceBucket: 300, buyBucket: 900 },
  '7d': { days: 7, priceBucket: 3600, buyBucket: 900 },
  '30d': { days: 30, priceBucket: 14400, buyBucket: 3600 },
  '3m': { days: 90, priceBucket: 43200, buyBucket: 86400 },
  '1y': { days: 365, priceBucket: 86400, buyBucket: 86400 },
  all: { days: null, priceBucket: 86400, buyBucket: 86400 },
};

/** Percent change first -> last, null when there is nothing to compare */
export function priceChangePct(prices: number[]): number | null {
  if (prices.length < 2 || prices[0] <= 0) return null;
  const change = ((prices[prices.length - 1] - prices[0]) / prices[0]) * 100;
  return Math.round(change * 10) / 10;
}
