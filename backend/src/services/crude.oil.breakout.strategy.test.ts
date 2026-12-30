import test from 'node:test';
import assert from 'node:assert/strict';
import {
    calculateCrudeLevels,
    calculateCrudeAtr,
    calculateEstimatedRisk,
    calculateCrudeTrailingLevels,
    extendCrudeTargetAfterAtrStop,
    calculateReferenceCandle,
    calculateReferencePreview,
    getCrudeBreakoutConfirmation,
    getCompletedCrudeFiveMinuteCandles,
    canInitiateCrudeTrade,
    classifyCrudeEntryFill,
    getBreakoutDirection,
    getCrudeBreakoutTriggerPrice,
    getContractExpiry,
    isCrudeBreakoutEntryWindowOpen,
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

test('requires a one-point buffer beyond the reference high or low', () => {
    assert.equal(getBreakoutDirection(7200, 7200.5, 7200, 7170, 1), null);
    assert.equal(getBreakoutDirection(7200, 7201, 7200, 7170, 1), 'BUY');
    assert.equal(getBreakoutDirection(7170, 7169, 7200, 7170, 1), 'SELL');
    assert.equal(getBreakoutDirection(7170, 7169.5, 7200, 7170, 1), null);
});

test('allows entry when the first live price is already beyond the one-point breakout trigger', () => {
    assert.equal(getBreakoutDirection(null, 7201, 7200, 7170, 1, true), 'BUY');
    assert.equal(getBreakoutDirection(null, 7169, 7200, 7170, 1, true), 'SELL');
    assert.equal(getBreakoutDirection(7202, 7202, 7200, 7170, 1, true), 'BUY');
    assert.equal(getBreakoutDirection(7168, 7168, 7200, 7170, 1, true), 'SELL');
    assert.equal(getBreakoutDirection(null, 7200.5, 7200, 7170, 1, true), null);
});

test('uses the exact one-point breakout boundary as the entry trigger despite a price gap', () => {
    assert.equal(getCrudeBreakoutTriggerPrice('BUY', 7572, 7498), 7573);
    assert.equal(getCrudeBreakoutTriggerPrice('SELL', 7572, 7498), 7497);
});

test('allows crude breakout entries from the configured start until the 21:00 IST cutoff', () => {
    assert.equal(isCrudeBreakoutEntryWindowOpen(17 * 60 + 59, 18 * 60), false);
    assert.equal(isCrudeBreakoutEntryWindowOpen(18 * 60, 18 * 60), true);
    assert.equal(isCrudeBreakoutEntryWindowOpen(20 * 60 + 59, 18 * 60), true);
    assert.equal(isCrudeBreakoutEntryWindowOpen(21 * 60, 18 * 60), false);
});

test('uses the 17:00 reference candle boundary for stops in either direction', () => {
    const reference = { high: 7200, low: 7170, range: 30 };
    assert.deepEqual(calculateCrudeLevels('BUY', 7201, reference, 2), {
        stopLoss: 7170,
        target: 7261
    });
    assert.deepEqual(calculateCrudeLevels('SELL', 7169, reference, 2), {
        stopLoss: 7200,
        target: 7109
    });
});

test('calculates estimated monetary risk from stop distance and honors square-off time', () => {
    assert.equal(calculateEstimatedRisk(31, 100, 2), 6200);
    assert.equal(isSquareOffTime(23 * 60, '23:00'), true);
    assert.equal(isSquareOffTime(22 * 60 + 59, '23:00'), false);
    assert.equal(isSquareOffTime(23 * 60 + 30, '23:30'), true);
    assert.equal(isSquareOffTime(23 * 60 + 29, '23:30'), false);
});

test('calculates trailing stops while leaving target adjustment to the engine', () => {
    const buyAtBreakeven = calculateCrudeTrailingLevels(
        'BUY', 7547, 7507, 7507, 7627, 7587, 7507, null, false, 2
    );
    assert.deepEqual(buyAtBreakeven, { stopLoss: 7549, target: 7627, trailingActive: true });

    const buyWithAtr = calculateCrudeTrailingLevels(
        'BUY', 7547, 7507, buyAtBreakeven.stopLoss, buyAtBreakeven.target, 7600, 7507, 10, true, 2
    );
    assert.deepEqual(buyWithAtr, { stopLoss: 7580, target: 7627, trailingActive: true });

    const sellAtBreakeven = calculateCrudeTrailingLevels(
        'SELL', 7169, 7200, 7200, 7109, 7200, 7138, null, false, 2
    );
    assert.deepEqual(sellAtBreakeven, { stopLoss: 7167, target: 7109, trailingActive: true });

    const sellWithAtr = calculateCrudeTrailingLevels(
        'SELL', 7169, 7200, sellAtBreakeven.stopLoss, sellAtBreakeven.target, 7200, 7130, 10, true, 2
    );
    assert.deepEqual(sellWithAtr, { stopLoss: 7150, target: 7109, trailingActive: true });
    assert.deepEqual(calculateCrudeTrailingLevels(
        'SELL', 7169, 7200, sellWithAtr.stopLoss, sellWithAtr.target, 7200, 7135, 12, true, 2
    ), { stopLoss: 7150, target: 7109, trailingActive: true });
});

test('extends crude targets by ten points in the favorable direction after ATR stop moves', () => {
    assert.equal(extendCrudeTargetAfterAtrStop('BUY', 7627), 7637);
    assert.equal(extendCrudeTargetAfterAtrStop('SELL', 7109), 7099);
});

test('uses only completed five-minute candles for Crude trailing', () => {
    const now = Date.parse('2026-12-21T12:06:00Z');
    assert.deepEqual(getCompletedCrudeFiveMinuteCandles([
        { time: '2026-12-21T17:25:00', inth: '7600', intl: '7580', intc: '7590' },
        { time: '21-DEC-2026 17:30:00', inth: '7620', intl: '7590', intc: '7610' },
        { time: '21-DEC-2026 17:35:00', inth: '7630', intl: '7600', intc: '7620' }
    ], '2026-12-21', now).map(candle => candle.high), [7600, 7620]);
});

test('confirms breakouts only when the crossed five-minute candle closes outside the reference range', () => {
    const candleStartTime = Date.parse('2026-12-21T12:00:00Z');
    const now = Date.parse('2026-12-21T12:05:00Z');
    const candles = [
        { time: '2026-12-21T17:30:00', inth: '7240', intl: '7200', intc: '7231' }
    ];

    assert.equal(getCrudeBreakoutConfirmation(
        candles, '2026-12-21', now, candleStartTime, 'BUY', 7230, 7190
    )?.confirmed, true);
    assert.deepEqual(getCrudeBreakoutConfirmation(
        candles, '2026-12-21', now, candleStartTime, 'BUY', 7230, 7190
    )?.candle, { time: candleStartTime, high: 7240, low: 7200, close: 7231 });
    assert.equal(getCrudeBreakoutConfirmation(
        [{ ...candles[0], intc: '7230' }], '2026-12-21', now, candleStartTime, 'BUY', 7230, 7190
    )?.confirmed, false);
    assert.equal(getCrudeBreakoutConfirmation(
        [{ ...candles[0], intc: '7189' }], '2026-12-21', now, candleStartTime, 'SELL', 7230, 7190
    )?.confirmed, true);
    assert.equal(getCrudeBreakoutConfirmation(
        candles, '2026-12-21', now - 1, candleStartTime, 'BUY', 7230, 7190
    ), null);
});

test('calculates the standard Wilder-smoothed Crude ATR from completed five-minute bars', () => {
    const candles = [
        { time: 0, high: 10, low: 0, close: 5 },
        { time: 1, high: 20, low: 10, close: 15 },
        { time: 2, high: 30, low: 20, close: 25 }
    ];
    assert.equal(calculateCrudeAtr(candles, 1, 2), 12.5);
    assert.equal(calculateCrudeAtr(candles, 2, 2), 13.75);
});

test('rounds direction-aware Crude LMT prices to exchange ticks', () => {
    assert.equal(offsetCrudeLimitPrice(7200, 1, 0.5, 'B'), 7201);
    assert.equal(offsetCrudeLimitPrice(7200, 1, 0.5, 'S'), 7199);
    assert.equal(roundCrudePriceToTick(7200.24, 0.5), 7200);
});

test('allows at most one BUY and one SELL trade per day and classifies broker fills', () => {
    assert.equal(canInitiateCrudeTrade('BUY', false, false, 'READY'), true);
    assert.equal(canInitiateCrudeTrade('SELL', false, false, 'READY'), true);
    assert.equal(canInitiateCrudeTrade('BUY', true, false, 'READY'), false);
    assert.equal(canInitiateCrudeTrade('SELL', true, false, 'READY'), true);
    assert.equal(canInitiateCrudeTrade('BUY', false, true, 'READY'), true);
    assert.equal(canInitiateCrudeTrade('SELL', false, true, 'READY'), false);
    assert.equal(canInitiateCrudeTrade('SELL', false, false, 'ACTIVE'), false);
    assert.equal(classifyCrudeEntryFill(100, 40, 'PARTIAL'), 'PARTIAL');
    assert.equal(classifyCrudeEntryFill(100, 100, 'COMPLETE'), 'FILLED');
    assert.equal(classifyCrudeEntryFill(100, 0, 'REJECTED'), 'REJECTED');
});
