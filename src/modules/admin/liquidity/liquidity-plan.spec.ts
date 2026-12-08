import { liquidityPlan } from './liquidity-plan';

describe('liquidityPlan', () => {
  // 140,000 sats over 14 days = 10,000 a day
  const base = { owedSats: 5_000, outflowSats: 140_000 };

  it('is ok above owed + 3 days of outflow, and tops up to 14 days', () => {
    const plan = liquidityPlan({ ...base, availableSats: 100_000 });
    expect(plan.status).toBe('ok');
    expect(plan.avgDailyOutflowSats).toBe(10_000);
    expect(plan.lowThresholdSats).toBe(35_000);
    expect(plan.targetSats).toBe(145_000);
    // 45,000 short, rounded up to the next 10k
    expect(plan.suggestedTopUpSats).toBe(50_000);
    expect(plan.daysOfCover).toBe(9.5);
  });

  it('is low below owed + 3 days', () => {
    expect(liquidityPlan({ ...base, availableSats: 34_999 }).status).toBe(
      'low',
    );
  });

  it('is critical when it cannot pay what it already owes', () => {
    const plan = liquidityPlan({ ...base, availableSats: 4_000 });
    expect(plan.status).toBe('critical');
    expect(plan.daysOfCover).toBe(0);
    expect(plan.suggestedTopUpSats).toBe(150_000);
  });

  it('suggests nothing at or above the target', () => {
    expect(
      liquidityPlan({ ...base, availableSats: 145_000 }).suggestedTopUpSats,
    ).toBe(0);
  });

  it('has no days of cover without outflow', () => {
    const plan = liquidityPlan({
      availableSats: 1_000,
      owedSats: 0,
      outflowSats: 0,
    });
    expect(plan).toMatchObject({
      status: 'ok',
      daysOfCover: null,
      suggestedTopUpSats: 0,
    });
  });
});
