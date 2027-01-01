import { summarizeTradeBookFills, type TradeBookFill } from './tradebook.reconcile';
import { calculateIronCondorRisk, type IronCondorLeg } from './iron-condor.math';

export interface ExecutionOrder {
    tag: string;
    symbol: string;
    side: 'BUY' | 'SELL';
    quantity: number;
    status: 'INTENT' | 'UNKNOWN' | 'ACCEPTED' | 'COMPLETE' | 'PARTIAL' | 'CANCELLED' | 'REJECTED';
    orderId?: string;
    filledQuantity: number;
    averagePrice: number;
}

export interface IronCondorExecutionBroker {
    getMarketableLimitPrice(exchange: string, token: string, side: 'B' | 'S', offset: number): Promise<{ price: number }>;
    placeOrder(params: Record<string, string>): Promise<any>;
    cancelOrder(orderId: string): Promise<unknown>;
    getOrderBookStrict(): Promise<any[]>;
    getTradeBook(): Promise<TradeBookFill[]>;
    getBasketMargin(params: Record<string, unknown>): Promise<any>;
    getLimits(): Promise<any>;
    getPositionsStrict(): Promise<any[]>;
}

const FINAL_STATUSES = new Set(['COMPLETE', 'COMPLETED', 'REJECTED', 'CANCELLED', 'CANCELED']);
const OPEN_STATUSES = new Set(['OPEN', 'PENDING', 'TRIGGER_PENDING', 'PARTIAL', 'PARTIALLY_FILLED']);

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class IronCondorExecutionError extends Error {
    constructor(message: string, readonly orders: ExecutionOrder[], readonly unresolved: boolean) {
        super(message);
        this.name = 'IronCondorExecutionError';
    }
}

export async function executeIronCondorLiveEntry(
    legs: readonly IronCondorLeg[],
    broker: IronCondorExecutionBroker,
    onOrders: (orders: ExecutionOrder[]) => Promise<void>,
    options: { tagPrefix: string; maxAcceptableLoss: number; transactionCosts: number; pollAttempts?: number; pollIntervalMs?: number }
): Promise<{ orders: ExecutionOrder[]; fills: number[]; averagePrices: number[] }> {
    if (legs.length !== 4) throw new Error('Exactly four validated contracts are required for live entry');
    const longLegs = legs.map((leg, index) => ({ leg, index })).filter(item => item.leg.side === 'BUY');
    const shortLegs = legs.map((leg, index) => ({ leg, index })).filter(item => item.leg.side === 'SELL');
    if (longLegs.length !== 2 || shortLegs.length !== 2 || legs.some(leg => leg.quantity <= 0)) {
        throw new Error('Live entry requires two protective buys and two quantity-matched short legs');
    }

    await validateMargin(legs, broker);
    const orders: ExecutionOrder[] = [];
    const fills = [0, 0, 0, 0];
    const averagePrices = [0, 0, 0, 0];
    const pollAttempts = options.pollAttempts ?? 5;
    const pollIntervalMs = options.pollIntervalMs ?? 1000;

    try {
        for (const { leg, index } of longLegs) {
            let result: { quantity: number; averagePrice: number };
            try {
                result = await submitAndReconcile(
                    leg, leg.side, leg.quantity, `${options.tagPrefix}-W-${index}`,
                    broker, orders, onOrders, pollAttempts, pollIntervalMs
                );
            } catch (error) {
                if (error instanceof IronCondorExecutionError && error.unresolved) throw error;
                await flattenLongWings(longLegs, fills, options.tagPrefix, broker, orders, onOrders, pollAttempts, pollIntervalMs);
                throw error;
            }
            fills[index] = result.quantity;
            averagePrices[index] = result.averagePrice;
            if (result.quantity !== leg.quantity) {
                await flattenLongWings(longLegs, fills, options.tagPrefix, broker, orders, onOrders, pollAttempts, pollIntervalMs);
                throw new Error(`Protective wing ${leg.symbol} did not fill its full required quantity; no short order was sent`);
            }
        }

        for (const { leg, index } of shortLegs) {
            let result: { quantity: number; averagePrice: number };
            try {
                result = await submitAndReconcile(
                    leg, leg.side, leg.quantity, `${options.tagPrefix}-S-${index}`,
                    broker, orders, onOrders, pollAttempts, pollIntervalMs
                );
            } catch (error) {
                if (error instanceof IronCondorExecutionError && error.unresolved) throw error;
                await flattenShortsAndWings(shortLegs, longLegs, fills, options.tagPrefix, broker, orders, onOrders, pollAttempts, pollIntervalMs);
                throw error;
            }
            fills[index] = result.quantity;
            averagePrices[index] = result.averagePrice;
            if (result.quantity !== leg.quantity) {
                await flattenShortsAndWings(shortLegs, longLegs, fills, options.tagPrefix, broker, orders, onOrders, pollAttempts, pollIntervalMs);
                throw new Error(`Short leg ${leg.symbol} did not fill completely; the partial position was flattened`);
            }
        }

        const filledLegs = legs.map((leg, index) => ({ ...leg, entryPrice: averagePrices[index] || leg.entryPrice }));
        const filledRisk = calculateIronCondorRisk(filledLegs, options.transactionCosts);
        if (filledRisk.credit <= 0 || filledRisk.maxLoss > options.maxAcceptableLoss) {
            await flattenShortsAndWings(
                shortLegs, longLegs, fills, options.tagPrefix, broker, orders, onOrders, pollAttempts, pollIntervalMs
            );
            throw new Error(`Actual fill prices produce maximum theoretical loss ₹${filledRisk.maxLoss.toFixed(2)}, above the configured limit`);
        }
        await confirmBrokerPositions(legs, broker, pollAttempts, pollIntervalMs);
        return { orders, fills, averagePrices };
    } catch (error) {
        if (error instanceof IronCondorExecutionError) throw error;
        throw new IronCondorExecutionError(
            error instanceof Error ? error.message : String(error),
            orders,
            orders.some(order => order.status === 'UNKNOWN' || order.status === 'ACCEPTED')
        );
    }
}

