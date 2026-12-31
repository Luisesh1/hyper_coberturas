import { describe, it, expect } from 'vitest';
import { closeTargetStable, toUsdQuotedPool } from './usdQuotedPool';

describe('toUsdQuotedPool', () => {
  it('invierte un pool con el estable como token0 (orquestador #82, USDC/VVV)', () => {
    const out = toUsdQuotedPool({
      priceBaseSymbol: 'USDC',
      priceQuoteSymbol: 'VVV',
      rangeLowerPrice: 0.040509,
      rangeUpperPrice: 0.045128,
      priceAtOpen: 0.042705,
      priceCurrent: 0.043242,
      currentOutOfRangeSide: 'below',
    });
    expect(out.priceBaseSymbol).toBe('VVV');
    expect(out.priceQuoteSymbol).toBe('USDC');
    expect(out.rangeLowerPrice).toBeCloseTo(22.159, 2);
    expect(out.rangeUpperPrice).toBeCloseTo(24.686, 2);
    expect(out.priceAtOpen).toBeCloseTo(23.416, 2);
    expect(out.priceCurrent).toBeCloseTo(23.126, 2);
    expect(out.currentOutOfRangeSide).toBe('above');
  });

  it('deja intacto un pool que ya cotiza en estable', () => {
    const pool = { priceBaseSymbol: 'WETH', priceQuoteSymbol: 'USDC', rangeLowerPrice: 2500, rangeUpperPrice: 3000 };
    expect(toUsdQuotedPool(pool)).toBe(pool);
  });

  it('invierte tambien con las estables que faltaban (USDS, PYUSD, GHO)', () => {
    for (const stable of ['USDS', 'PYUSD', 'GHO']) {
      const out = toUsdQuotedPool({ priceBaseSymbol: stable, priceQuoteSymbol: 'WETH', rangeLowerPrice: 1 / 3500, rangeUpperPrice: 1 / 3000 });
      expect(out.priceBaseSymbol).toBe('WETH');
      expect(out.rangeLowerPrice).toBeCloseTo(3000, 6);
    }
  });

  it('no inventa una apertura desconocida al invertir', () => {
    const out = toUsdQuotedPool({
      priceBaseSymbol: 'USDC', priceQuoteSymbol: 'VVV',
      rangeLowerPrice: 0.04, rangeUpperPrice: 0.05, priceAtOpen: null, priceCurrent: 0.045,
    });
    expect(out.priceAtOpen).toBeNull();
  });
});

describe('closeTargetStable', () => {
  it('usa el estable del par y, si no hay, el de la red', () => {
    expect(closeTargetStable({ token0Symbol: 'WETH', token1Symbol: 'USDT', network: 'arbitrum' })).toBe('USDT');
    expect(closeTargetStable({ token0Symbol: 'USDC', token1Symbol: 'VVV', network: 'base' })).toBe('USDC');
    expect(closeTargetStable({ token0Symbol: 'WETH', token1Symbol: 'ARB', network: 'arbitrum' })).toBe('USDC');
    expect(closeTargetStable({ token0Symbol: 'ETH', token1Symbol: 'XYZ', network: 'robinhood' })).toBe('USDG');
  });
});
