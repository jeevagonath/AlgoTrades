import test from 'node:test';
import assert from 'node:assert/strict';
import { getDirectionalLimitPrice, roundPriceToTick } from './order.pricing';

test('places buy limits above and sell limits below the fresh quote by a tick-aligned offset', () => {
    assert.equal(getDirectionalLimitPrice(102.03, 0.2, 0.05, 'B'), 102.25);
    assert.equal(getDirectionalLimitPrice(102.03, 0.2, 0.05, 'S'), 101.8);
    assert.equal(getDirectionalLimitPrice(7200, 1, 0.5, 'B'), 7201);
    assert.equal(getDirectionalLimitPrice(7200, 1, 0.5, 'S'), 7199);
});

test('rounds target/trigger prices to the exchange tick and rejects invalid values', () => {
    assert.equal(roundPriceToTick(7200.24, 0.5), 7200);
    assert.throws(() => getDirectionalLimitPrice(100, 1, 0, 'B'), /tick size/);
    assert.throws(() => getDirectionalLimitPrice(0.5, 1, 0.05, 'S'), /positive/);
});
