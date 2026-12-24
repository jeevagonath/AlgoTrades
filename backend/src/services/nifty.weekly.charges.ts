export interface ChargePosition {
    type: 'FUT' | 'PE';
    entryPrice: number;
    ltp: number;
    openedQuantity: number;
    exitedQuantity: number;
    exitPrice: number;
    entryOrderCount: number;
    exitOrderCount: number;
}

export interface PortfolioPnl {
    realizedPnl: number;
    unrealizedPnl: number;
    charges: number;
    netPnl: number;
}

const RATES = {
    brokeragePerOrder: 5,
    gst: 0.18,
    sebi: 0.000001,
    ipft: 0.01 / 10_000_000,
    options: { exchange: 0.0003553, stamp: 0.00003, stt: 0.0015 },
    futures: { exchange: 0.0000183, stamp: 0.00002, stt: 0.0005 }
} as const;

export function calculatePortfolioPnl(positions: readonly ChargePosition[]): PortfolioPnl {
    let realizedPnl = 0;
    let unrealizedPnl = 0;
    let charges = 0;

    for (const position of positions) {
        const closedQuantity = Math.min(position.openedQuantity, position.exitedQuantity);
        const openQuantity = Math.max(0, position.openedQuantity - closedQuantity);
        const exitPrice = closedQuantity > 0 ? position.exitPrice : position.entryPrice;
        const realized = (exitPrice - position.entryPrice) * closedQuantity;
        const unrealized = (position.ltp - position.entryPrice) * openQuantity;
        const entryTurnover = position.entryPrice * position.openedQuantity;
        const sellTurnover = position.exitPrice * closedQuantity + position.ltp * openQuantity;
        const rates = position.type === 'FUT' ? RATES.futures : RATES.options;
        const brokerage = RATES.brokeragePerOrder
            * (position.entryOrderCount + position.exitOrderCount + (openQuantity > 0 ? 1 : 0));
        const exchange = rates.exchange * (entryTurnover + sellTurnover);
        const sebi = RATES.sebi * (entryTurnover + sellTurnover);
        const ipft = RATES.ipft * (entryTurnover + sellTurnover);
        const gst = RATES.gst * (brokerage + exchange + sebi + ipft);
        const stamp = rates.stamp * entryTurnover;
        const stt = rates.stt * sellTurnover;

        realizedPnl += realized;
        unrealizedPnl += unrealized;
        charges += brokerage + exchange + sebi + ipft + gst + stamp + stt;
    }

    return {
        realizedPnl,
        unrealizedPnl,
        charges,
        netPnl: realizedPnl + unrealizedPnl
    };
}
