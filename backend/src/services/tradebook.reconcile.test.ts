import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeTradeBookFills } from './tradebook.reconcile';

test('aggregates tradebook partial fills and computes weighted average price', () => {
    const summary = summarizeTradeBookFills([
        { flqty: '40', flprc: '100.00' },
        { flqty: '25', flprc: '104.00' }
    ]);

    assert.equal(summary.quantity, 65);
    assert.equal(summary.averagePrice, 101.53846153846153);
});

test('ignores invalid and non-positive fill quantities', () => {
    const summary = summarizeTradeBookFills([
        { flqty: '0', flprc: '100.00' },
        { flqty: 'not-a-number', flprc: '100.00' },
        { flqty: '5', flprc: '20.00' }
    ]);

    assert.equal(summary.quantity, 5);
    assert.equal(summary.averagePrice, 20);
});
