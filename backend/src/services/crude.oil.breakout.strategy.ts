import { getDirectionalLimitPrice, roundPriceToTick } from './order.pricing';

export type CrudeInstrument = 'CRUDEOIL' | 'CRUDEOILM';
export type BreakoutDirection = 'BUY' | 'SELL';

export interface CrudeContract {
    token?: string;
    tsym?: string;
    exch?: string;
    exd?: string;
    ls?: string | number;
    instname?: string;
}

export interface CrudeCandle {
    time?: string;
    ssboe?: string | number;
    into?: string | number;
    inth?: string | number;
    intl?: string | number;
    intc?: string | number;
}

const MONTHS: Record<string, number> = {
    JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
    JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
};

function parseExchangeDate(value: string): string | null {
    const text = value.trim().toUpperCase();
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (iso) {
        const date = new Date(`${text}T00:00:00Z`);
        return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text ? null : text;
    }

    const named = /^(\d{1,2})[- ]([A-Z]{3})[- ](\d{2}|\d{4})$/.exec(text);
    if (named && MONTHS[named[2]] !== undefined) {
        const year = Number(named[3].length === 2 ? `20${named[3]}` : named[3]);
        const date = new Date(Date.UTC(year, MONTHS[named[2]], Number(named[1])));
        if (date.getUTCDate() !== Number(named[1])) return null;
        return date.toISOString().slice(0, 10);
    }

    const numeric = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(text);
    if (numeric) {
        const date = new Date(Date.UTC(Number(numeric[3]), Number(numeric[2]) - 1, Number(numeric[1])));
        if (date.getUTCDate() !== Number(numeric[1])) return null;
        return date.toISOString().slice(0, 10);
    }
    return null;
}

export function getContractExpiry(contract: CrudeContract): string | null {
    if (contract.exd) {
        const expiry = parseExchangeDate(contract.exd);
        if (expiry) return expiry;
    }

    const symbol = String(contract.tsym || '').toUpperCase().replace(/\s+/g, '');
    const match = /(\d{1,2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{2}|\d{4})(?:FUT)?$/.exec(symbol);
    if (!match) return null;
    return parseExchangeDate(`${match[1]}-${match[2]}-${match[3]}`);
}

export function selectCrudeContract<T extends CrudeContract>(
    contracts: readonly T[],
    instrument: CrudeInstrument,
    tradeDate: string
): T {
    const candidates = contracts
        .filter(contract => {
            const symbol = String(contract.tsym || '').toUpperCase().replace(/\s+/g, '');
            const followingCharacter = symbol.slice(instrument.length, instrument.length + 1);
            const exchange = String(contract.exch || 'MCX').toUpperCase();
            const instrumentType = String(contract.instname || '').toUpperCase();
            const expiry = getContractExpiry(contract);
            return exchange === 'MCX'
                && symbol.startsWith(instrument)
                && !/^[A-Z]$/.test(followingCharacter)
                && (symbol.includes('FUT') || instrumentType.startsWith('FUT') || !instrumentType)
                && Boolean(contract.token)
                && Boolean(expiry && expiry > tradeDate);
        })
        .sort((left, right) => String(getContractExpiry(left)).localeCompare(String(getContractExpiry(right))));

    if (!candidates.length) {
        throw new Error(`Shoonya returned no unexpired ${instrument} futures contract with a verifiable expiry`);
    }
    return candidates[0];
}

function parseCandleDateTime(value: string, tradeDate: string): { date: string; hour: number; minute: number } | null {
    const text = value.trim().toUpperCase();
    const dateTime = /^(\d{1,2})[- ]([A-Z]{3})[- ](\d{4})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
    if (dateTime && MONTHS[dateTime[2]] !== undefined) {
        const date = new Date(Date.UTC(Number(dateTime[3]), MONTHS[dateTime[2]], Number(dateTime[1])));
        return {
            date: date.toISOString().slice(0, 10),
            hour: Number(dateTime[4]),
            minute: Number(dateTime[5])
        };
    }

    const numeric = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
    if (numeric) {
        const date = new Date(Date.UTC(Number(numeric[3]), Number(numeric[2]) - 1, Number(numeric[1])));
        return {
            date: date.toISOString().slice(0, 10),
            hour: Number(numeric[4]),
            minute: Number(numeric[5])
        };
    }

    const epoch = Number(value);
    if (Number.isFinite(epoch) && epoch > 0) {
        const date = new Date(epoch * 1000);
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23'
        }).formatToParts(date);
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return {
            date: `${values.year}-${values.month}-${values.day}`,
            hour: Number(values.hour),
            minute: Number(values.minute)
        };
    }

    if (/^\d{1,2}:\d{2}$/.test(text)) {
        const [hour, minute] = text.split(':').map(Number);
        return { date: tradeDate, hour, minute };
    }
    return null;
}