export async function closeIronCondorLivePosition(
    legs: readonly IronCondorLeg[],
    broker: IronCondorExecutionBroker,
    onOrders: (orders: ExecutionOrder[]) => Promise<void>,
    options: { tagPrefix: string; existingOrders?: ExecutionOrder[]; pollAttempts?: number; pollIntervalMs?: number }
): Promise<ExecutionOrder[]> {
    const orders = [...(options.existingOrders || [])];
    const pollAttempts = options.pollAttempts ?? 5;
    const pollIntervalMs = options.pollIntervalMs ?? 1000;
    const shorts = legs.map((leg, index) => ({ leg, index })).filter(item => item.leg.side === 'SELL' && item.leg.quantity > 0);
    const longs = legs.map((leg, index) => ({ leg, index })).filter(item => item.leg.side === 'BUY' && item.leg.quantity > 0);

    for (const { leg, index } of shorts) {
        const result = await submitAndReconcile(
            leg, 'BUY', leg.quantity, `${options.tagPrefix}-XS-${index}`, broker, orders, onOrders, pollAttempts, pollIntervalMs
        );
        if (result.quantity !== leg.quantity) {
            throw new IronCondorExecutionError(`Short close is incomplete for ${leg.symbol}; protective wings remain open`, orders, true);
        }
    }
    await confirmBrokerPositionQuantities(legs, broker, legs.map(leg => leg.side === 'BUY' ? leg.quantity : 0), pollAttempts, pollIntervalMs);

    for (const { leg, index } of longs) {
        const result = await submitAndReconcile(
            leg, 'SELL', leg.quantity, `${options.tagPrefix}-XL-${index}`, broker, orders, onOrders, pollAttempts, pollIntervalMs
        );
        if (result.quantity !== leg.quantity) {
            throw new IronCondorExecutionError(`Protective wing close is incomplete for ${leg.symbol}`, orders, true);
        }
    }
    await confirmBrokerPositionQuantities(legs, broker, [0, 0, 0, 0], pollAttempts, pollIntervalMs);
    return orders;
}

async function validateMargin(legs: readonly IronCondorLeg[], broker: IronCondorExecutionBroker): Promise<void> {
    const basket = legs.map(leg => ({
        exch: 'NFO',
        tsym: leg.symbol,
        qty: String(leg.quantity),
        prc: leg.ltp.toFixed(2),
        prd: 'M',
        trantype: leg.side === 'BUY' ? 'B' : 'S',
        prctyp: 'LMT'
    }));
    const [margin, limits] = await Promise.all([
        broker.getBasketMargin({ ...basket[0], basketlists: basket.slice(1) }),
        broker.getLimits()
    ]);
    if (margin?.stat !== 'Ok' || limits?.stat !== 'Ok') {
        throw new Error(`Broker margin validation failed: ${margin?.emsg || limits?.emsg || 'no confirmed margin response'}`);
    }
    const required = Number(margin.basket_margin || margin.margin_used);
    const available = Number(limits.cash || 0) + Number(limits.payin || 0)
        + Number(limits.collateral || limits.collat || 0);
    if (!Number.isFinite(required) || required <= 0 || !Number.isFinite(available) || available < required) {
        throw new Error(`Insufficient or invalid broker margin; required ₹${required}, available ₹${available}`);
    }
}

