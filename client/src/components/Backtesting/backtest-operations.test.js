import { describe, expect, it } from 'vitest';
import { findOperation, operationsFromResult } from './backtest-operations';

const trade = (over) => ({
  side: 'long', entryTime: 1000, entryPrice: 10, exitTime: 5000, exitPrice: 12, qty: 1, pnl: 2, fees: 0.1, reason: 'take_profit', ...over,
});
const result = {
  trades: [
    trade({ positionId: 'pos-1', exitTime: 3000, qty: 0.5, pnl: 0.5, reason: 'partial_atr', riskHistory: [{ from: 1000, to: 3000, stopPrice: 9, takeProfitPrice: 12 }] }),
    trade({
      positionId: 'pos-1', qty: 0.5, riskHistory: [
        { from: 1000, to: 3000, stopPrice: 9, takeProfitPrice: 12 }, { from: 3000, to: 5000, stopPrice: 10, takeProfitPrice: 12 },
      ],
    }),
    trade({ entryTime: 6000, exitTime: 7000 }),
    trade({ entryTime: 6000, exitTime: 8000, pnl: -1 }),
    trade({ entryTime: null }),
    null,
  ],
};

describe('operationsFromResult', () => {
  it('agrupa los parciales de una posición en una operación', () => {
    const operations = operationsFromResult(result);
    expect(operations.map((operation) => operation.id)).toEqual(['pos-1', 'legacy:long|6000|10', 'legacy:trade-4']);
    expect(operations[0]).toEqual({
      id: 'pos-1',
      side: 'long',
      entry: { time: 1000, price: 10, reason: null },
      exits: [
        { time: 3000, price: 12, qty: 0.5, reason: 'partial_atr', pnl: 0.5 },
        { time: 5000, price: 12, qty: 0.5, reason: 'take_profit', pnl: 2 },
      ],
      qty: 1,
      stop: [{ from: 1000, to: 3000, price: 9 }, { from: 3000, to: 5000, price: 10 }],
      takeProfit: [{ from: 1000, to: 5000, price: 12 }],
      fees: 0.2,
      funding: 0,
      pnl: 2.5,
      status: 'closed',
    });
  });

  it('saca las salidas de fills cuando el trade es la posición entera', () => {
    const fills = [{ time: 3000, price: 11, qty: 0.5, reason: 'mitad', pnl: 0.5, funding: -0.1 }, { time: 5000, price: 13, qty: 0.5, reason: 'stop_loss', pnl: 1.5, funding: -0.1 }];
    const [operation] = operationsFromResult({ trades: [trade({ positionId: 'pos-1', funding: -0.2, fills })] });
    expect(operation.exits).toEqual([
      { time: 3000, price: 11, qty: 0.5, reason: 'mitad', pnl: 0.5 }, { time: 5000, price: 13, qty: 0.5, reason: 'stop_loss', pnl: 1.5 },
    ]);
    expect([operation.qty, operation.funding, operation.pnl]).toEqual([1, -0.2, 2]);
  });

  it('prefiere las operaciones que ya traiga el resultado y tolera que no haya nada', () => {
    const operations = [{ id: 'x' }];
    expect(operationsFromResult({ ...result, operations })).toBe(operations);
    for (const empty of [null, {}, { trades: 'x' }]) expect(operationsFromResult(empty)).toEqual([]);
  });

  it('encuentra la operación de una fila de la lista', () => {
    const operations = operationsFromResult(result);
    expect(findOperation(operations, result.trades[1]).id).toBe('pos-1');
    expect(findOperation(operations, result.trades[3]).id).toBe(operations[1].id);
    // Las filas hechas con operaciones del servidor ya dicen cuál es, aunque haya otra igual.
    expect(findOperation([{ ...operations[1], id: 'a' }, { ...operations[1], id: 'b' }], { ...result.trades[3], operationId: 'b' }).id).toBe('b');
    expect(findOperation(operations, null)).toBeNull();
    expect(findOperation(operations, trade({ entryTime: 99 }))).toBeNull();
  });
});