export function calculateReferenceCandle(
    candles: readonly CrudeCandle[],
    tradeDate: string
): { high: number; low: number; range: number } {
    const candle = candles.find(item => {
        const time = String(item.time || item.ssboe || '');
        const parsed = parseCandleDateTime(time, tradeDate);
        return parsed?.date === tradeDate && parsed.hour === 17 && parsed.minute === 0;
    });
    if (!candle) throw new Error(`Confirmed 17:00–18:00 IST reference candle is unavailable for ${tradeDate}`);

    const high = Number(candle.inth);
    const low = Number(candle.intl);
    if (!Number.isFinite(high) || !Number.isFinite(low) || high <= low || low <= 0) {
        throw new Error('The 17:00–18:00 IST reference candle has invalid high/low values');
    }
    return { high, low, range: high - low };
}

export function calculateReferencePreview(
    candles: readonly CrudeCandle[],
    tradeDate: string
): { high: number; low: number; range: number } | null {
    const values = candles
        .filter(item => {
            const time = String(item.time || item.ssboe || '');
            const parsed = parseCandleDateTime(time, tradeDate);
            return parsed?.date === tradeDate && parsed.hour === 17;
        })
        .map(item => ({ high: Number(item.inth), low: Number(item.intl) }))
        .filter(item => Number.isFinite(item.high) && Number.isFinite(item.low) && item.low > 0 && item.high >= item.low);

    if (!values.length) return null;
    const high = Math.max(...values.map(item => item.high));
    const low = Math.min(...values.map(item => item.low));
    return { high, low, range: high - low };
}

export function getBreakoutDirection(
    previousPrice: number | null,
    currentPrice: number,
    referenceHigh: number,
    referenceLow: number
): BreakoutDirection | null {
    if (previousPrice === null || !Number.isFinite(previousPrice) || !Number.isFinite(currentPrice)) return null;
    if (previousPrice <= referenceHigh && currentPrice > referenceHigh) return 'BUY';
    if (previousPrice >= referenceLow && currentPrice < referenceLow) return 'SELL';
    return null;
}

export function calculateCrudeLevels(
    direction: BreakoutDirection,
    entryPrice: number,
    referenceRange: number,
    stopLossMultiplier: number,
    targetMultiplier: number
): { stopLoss: number; target: number } {
    if (![entryPrice, referenceRange, stopLossMultiplier, targetMultiplier].every(Number.isFinite)
        || entryPrice <= 0 || referenceRange <= 0 || stopLossMultiplier <= 0 || targetMultiplier <= 0) {
        throw new Error('Entry price, reference range, and risk multipliers must be positive finite numbers');
    }
    const stopDistance = referenceRange * stopLossMultiplier;
    const targetDistance = referenceRange * targetMultiplier;
    return direction === 'BUY'
        ? { stopLoss: entryPrice - stopDistance, target: entryPrice + targetDistance }
        : { stopLoss: entryPrice + stopDistance, target: entryPrice - targetDistance };
}

export function calculateEstimatedRisk(referenceRange: number, lotSize: number, lots: number): number {
    if (![referenceRange, lotSize, lots].every(Number.isFinite)
        || referenceRange <= 0 || lotSize <= 0 || lots <= 0) {
        throw new Error('Reference range, lot size, and lots must be positive finite numbers');
    }
    return referenceRange * lotSize * lots;
}

export function offsetCrudeLimitPrice(
    referencePrice: number,
    offset: number,
    tickSize: number,
    transactionType: 'B' | 'S'
): number {
    return getDirectionalLimitPrice(referencePrice, offset, tickSize, transactionType);
}

export function roundCrudePriceToTick(price: number, tickSize: number): number {
    return roundPriceToTick(price, tickSize);
}

export function calculateCrudePnl(
    direction: BreakoutDirection,
    entryPrice: number,
    currentPrice: number,
    quantity: number
): number {
    const sign = direction === 'BUY' ? 1 : -1;
    return (currentPrice - entryPrice) * quantity * sign;
}

export function isSquareOffTime(nowMinutes: number, squareOffTime: string): boolean {
    const [hour, minute] = squareOffTime.split(':').map(Number);
    return nowMinutes >= hour * 60 + minute;
}

export function canInitiateCrudeTrade(
    tradeInitiated: boolean,
    dayStatus: string,
    maximumTradesPerDay: number
): boolean {
    return !tradeInitiated && dayStatus === 'READY' && maximumTradesPerDay === 1;
}

export function classifyCrudeEntryFill(
    requestedQuantity: number,
    filledQuantity: number,
    brokerStatus: string
): 'PENDING' | 'PARTIAL' | 'FILLED' | 'REJECTED' {
    if (filledQuantity >= requestedQuantity) return 'FILLED';
    if (filledQuantity > 0) return 'PARTIAL';
    if (['REJECTED', 'CANCELLED', 'CANCELED'].includes(brokerStatus.toUpperCase())) return 'REJECTED';
    return 'PENDING';
}

export function getIstDateKey(date: Date): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

export function getIstMinutes(date: Date): number {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, Number(part.value)]));
    return values.hour * 60 + values.minute;
}