async function submitAndReconcile(
    leg: IronCondorLeg,
    side: 'BUY' | 'SELL',
    quantity: number,
    tag: string,
    broker: IronCondorExecutionBroker,
    orders: ExecutionOrder[],
    onOrders: (orders: ExecutionOrder[]) => Promise<void>,
    pollAttempts: number,
    pollIntervalMs: number
): Promise<{ quantity: number; averagePrice: number }> {
    const order: ExecutionOrder = {
        tag,
        symbol: leg.symbol,
        side,
        quantity,
        status: 'INTENT',
        filledQuantity: 0,
        averagePrice: 0
    };
    orders.push(order);
    await onOrders([...orders]);

    const existing = (await broker.getOrderBookStrict()).find(row => String(row.remarks || '') === tag);
    if (existing?.norenordno) {
        order.orderId = String(existing.norenordno);
        order.status = FINAL_STATUSES.has(String(existing.status || '').toUpperCase()) ? 'COMPLETE' : 'ACCEPTED';
        await onOrders([...orders]);
    } else {
        const quote = await broker.getMarketableLimitPrice('NFO', leg.token, side === 'BUY' ? 'B' : 'S', 0.2);
        order.status = 'UNKNOWN';
        await onOrders([...orders]);
        let acknowledgement: any;
        try {
            acknowledgement = await broker.placeOrder({
                exchange: 'NFO',
                tradingsymbol: leg.symbol,
                quantity: String(quantity),
                discloseqty: '0',
                price: quote.price.toFixed(2),
                product_type: 'M',
                buy_or_sell: side === 'BUY' ? 'B' : 'S',
                price_type: 'LMT',
                retention: 'DAY',
                remarks: tag
            });
        } catch (error) {
            throw new IronCondorExecutionError(
                `Order outcome is unknown for ${leg.symbol}; no duplicate was submitted`,
                orders,
                true
            );
        }
        if (acknowledgement?.stat !== 'Ok') {
            order.status = 'REJECTED';
            await onOrders([...orders]);
            throw new Error(`Broker rejected ${side} ${leg.symbol}: ${acknowledgement?.emsg || 'no order acknowledgement'}`);
        }
        if (!acknowledgement.norenordno) {
            throw new IronCondorExecutionError(`Broker accepted ${leg.symbol} without an order ID; reconciliation is required`, orders, true);
        }
        order.orderId = String(acknowledgement.norenordno);
        order.status = 'ACCEPTED';
        await onOrders([...orders]);
    }

    let orderStatus = '';
    for (let attempt = 0; attempt < pollAttempts; attempt += 1) {
        const [orderbook, fills] = await Promise.all([broker.getOrderBookStrict(), broker.getTradeBook()]);
        const brokerOrder = orderbook.find(row => String(row.norenordno) === order.orderId);
        if (!brokerOrder) {
            throw new IronCondorExecutionError(`Order ${order.orderId} is missing from broker OrderBook`, orders, true);
        }
        orderStatus = String(brokerOrder.status || '').toUpperCase();
        const summary = summarizeTradeBookFills(fills.filter(row => String(row.norenordno || '') === order.orderId));
        order.filledQuantity = Math.min(quantity, summary.quantity);
        order.averagePrice = summary.averagePrice;
        if (order.filledQuantity >= quantity) {
            order.status = 'COMPLETE';
            await onOrders([...orders]);
            return { quantity: order.filledQuantity, averagePrice: order.averagePrice };
        }
        if (FINAL_STATUSES.has(orderStatus)) break;
        if (attempt + 1 < pollAttempts) await wait(pollIntervalMs);
    }

    if (OPEN_STATUSES.has(orderStatus)) {
        await broker.cancelOrder(order.orderId!);
        await wait(pollIntervalMs);
    } else if (!FINAL_STATUSES.has(orderStatus)) {
        throw new IronCondorExecutionError(`Order ${order.orderId} has unresolved broker status ${orderStatus || '(missing)'}`, orders, true);
    }
    const [finalOrderbook, finalFills] = await Promise.all([broker.getOrderBookStrict(), broker.getTradeBook()]);
    const finalOrder = finalOrderbook.find(row => String(row.norenordno) === order.orderId);
    if (!finalOrder) throw new IronCondorExecutionError(`Order ${order.orderId} disappeared during reconciliation`, orders, true);
    const finalStatus = String(finalOrder.status || '').toUpperCase();
    if (OPEN_STATUSES.has(finalStatus)) {
        throw new IronCondorExecutionError(`Unfilled remainder of ${order.orderId} could not be confirmed cancelled`, orders, true);
    }
    const finalSummary = summarizeTradeBookFills(finalFills.filter(row => String(row.norenordno || '') === order.orderId));
    order.filledQuantity = Math.min(quantity, finalSummary.quantity);
    order.averagePrice = finalSummary.averagePrice;
    order.status = order.filledQuantity > 0 ? 'PARTIAL' : finalStatus === 'REJECTED' ? 'REJECTED' : 'CANCELLED';
    await onOrders([...orders]);
    return { quantity: order.filledQuantity, averagePrice: order.averagePrice };
}

