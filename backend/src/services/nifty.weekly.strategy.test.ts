import test from 'node:test';
import assert from 'node:assert/strict';
import {
    calculateEntryDate,
    getNiftyExitReason,
    isWithinNiftyEntryWindow,
    orderNiftyEntryLegs,
    parseNseDate,
    selectCurrentWeeklyExpiry,
    selectMonthlyFuture,
    selectNearestStrike,
    updateNiftyExitConfirmation
} from './nifty.weekly.strategy';

test('calculates four trading sessions before a Tuesday weekly expiry', () => {
    assert.equal(calculateEntryDate('20-OCT-2026', [], 4), '2026-10-14');
});

test('skips NSE holidays as well as weekends when calculating entry day', () => {
    assert.equal(calculateEntryDate('20-OCT-2026', ['2026-10-16'], 4), '2026-10-13');
});

test('parses two and four digit years as UTC exchange dates', () => {
    assert.equal(parseNseDate('13-JAN-26').toISOString(), '2026-01-13T00:00:00.000Z');
    assert.equal(parseNseDate('13-JAN-2026').toISOString(), '2026-01-13T00:00:00.000Z');
});

test('selects the nearest unexpired weekly expiry from the configured database dates', () => {
    assert.equal(
        selectCurrentWeeklyExpiry(['05-JAN-2027', '29-DEC-2026', '22-DEC-2026'], '2026-12-24', 14 * 60),
        '29-DEC-2026'
    );
});

test('uses today expiry only before the configured expiry-day cutoff', () => {
    const expiries = ['29-DEC-2026', '05-JAN-2027'];
    assert.equal(selectCurrentWeeklyExpiry(expiries, '2026-12-29', 14 * 60 + 59), '29-DEC-2026');
    assert.equal(selectCurrentWeeklyExpiry(expiries, '2026-12-29', 15 * 60), '05-JAN-2027');
});

test('selects the nearest available PE strike from the exchange chain', () => {
    assert.equal(selectNearestStrike([25400, 25450, 25500], 25476), 25500);
    assert.equal(selectNearestStrike([25500, 25450], 25475), 25500);
});

test('orders both PE buys before the monthly futures buy', () => {
    const legs = [
        { role: 'MONTHLY_FUTURES' as const, symbol: 'NIFTY-FUT' },
        { role: 'ATM_PE' as const, symbol: 'NIFTY-ATM-PE' },
        { role: 'ADDITIONAL_PE' as const, symbol: 'NIFTY-PLUS-100-PE' }
    ];

    assert.deepEqual(
        orderNiftyEntryLegs(legs).map(leg => leg.role),
        ['ATM_PE', 'ADDITIONAL_PE', 'MONTHLY_FUTURES']
    );
    assert.deepEqual(legs.map(leg => leg.role), ['MONTHLY_FUTURES', 'ATM_PE', 'ADDITIONAL_PE']);
});

test('selects the current month futures contract and rolls forward after expiry', () => {
    const contracts = [
        { expiry: '24-DEC-2026', symbol: 'NIFTY26DECFUT' },
        { expiry: '28-JAN-2027', symbol: 'NIFTY27JANFUT' }
    ];
    assert.equal(
        selectMonthlyFuture(contracts, new Date('2026-12-10T09:30:00+05:30')).symbol,
        'NIFTY26DECFUT'
    );
    assert.equal(
        selectMonthlyFuture(contracts, new Date('2026-12-25T09:30:00+05:30')).symbol,
        'NIFTY27JANFUT'
    );
});

test('uses the Indian exchange date when selecting the current month contract', () => {
    const contracts = [
        { expiry: '24-DEC-2026', symbol: 'NIFTY26DECFUT' },
        { expiry: '28-JAN-2027', symbol: 'NIFTY27JANFUT' }
    ];
    assert.equal(
        selectMonthlyFuture(contracts, new Date('2026-12-31T20:00:00Z')).symbol,
        'NIFTY27JANFUT'
    );
});

test('allows NIFTY entry on the first poll from 09:25 through 09:30 IST', () => {
    assert.equal(isWithinNiftyEntryWindow(9 * 60 + 24), false);
    assert.equal(isWithinNiftyEntryWindow(9 * 60 + 25), true);
    assert.equal(isWithinNiftyEntryWindow(9 * 60 + 29), true);
    assert.equal(isWithinNiftyEntryWindow(9 * 60 + 30), true);
    assert.equal(isWithinNiftyEntryWindow(9 * 60 + 31), false);
});

test('uses unrealized P&L alone for profit target and stop loss', () => {
    assert.equal(getNiftyExitReason(5000, 5000, 2500), 'PROFIT_TARGET');
    assert.equal(getNiftyExitReason(-2500, 5000, 2500), 'STOP_LOSS');
    assert.equal(getNiftyExitReason(4999, 5000, 2500), null);
});

test('requires a target or stop threshold to remain crossed for ten seconds', () => {
    const first = updateNiftyExitConfirmation(5000, 5000, 2500, 1000, 10000, null);
    assert.equal(first.confirmedReason, null);
    assert.deepEqual(first.pending, { reason: 'PROFIT_TARGET', startedAt: 1000 });

    const spikeReverted = updateNiftyExitConfirmation(4999, 5000, 2500, 5000, 10000, first.pending);
    assert.equal(spikeReverted.pending, null);

    const sustained = updateNiftyExitConfirmation(5000, 5000, 2500, 11000, 10000, first.pending);
    assert.equal(sustained.confirmedReason, 'PROFIT_TARGET');
});

test('restarts the ten-second confirmation when the exit reason changes', () => {
    const pending = { reason: 'PROFIT_TARGET' as const, startedAt: 1000 };
    const result = updateNiftyExitConfirmation(-2500, 5000, 2500, 9000, 10000, pending);
    assert.deepEqual(result.pending, { reason: 'STOP_LOSS', startedAt: 9000 });
    assert.equal(result.confirmedReason, null);
});
