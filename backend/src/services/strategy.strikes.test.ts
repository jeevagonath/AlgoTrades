import test from 'node:test';
import assert from 'node:assert/strict';
import { findOptionAtStrike, getHedgeBuyStrike } from './strategy.strikes';

test('selects a CE hedge exactly 50 points below its sell strike', () => {
    const chain = [
        { optt: 'CE' as const, strprc: '26200', token: 'ce-26200' },
        { optt: 'CE' as const, strprc: '26250', token: 'ce-26250' },
        { optt: 'CE' as const, strprc: '26300', token: 'ce-26300' }
    ];
    const buyStrike = getHedgeBuyStrike('CE', 26300);

    assert.equal(buyStrike, 26250);
    assert.equal(findOptionAtStrike(chain, 'CE', buyStrike)?.token, 'ce-26250');
});

test('selects a PE hedge exactly 50 points above its sell strike', () => {
    const chain = [
        { optt: 'PE' as const, strprc: '25950', token: 'pe-25950' },
        { optt: 'PE' as const, strprc: '26000', token: 'pe-26000' },
        { optt: 'PE' as const, strprc: '26050', token: 'pe-26050' }
    ];
    const buyStrike = getHedgeBuyStrike('PE', 25950);

    assert.equal(buyStrike, 26000);
    assert.equal(findOptionAtStrike(chain, 'PE', buyStrike)?.token, 'pe-26000');
});

test('does not substitute a different strike when the exact hedge is missing', () => {
    const chain = [
        { optt: 'CE' as const, strprc: '26200', token: 'ce-26200' },
        { optt: 'CE' as const, strprc: '26300', token: 'ce-26300' },
        { optt: 'PE' as const, strprc: '25900', token: 'pe-25900' },
        { optt: 'PE' as const, strprc: '26050', token: 'pe-26050' }
    ];

    assert.equal(findOptionAtStrike(chain, 'CE', getHedgeBuyStrike('CE', 26300)), undefined);
    assert.equal(findOptionAtStrike(chain, 'PE', getHedgeBuyStrike('PE', 25950)), undefined);
});
