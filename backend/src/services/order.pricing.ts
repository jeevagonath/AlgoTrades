export function getDirectionalLimitPrice(
    referencePrice: number,
    offset: number,
    tickSize: number,
    transactionType: 'B' | 'S'
): number {
    if (![referencePrice, offset, tickSize].every(Number.isFinite)
        || referencePrice <= 0 || offset < 0 || tickSize <= 0) {
        throw new Error('Reference price and tick size must be positive; offset cannot be negative');
    }
    const rawPrice = transactionType === 'B' ? referencePrice + offset : referencePrice - offset;
    if (rawPrice <= 0) throw new Error('Calculated limit price must be positive');
    const scaledPrice = rawPrice / tickSize;
    const ticks = transactionType === 'B'
        ? Math.ceil(scaledPrice - 1e-9)
        : Math.floor(scaledPrice + 1e-9);
    return Number((ticks * tickSize).toFixed(8));
}

export function roundPriceToTick(price: number, tickSize: number): number {
    if (![price, tickSize].every(Number.isFinite) || price <= 0 || tickSize <= 0) {
        throw new Error('Price and tick size must be positive finite numbers');
    }
    return Number((Math.round(price / tickSize) * tickSize).toFixed(8));
}
