import test from 'node:test';
import assert from 'node:assert/strict';
import { isDuplicateAdjustmentTarget } from './strategy.adjustments';

test('blocks an adjustment when its BUY contract is already held', () => {
    assert.equal(isDuplicateAdjustmentTarget('12345', [
        { token: '12345', side: 'BUY' }
    ], new Set()), true);
});

test('blocks an adjustment while another placement for the same contract is in flight', () => {
    assert.equal(isDuplicateAdjustmentTarget('12345', [], new Set(['12345'])), true);
});

test('allows an adjustment when only the opposite side of the contract is held', () => {
    assert.equal(isDuplicateAdjustmentTarget('12345', [
        { token: '12345', side: 'SELL' }
    ], new Set()), false);
});
