export interface TradeBookFill {
    norenordno?: string;
    flqty?: string | number;
    flprc?: string | number;
}

export interface TradeFillSummary {
    quantity: number;
    averagePrice: number;
}

export function summarizeTradeBookFills(fills: TradeBookFill[]): TradeFillSummary {
    let quantity = 0;
    let pricedQuantity = 0;
    let weightedPrice = 0;

    for (const fill of fills) {
        const fillQuantity = Number(fill.flqty);
        if (!Number.isFinite(fillQuantity) || fillQuantity <= 0) continue;

        quantity += fillQuantity;

        const fillPrice = Number(fill.flprc);
        if (Number.isFinite(fillPrice) && fillPrice > 0) {
            pricedQuantity += fillQuantity;
            weightedPrice += fillQuantity * fillPrice;
        }
    }

    return {
        quantity,
        averagePrice: pricedQuantity > 0 ? weightedPrice / pricedQuantity : 0
    };
}
