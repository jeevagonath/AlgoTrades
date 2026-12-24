import test from 'node:test';
import assert from 'node:assert/strict';
import { calculatePortfolioPnl } from './nifty.weekly.charges';

test('keeps portfolio net P&L gross and reports estimated fees separately', () => {
    const result = calculatePortfolioPnl([
        {
            type: 'FUT',
            entryPrice: 100,
            ltp: 120,
            openedQuantity: 2,
            exitedQuantity: 1,
            exitPrice: 110,
            entryOrderCount: 1,
            exitOrderCount: 1
        },
        {
            type: 'PE',
            entryPrice: 50,
            ltp: 40,
            openedQuantity: 1,
            exitedQuantity: 0,
            exitPrice: 0,
            entryOrderCount: 1,
            exitOrderCount: 0
        }
    ]);

    assert.equal(result.realizedPnl, 10);
    assert.equal(result.unrealizedPnl, 10);
    assert.ok(result.charges > 0);
    assert.equal(result.netPnl, 20);
});

test('closed positions do not incur projected exit-side charges', () => {
    const result = calculatePortfolioPnl([{
        type: 'PE',
        entryPrice: 100,
        ltp: 110,
        openedQuantity: 1,
        exitedQuantity: 1,
        exitPrice: 110,
        entryOrderCount: 1,
        exitOrderCount: 1
    }]);

    assert.equal(result.realizedPnl, 10);
    assert.equal(result.unrealizedPnl, 0);
    assert.ok(result.charges > 0);
    assert.equal(result.netPnl, result.realizedPnl);
});

test('estimates current published charges for the shown two-lot futures and options portfolio', () => {
    const result = calculatePortfolioPnl([
        {
            type: 'FUT',
            entryPrice: 25460,
            ltp: 25319,
            openedQuantity: 130,
            exitedQuantity: 0,
            exitPrice: 0,
            entryOrderCount: 1,
            exitOrderCount: 0
        },
        {
            type: 'PE',
            entryPrice: 125.35,
            ltp: 196.2,
            openedQuantity: 130,
            exitedQuantity: 0,
            exitPrice: 0,
            entryOrderCount: 1,
            exitOrderCount: 0
        },
        {
            type: 'PE',
            entryPrice: 180.7,
            ltp: 269.75,
            openedQuantity: 130,
            exitedQuantity: 0,
            exitPrice: 0,
            entryOrderCount: 1,
            exitOrderCount: 0
        }
    ]);

    assert.ok(result.charges > 2000 && result.charges < 2050);
});
