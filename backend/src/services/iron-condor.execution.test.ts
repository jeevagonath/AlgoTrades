import assert from 'node:assert/strict';
import {
    closeIronCondorLivePosition,
    executeIronCondorLiveEntry,
    IronCondorExecutionError,
    type IronCondorExecutionBroker
} from './iron-condor.execution';
import type { IronCondorLeg } from './iron-condor.math';

class MockBroker implements IronCondorExecutionBroker {
    orders: Record<string, any>[] = [];
    trades: Record<string, any>[] = [];
    positions = new Map<string, number>();
    submittedSides: string[] = [];
    rejectSide: string | null = null;
    throwSide: string | null = null;
    partialTag: string | null = null;
    availableMargin = 50_000;

    async getMarketableLimitPrice(_exchange: string, token: string) {
        return { price: token === '1' || token === '3' ? 5 : 30 };
    }
    async getBasketMargin() { return { stat: 'Ok', basket_margin: 1000 }; }
    async getLimits() { return { stat: 'Ok', cash: this.availableMargin }; }
    async getOrderBookStrict() { return this.orders; }
    async getTradeBook() { return this.trades; }
    async getPositionsStrict() {
        return Array.from(this.positions.entries()).map(([tsym, netqty]) => ({ tsym, netqty }));
    }
    async cancelOrder(orderId: string) {
        const order = this.orders.find(item => item.norenordno === orderId);
        if (order) order.status = 'CANCELLED';
        return { stat: 'Ok' };
    }
    async placeOrder(params: Record<string, string>) {
        this.submittedSides.push(`${params.buy_or_sell}:${params.remarks}`);
        if (this.throwSide === params.buy_or_sell && params.tradingsymbol.includes('SHORT')) {
            throw new Error('test network timeout');
        }
        if (this.rejectSide === params.buy_or_sell && params.tradingsymbol.includes('SHORT')) {
            return { stat: 'Not_Ok', emsg: 'rejected test order' };
        }

        const quantity = Number(params.quantity);
        const fillPrice = params.tradingsymbol.endsWith('WING') ? 5 : 30;
        const isPartial = params.remarks === this.partialTag;
        const filled = isPartial ? Math.floor(quantity / 2) : quantity;
        const orderId = String(this.orders.length + 1);
        const order = {
            norenordno: orderId,
            remarks: params.remarks,
            status: isPartial ? 'PARTIAL' : 'COMPLETE'
        };
        this.orders.push(order);
        if (filled > 0) {
            this.trades.push({ norenordno: orderId, flqty: filled, flprc: fillPrice });
            const signed = params.buy_or_sell === 'B' ? filled : -filled;
            this.positions.set(params.tradingsymbol, (this.positions.get(params.tradingsymbol) || 0) + signed);
        }
        return { stat: 'Ok', norenordno: orderId };
    }
}

const legs: IronCondorLeg[] = [
    { symbol: 'CE-WING', token: '1', expiry: '08-JAN-2026', strike: 22_100, type: 'CE', lotSize: 2, ltp: 5, iv: 0.2, delta: 0.05, gamma: 0.001, theta: -1, vega: 0.2, receivedAt: Date.now(), side: 'BUY', quantity: 2, entryPrice: 5 },
    { symbol: 'CE-SHORT', token: '2', expiry: '08-JAN-2026', strike: 22_000, type: 'CE', lotSize: 2, ltp: 30, iv: 0.2, delta: 0.155, gamma: 0.001, theta: -1, vega: 0.2, receivedAt: Date.now(), side: 'SELL', quantity: 2, entryPrice: 30 },
    { symbol: 'PE-WING', token: '3', expiry: '08-JAN-2026', strike: 20_900, type: 'PE', lotSize: 2, ltp: 5, iv: 0.2, delta: -0.05, gamma: 0.001, theta: -1, vega: 0.2, receivedAt: Date.now(), side: 'BUY', quantity: 2, entryPrice: 5 },
    { symbol: 'PE-SHORT', token: '4', expiry: '08-JAN-2026', strike: 21_000, type: 'PE', lotSize: 2, ltp: 30, iv: 0.2, delta: -0.155, gamma: 0.001, theta: -1, vega: 0.2, receivedAt: Date.now(), side: 'SELL', quantity: 2, entryPrice: 30 }
];

