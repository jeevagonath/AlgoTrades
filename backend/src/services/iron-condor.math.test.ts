import assert from 'node:assert/strict';
import {
    blackScholesGreeks,
    blackScholesPrice,
    DEFAULT_IRON_CONDOR_CONFIG,
    calculateIronCondorRisk,
    calculatePositionGreeks,
    calculatePositionPnl,
    impliedVolatility,
    selectIronCondorLegs,
    simulateIronCondorStress,
    toGreekApiExpiry,
    validateGreekFreshness,
    validateGreekResponse,
    type IronCondorLeg,
    type OptionCandidate
} from './iron-condor.math';

const now = Date.parse('2026-01-01T04:00:00.000Z');
const expiry = '2026-01-08T10:00:00.000Z';

function makeCandidate(overrides: Partial<OptionCandidate>): OptionCandidate {
    return {
        symbol: `NIFTY-${overrides.type || 'CE'}-${overrides.strike || 100}`,
        token: String(overrides.strike || 100),
        expiry,
        strike: 100,
        type: 'CE',
        lotSize: 1,
        ltp: 10,
        iv: 0.2,
        delta: 0.155,
        gamma: 0.001,
        theta: -1,
        vega: 0.5,
        receivedAt: now,
        ...overrides
    };
}

function makeLeg(overrides: Partial<IronCondorLeg>): IronCondorLeg {
    return {
        ...makeCandidate({}),
        side: 'BUY',
        quantity: 1,
        entryPrice: 10,
        ...overrides
    };
}

const candidates = [
    makeCandidate({ type: 'CE', strike: 22_000, delta: 0.155, ltp: 100 }),
    makeCandidate({ type: 'CE', strike: 22_100, delta: 0.05, ltp: 30 }),
    makeCandidate({ type: 'PE', strike: 21_000, delta: -0.155, ltp: 100 }),
    makeCandidate({ type: 'PE', strike: 20_900, delta: -0.05, ltp: 30 })
];

const legs: IronCondorLeg[] = [
    makeLeg({ type: 'CE', strike: 22_100, side: 'BUY', quantity: 1, entryPrice: 30, delta: 0.05 }),
    makeLeg({ type: 'CE', strike: 22_000, side: 'SELL', quantity: 1, entryPrice: 100, delta: 0.155 }),
    makeLeg({ type: 'PE', strike: 20_900, side: 'BUY', quantity: 1, entryPrice: 30, delta: -0.05 }),
    makeLeg({ type: 'PE', strike: 21_000, side: 'SELL', quantity: 1, entryPrice: 100, delta: -0.155 })
];

const selected = selectIronCondorLegs(candidates, DEFAULT_IRON_CONDOR_CONFIG, now);
assert.deepEqual(selected.map(leg => [leg.type, leg.side, leg.strike]), [
    ['CE', 'BUY', 22_100],
    ['CE', 'SELL', 22_000],
    ['PE', 'BUY', 20_900],
    ['PE', 'SELL', 21_000]
]);

assert.deepEqual(calculatePositionGreeks(legs), { delta: 0, gamma: 0, theta: 0, vega: 0 });
assert.deepEqual(calculateIronCondorRisk(legs, 20), {
    credit: 140,
    maxProfit: 120,
    maxLoss: 0,
    callBreakeven: 22_140,
    putBreakeven: 20_860
});
assert.equal(calculatePositionPnl(legs, [40, 120, 25, 90]), -5);

const years = 7 / 365;
const callPrice = blackScholesPrice(22_000, 22_000, years, 0.06, 0.2, 'CE');
const recoveredIv = impliedVolatility(callPrice, 22_000, 22_000, years, 0.06, 'CE');
assert.ok(Math.abs(recoveredIv - 0.2) < 0.001);
assert.ok(blackScholesPrice(22_000, 22_000, 0, 0.06, 0.2, 'CE') === 0);
const callGreeks = blackScholesGreeks(22_000, 22_000, years, 0.06, 0.2, 'CE');
const putGreeks = blackScholesGreeks(22_000, 22_000, years, 0.06, 0.2, 'PE');
assert.ok(callGreeks.delta > 0 && callGreeks.delta < 1);
assert.ok(putGreeks.delta < 0 && putGreeks.delta > -1);
assert.ok(callGreeks.gamma > 0 && callGreeks.vega > 0 && Number.isFinite(callGreeks.theta));

const shocked = simulateIronCondorStress(legs, 21_500, years, 0.06, 'NIFTY_UP_200', 0.2, 0);
const vixShocked = simulateIronCondorStress(legs, 21_500, years, 0.06, 'VIX_UP_3', 0.2, 0, 0.5);
const originalValue = legs.reduce((total, leg) => total + (leg.side === 'BUY' ? 1 : -1) * leg.entryPrice, 0);
const linearDeltaEstimate = 0 * 200;
assert.ok(shocked.legPrices.some((price, index) => Math.abs(price - legs[index].entryPrice) > 0.01));
assert.notEqual(shocked.pnl, linearDeltaEstimate + originalValue);
assert.ok(Math.abs(vixShocked.volatility - 0.215) < 1e-12);

assert.deepEqual(validateGreekResponse({
    cal_delta: 0.12, cal_gamma: 0.001, cal_theta: -1.2, cal_vega: 0.8, cal_price: 10.1
}, 'CE', 10, 10.01, 0.2), {
    delta: 0.12, gamma: 0.001, theta: -1.2, vega: 0.8
});
assert.doesNotThrow(() => validateGreekResponse({
    cal_delta: 0.12, cal_gamma: 0.001, cal_theta: -1.2, cal_vega: 0.8, cal_price: 10.4
}, 'CE', 10, 10, 0.01, 9.9, 10.1));
assert.throws(() => validateGreekResponse({
    cal_delta: 0.12, cal_gamma: 0.001, cal_theta: -1.2, cal_vega: 0.8, cal_price: 12
}, 'CE', 10, 10, 0.01, 9, 11), /reference=10\.00.*Shoonya=12\.00.*bid=9\.00, ask=11\.00/);
assert.throws(() => validateGreekResponse({
    cal_delta: 'bad', cal_gamma: 0.001, cal_theta: -1, cal_vega: 0.8, cal_price: 10
}, 'CE', 10, 10, 0.2), /missing or invalid/);
assert.throws(() => validateGreekResponse({
    cal_delta: -0.12, cal_gamma: 0.001, cal_theta: -1, cal_vega: 0.8, cal_price: 10
}, 'CE', 10, 10, 0.2), /directionally invalid/);
assert.equal(toGreekApiExpiry('08-JAN-2026'), '08-JAN-2026');
assert.equal(toGreekApiExpiry('2026-01-08'), '08-JAN-2026');
assert.doesNotThrow(() => validateGreekFreshness('09:30:00 01-01-2026', now, 60_000));
assert.throws(() => validateGreekFreshness('09:20:00 01-01-2026', now, 60_000), /stale/);
assert.throws(() => selectIronCondorLegs(
    candidates.map(candidate => ({ ...candidate, receivedAt: now - 60_001 })),
    DEFAULT_IRON_CONDOR_CONFIG,
    now
), /No fresh CE option/);

console.log('Iron Condor math tests passed');
