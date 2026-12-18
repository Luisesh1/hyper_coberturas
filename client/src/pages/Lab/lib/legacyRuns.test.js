import { beforeEach, expect, it } from 'vitest';
import { readLegacyRuns } from './legacyRuns';

beforeEach(() => localStorage.clear());
it('una entrada ilegible no esconde las demás, y se sabe que está', () => {
  localStorage.setItem('hl_backtesting_runs_v2:7', '{roto');
  localStorage.setItem('hl_backtesting_runs_v2:8', JSON.stringify([{ result: {} }, null]));
  localStorage.setItem('hl_backtesting_runs_v2:9', '[]');
  const groups = readLegacyRuns().sort((a, b) => a.strategyId - b.strategyId);
  expect(groups).toEqual([
    { key: 'hl_backtesting_runs_v2:7', strategyId: 7, runs: [], isUnreadable: true },
    { key: 'hl_backtesting_runs_v2:8', strategyId: 8, runs: [{ result: {} }], isUnreadable: false },
  ]);
});