const options = {
    tagPrefix: 'IC-TEST',
    maxAcceptableLoss: 2_000,
    transactionCosts: 20,
    pollAttempts: 1,
    pollIntervalMs: 0
};

async function runTests() {
    const savedOrderCounts: number[] = [];
    const successBroker = new MockBroker();
    const success = await executeIronCondorLiveEntry(
        legs,
        successBroker,
        async orders => { savedOrderCounts.push(orders.length); },
        options
    );
    assert.deepEqual(success.fills, [2, 2, 2, 2]);
    assert.deepEqual(successBroker.submittedSides.map(value => value.split(':')[0]), ['B', 'B', 'S', 'S']);
    assert.deepEqual(successBroker.positions.get('CE-WING'), 2);
    assert.deepEqual(successBroker.positions.get('PE-SHORT'), -2);
    assert.ok(savedOrderCounts.length > 4);

    const partialWingBroker = new MockBroker();
    partialWingBroker.partialTag = 'IC-TEST-W-0';
    await assert.rejects(() => executeIronCondorLiveEntry(legs, partialWingBroker, async () => {}, options), /Protective wing/);
    assert.ok(partialWingBroker.submittedSides.every(value => !value.includes('-S-')));
    assert.equal(Array.from(partialWingBroker.positions.values()).reduce((sum, qty) => sum + Math.abs(qty), 0), 0);

    const rejectedShortBroker = new MockBroker();
    rejectedShortBroker.rejectSide = 'S';
    await assert.rejects(() => executeIronCondorLiveEntry(legs, rejectedShortBroker, async () => {}, options), /rejected test order/);
    assert.ok(rejectedShortBroker.submittedSides.every(value => !value.includes('-S-3')));
    assert.equal(Array.from(rejectedShortBroker.positions.values()).reduce((sum, qty) => sum + Math.abs(qty), 0), 0);

    const partialShortBroker = new MockBroker();
    partialShortBroker.partialTag = 'IC-TEST-S-1';
    await assert.rejects(() => executeIronCondorLiveEntry(legs, partialShortBroker, async () => {}, options), /did not fill completely/);
    assert.ok(partialShortBroker.submittedSides.every(value => !value.includes('-S-3')));
    assert.equal(Array.from(partialShortBroker.positions.values()).reduce((sum, qty) => sum + Math.abs(qty), 0), 0);

    const unknownBroker = new MockBroker();
    unknownBroker.throwSide = 'S';
    await assert.rejects(
        () => executeIronCondorLiveEntry(legs, unknownBroker, async () => {}, options),
        error => error instanceof IronCondorExecutionError && error.unresolved
    );
    assert.deepEqual(unknownBroker.positions.get('CE-WING'), 2);
    assert.deepEqual(unknownBroker.positions.get('PE-WING'), 2);
    assert.ok(unknownBroker.submittedSides.every(value => !value.includes('-S-3')));

    const exitBroker = new MockBroker();
    for (const [index, leg] of legs.entries()) {
        exitBroker.positions.set(leg.symbol, leg.quantity * (leg.side === 'BUY' ? 1 : -1));
    }
    await closeIronCondorLivePosition(legs, exitBroker, async () => {}, {
        tagPrefix: 'IC-EXIT',
        pollAttempts: 1,
        pollIntervalMs: 0
    });
    assert.deepEqual(exitBroker.submittedSides.map(value => value.split(':')[0]), ['B', 'B', 'S', 'S']);
    assert.equal(Array.from(exitBroker.positions.values()).reduce((sum, qty) => sum + Math.abs(qty), 0), 0);

    const marginBroker = new MockBroker();
    marginBroker.availableMargin = 1;
    await assert.rejects(() => executeIronCondorLiveEntry(legs, marginBroker, async () => {}, options), /Insufficient/);
    assert.equal(marginBroker.submittedSides.length, 0);

    console.log('Iron Condor execution tests passed');
}

void runTests();
