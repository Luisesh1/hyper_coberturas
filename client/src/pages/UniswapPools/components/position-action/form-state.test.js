import { describe, expect, it } from 'vitest';
import { buildPayload } from './form-state';

// El servidor solo prepara el redespliegue v3 en dos fases para un cliente que
// lo pide (un bundle viejo recibe 409 "recargá la página").
describe('buildPayload · twoPhase', () => {
  const base = {
    network: 'arbitrum', walletAddress: '0xabc', positionIdentifier: '7',
    rangeLowerPrice: '1800', rangeUpperPrice: '2200', targetWeightToken0Pct: '50', slippageBps: '100',
  };

  it('modify-range y rebalance v3 piden las dos fases', () => {
    expect(buildPayload('modify-range', { ...base, version: 'v3' }).twoPhase).toBe(true);
    expect(buildPayload('rebalance', { ...base, version: 'v3' }).twoPhase).toBe(true);
  });

  it('v4 y las demás acciones no lo mandan', () => {
    expect(buildPayload('modify-range', { ...base, version: 'v4' }).twoPhase).toBeUndefined();
    expect(buildPayload('rebalance', { ...base, version: 'v4' }).twoPhase).toBeUndefined();
    expect(buildPayload('decrease-liquidity', { ...base, version: 'v3', liquidityPercent: '50' }).twoPhase).toBeUndefined();
  });
});
