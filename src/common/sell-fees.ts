/** The sell fee, taken off the sale's LKR (`BITCOINDEEPA_SELL_FEE_BASIS_POINTS`) */
export function sellFeeBasisPoints(): number {
  return parseInt(process.env.BITCOINDEEPA_SELL_FEE_BASIS_POINTS || '0', 10);
}

/** Flat LKR bank transfer charge per sale, after the fee (default 30; 0 must be explicit) */
export function sellBankChargeLkr(): number {
  const raw = process.env.SELL_BANK_CHARGE_LKR;
  return raw === undefined || raw.trim() === '' ? 30 : Number(raw);
}
