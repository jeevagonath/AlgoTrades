import test from 'node:test';
import assert from 'node:assert/strict';
import {
    findOptionAtStrike,
    findOptionNearPremium,
    getHedgeSellStrike
} from './strategy.strikes';

test('selects a CE sell strike exactly 50 points above its bought strike', () => {
    const chain = [
        { optt: 'CE' as const, strprc: '26200', token: 'ce-26200' },
        { optt: 'CE' as const, strprc: '26250', token: 'ce-26250' },
        { optt: 'CE' as const, strprc: '26300', token: 'ce-26300' },
        { optt: 'CE' as const, strprc: '26350', token: 'ce-26350' },
        { optt: 'CE' as const, strprc: '26400', token: 'ce-26400' }
    ];
    const sellStrike = getHedgeSellStrike('CE', 26350);

    assert.equal(sellStrike, 26400);
    assert.equal(findOptionAtStrike(chain, 'CE', sellStrike)?.token, 'ce-26400');
});

test('selects a PE sell strike exactly 50 points below its bought strike', () => {
    const chain = [
        { optt: 'PE' as const, strprc: '26000', token: 'pe-26000' },
        { optt: 'PE' as const, strprc: '26050', token: 'pe-26050' },
        { optt: 'PE' as const, strprc: '23400', token: 'pe-23400' },
        { optt: 'PE' as const, strprc: '23450', token: 'pe-23450' }
    ];
    const sellStrike = getHedgeSellStrike('PE', 23450);

    assert.equal(sellStrike, 23400);
    assert.equal(findOptionAtStrike(chain, 'PE', sellStrike)?.token, 'pe-23400');
});

test('does not substitute a different strike when the exact sell strike is missing', () => {
    const chain = [
        { optt: 'CE' as const, strprc: '26200', token: 'ce-26200' },
        { optt: 'CE' as const, strprc: '26300', token: 'ce-26300' },
        { optt: 'PE' as const, strprc: '25900', token: 'pe-25900' },
        { optt: 'PE' as const, strprc: '26050', token: 'pe-26050' }
    ];

    assert.equal(findOptionAtStrike(chain, 'CE', getHedgeSellStrike('CE', 26300)), undefined);
    assert.equal(findOptionAtStrike(chain, 'PE', getHedgeSellStrike('PE', 26050)), undefined);
});

test('selects the nearest premium for the requested option type and excludes used contracts', () => {
    const quotes = [
        { optt: 'CE' as const, strprc: '25350', token: 'ce-1', lp: 151 },
        { optt: 'CE' as const, strprc: '25400', token: 'ce-2', lp: 143 },
        { optt: 'PE' as const, strprc: '25350', token: 'pe-1', lp: 150 }
    ];

    assert.equal(findOptionNearPremium(quotes, 'CE', 150)?.token, 'ce-1');
    assert.equal(findOptionNearPremium(quotes, 'CE', 150, ['ce-1'])?.token, 'ce-2');
    assert.equal(findOptionNearPremium(quotes, 'PE', 150)?.token, 'pe-1');
    assert.equal(findOptionNearPremium(quotes, 'CE', 150, ['ce-1', 'ce-2']), undefined);
});