async function flattenLongWings(
    longLegs: readonly { leg: IronCondorLeg; index: number }[],
    fills: number[],
    tagPrefix: string,
    broker: IronCondorExecutionBroker,
    orders: ExecutionOrder[],
    onOrders: (orders: ExecutionOrder[]) => Promise<void>,
    pollAttempts: number,
    pollIntervalMs: number
): Promise<void> {
    for (const { leg, index } of longLegs) {
        if (fills[index] <= 0) continue;
        const result = await submitAndReconcile(
            leg, 'SELL', fills[index], `${tagPrefix}-FW-${index}`, broker, orders, onOrders, pollAttempts, pollIntervalMs
        );
        if (result.quantity !== fills[index]) {
            throw new IronCondorExecutionError(`Protective wing rollback is incomplete for ${leg.symbol}`, orders, true);
        }
        fills[index] = 0;
    }
}

async function flattenShortsAndWings(
    shortLegs: readonly { leg: IronCondorLeg; index: number }[],
    longLegs: readonly { leg: IronCondorLeg; index: number }[],
    fills: number[],
    tagPrefix: string,
    broker: IronCondorExecutionBroker,
    orders: ExecutionOrder[],
    onOrders: (orders: ExecutionOrder[]) => Promise<void>,
    pollAttempts: number,
    pollIntervalMs: number
): Promise<void> {
    for (const { leg, index } of shortLegs) {
        if (fills[index] <= 0) continue;
        const result = await submitAndReconcile(
            leg, 'BUY', fills[index], `${tagPrefix}-FS-${index}`, broker, orders, onOrders, pollAttempts, pollIntervalMs
        );
        if (result.quantity !== fills[index]) {
            throw new IronCondorExecutionError(`Short leg rollback is incomplete for ${leg.symbol}; protective wings remain open`, orders, true);
        }
        fills[index] = 0;
    }
    await flattenLongWings(longLegs, fills, tagPrefix, broker, orders, onOrders, pollAttempts, pollIntervalMs);
}

async function confirmBrokerPositions(
    legs: readonly IronCondorLeg[],
    broker: IronCondorExecutionBroker,
    attempts: number,
    intervalMs: number
): Promise<void> {
    await confirmBrokerPositionQuantities(legs, broker, legs.map(leg => leg.quantity * (leg.side === 'BUY' ? 1 : -1)), attempts, intervalMs);
}

async function confirmBrokerPositionQuantities(
    legs: readonly IronCondorLeg[],
    broker: IronCondorExecutionBroker,
    expectedQuantities: number[],
    attempts: number,
    intervalMs: number
): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        const positions = await broker.getPositionsStrict();
        const matches = legs.every((leg, index) => {
            const position = positions.find(row => String(row.tsym || '') === leg.symbol);
            const actualQuantity = position ? Number(position.netqty) : 0;
            const expected = expectedQuantities[index];
            return Number.isFinite(actualQuantity) && actualQuantity === expected;
        });
        if (matches) return;
        if (attempt + 1 < attempts) await wait(intervalMs);
    }
    throw new IronCondorExecutionError('Broker PositionBook does not confirm the requested four-leg quantities', [], true);
}
