import test from 'node:test';
import assert from 'node:assert/strict';
import {
    calculateCrudeLevels,
    calculateEstimatedRisk,
    calculateReferenceCandle,
    calculateReferencePreview,
    canInitiateCrudeTrade,
    classifyCrudeEntryFill,
    getBreakoutDirection,
    getContractExpiry,
    isSquareOffTime,
    offsetCrudeLimitPrice,
    roundCrudePriceToTick,
    selectCrudeContract
} from './crude.oil.breakout.strategy';

test('selects the nearest unexpired futures contract for both Crude instruments', () => {
    const contracts = [
        { token: '1', tsym: 'CRUDEOIL 19DEC2026 FUT', exch: 'MCX', exd: '19-DEC-2026', ls: '100' },
        { token: '2', tsym: 'CRUDEOIL 19JAN2027 FUT', exch: 'MCX', exd: '19-JAN-2027', ls: '100' },
        { token: '3', tsym: 'CRUDEOILM 19JAN2027', exch: 'MCX', instname: 'FUTCOM', exd: '19-JAN-2027', ls: '10' },
        { token: '4', tsym: 'CRUDEOILM 19DEC2026', exch: 'MCX', instname: 'FUTCOM', exd: '19-DEC-2026', ls: '10' }
    ];

    assert.equal(selectCrudeContract(contracts, 'CRUDEOIL', '2026-12-18').token, '1');
    assert.equal(selectCrudeContract(contracts, 'CRUDEOILM', '2026-12-20').token, '3');
    assert.equal(getContractExpiry({ tsym: 'CRUDEOILM 19JAN2027 FUT' }), '2027-01-19');
});

test('uses only the exact completed 17:00 reference candle', () => {
    const result = calculateReferenceCandle([
        { time: '21-DEC-2026 16:00:00', inth: '7250', intl: '7200' },
        { time: '21-DEC-2026 17:00:00', inth: '7220', intl: '7190' }
    ], '2026-12-21');

    assert.deepEqual(result, { high: 7220, low: 7190, range: 30 });
    assert.throws(() => calculateReferenceCandle([], '2026-12-21'), /unavailable/);
});

test('builds a provisional 17:00-hour high and low without including later candles', () => {
    assert.deepEqual(calculateReferencePreview([
        { time: '21-DEC-2026 16:59:00', inth: '7190', intl: '7180' },
        { time: '21-DEC-2026 17:00:00', inth: '7210', intl: '7200' },
        { time: '21-DEC-2026 17:45:00', inth: '7230', intl: '7195' },
        { time: '21-DEC-2026 18:00:00', inth: '7240', intl: '7190' }
    ], '2026-12-21'), { high: 7230, low: 7195, range: 35 });
});

test('detects genuine crossings and ignores a price already beyond a breakout level', () => {
    assert.equal(getBreakoutDirection(null, 7201, 7200, 7170), null);
    assert.equal(getBreakoutDirection(7200, 7201, 7200, 7170), 'BUY');
    assert.equal(getBreakoutDirection(7170, 7169, 7200, 7170), 'SELL');
    assert.equal(getBreakoutDirection(7201, 7202, 7200, 7170), null);
});

test('calculates target and stop from actual execution price in either direction', () => {
    assert.deepEqual(calculateCrudeLevels('BUY', 7201, 30, 1, 2), {
        stopLoss: 7171,
        target: 7261
    });
    assert.deepEqual(calculateCrudeLevels('SELL', 7169, 30, 1, 2), {
        stopLoss: 7199,
        target: 7109
    });
});

test('calculates estimated monetary risk and honors configured square-off time', () => {
    assert.equal(calculateEstimatedRisk(30, 100, 2), 6000);
    assert.equal(isSquareOffTime(23 * 60, '23:00'), true);
    assert.equal(isSquareOffTime(22 * 60 + 59, '23:00'), false);
    assert.equal(isSquareOffTime(23 * 60 + 30, '23:30'), true);
    assert.equal(isSquareOffTime(23 * 60 + 29, '23:30'), false);
});

test('rounds direction-aware Crude LMT prices to exchange ticks', () => {
    assert.equal(offsetCrudeLimitPrice(7200, 1, 0.5, 'B'), 7201);
    assert.equal(offsetCrudeLimitPrice(7200, 1, 0.5, 'S'), 7199);
    assert.equal(roundCrudePriceToTick(7200.24, 0.5), 7200);
});

test('allows only one initiated trade per day and classifies partial and rejected broker fills', () => {
    assert.equal(canInitiateCrudeTrade(false, 'READY', 1), true);
    assert.equal(canInitiateCrudeTrade(true, 'READY', 1), false);
    assert.equal(canInitiateCrudeTrade(false, 'READY', 2), false);
    assert.equal(classifyCrudeEntryFill(100, 40, 'PARTIAL'), 'PARTIAL');
    assert.equal(classifyCrudeEntryFill(100, 100, 'COMPLETE'), 'FILLED');
    assert.equal(classifyCrudeEntryFill(100, 0, 'REJECTED'), 'REJECTED');
});
