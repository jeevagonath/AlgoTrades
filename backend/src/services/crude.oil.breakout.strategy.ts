import { getDirectionalLimitPrice, roundPriceToTick } from './order.pricing';

export type CrudeInstrument = 'CRUDEOIL' | 'CRUDEOILM';
export type BreakoutDirection = 'BUY' | 'SELL';
export const CRUDE_BREAKOUT_BUFFER = 1;
export const CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME = '21:00';
export const CRUDE_ATR_TARGET_EXTENSION_POINTS = 10;

export function extendCrudeTargetAfterAtrStop(
    direction: BreakoutDirection,
    target: number,
    points = CRUDE_ATR_TARGET_EXTENSION_POINTS
): number {
    if (!Number.isFinite(target) || target <= 0 || !Number.isFinite(points) || points <= 0) {
        throw new Error('Crude target and extension must be positive finite prices');
    }

    const extendedTarget = direction === 'BUY' ? target + points : target - points;
    if (extendedTarget <= 0) throw new Error('Crude target extension must remain positive');
    return extendedTarget;
}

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

export interface CrudeFiveMinuteCandle {
    time: number;
    high: number;
    low: number;
    close: number;
}

export interface CrudeBreakoutConfirmation {
    candle: CrudeFiveMinuteCandle;
    confirmed: boolean;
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
    const isoLocal = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?$/.exec(text);
    if (isoLocal) {
        return {
            date: `${isoLocal[1]}-${isoLocal[2]}-${isoLocal[3]}`,
            hour: Number(isoLocal[4]),
            minute: Number(isoLocal[5])
        };
    }

    if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
        const date = new Date(text);
        if (Number.isNaN(date.getTime())) return null;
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

export function getCompletedCrudeFiveMinuteCandles(
    candles: readonly CrudeCandle[],
    tradeDate: string,
    now: number
): CrudeFiveMinuteCandle[] {
    const values = new Map<number, CrudeFiveMinuteCandle>();
    for (const candle of candles) {
        const parsed = parseCandleDateTime(String(candle.time || candle.ssboe || ''), tradeDate);
        if (!parsed || parsed.date !== tradeDate || parsed.minute % 5 !== 0) continue;

        const [year, month, day] = parsed.date.split('-').map(Number);
        const time = Date.UTC(year, month - 1, day, parsed.hour, parsed.minute) - 330 * 60_000;
        if (time + 5 * 60_000 > now) continue;

        const high = Number(candle.inth);
        const low = Number(candle.intl);
        const close = Number(candle.intc);
        if (![high, low, close].every(Number.isFinite) || high < low || low <= 0 || close <= 0) continue;
        values.set(time, { time, high, low, close });
    }
    return [...values.values()].sort((left, right) => left.time - right.time);
}

export function getCrudeBreakoutConfirmation(
    candles: readonly CrudeCandle[],
    tradeDate: string,
    now: number,
    candleStartTime: number,
    direction: BreakoutDirection,
    referenceHigh: number,
    referenceLow: number
): CrudeBreakoutConfirmation | null {
    const candle = getCompletedCrudeFiveMinuteCandles(candles, tradeDate, now)
        .find(value => value.time === candleStartTime);
    if (!candle) return null;
    return {
        candle,
        confirmed: direction === 'BUY'
            ? candle.close > referenceHigh
            : candle.close < referenceLow
    };
}

export function calculateCrudeAtr(
    candles: readonly CrudeFiveMinuteCandle[],
    index: number,
    period = 14
): number | null {
    if (!Number.isInteger(index) || index < 0 || !Number.isInteger(period) || period < 1) {
        throw new Error('ATR index must be non-negative and period must be a positive whole number');
    }
    if (index >= candles.length || index < period - 1) return null;

    const trueRanges = candles.slice(0, index + 1).map((candle, candleIndex) => {
        const range = candle.high - candle.low;
        if (candleIndex === 0) return range;
        const previousClose = candles[candleIndex - 1].close;
        return Math.max(range, Math.abs(candle.high - previousClose), Math.abs(candle.low - previousClose));
    });

    let atr = trueRanges.slice(0, period).reduce((sum, range) => sum + range, 0) / period;
    for (let candleIndex = period; candleIndex <= index; candleIndex += 1) {
        atr = (atr * (period - 1) + trueRanges[candleIndex]) / period;
    }
    return atr;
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
    referenceLow: number,
    buffer = 0,
    enterIfAlreadyBeyond = false
): BreakoutDirection | null {
    if (![currentPrice, referenceHigh, referenceLow, buffer].every(Number.isFinite)
        || buffer < 0) return null;
    const buyTrigger = referenceHigh + buffer;
    const sellTrigger = referenceLow - buffer;
    if (enterIfAlreadyBeyond && previousPrice === null) {
        if (currentPrice >= buyTrigger) return 'BUY';
        if (currentPrice <= sellTrigger) return 'SELL';
        return null;
    }
    if (previousPrice === null || !Number.isFinite(previousPrice)) return null;
    if (previousPrice <= buyTrigger && currentPrice >= buyTrigger && currentPrice > previousPrice) return 'BUY';
    if (previousPrice >= sellTrigger && currentPrice <= sellTrigger && currentPrice < previousPrice) return 'SELL';
    if (enterIfAlreadyBeyond && currentPrice >= buyTrigger && previousPrice >= buyTrigger) return 'BUY';
    if (enterIfAlreadyBeyond && currentPrice <= sellTrigger && previousPrice <= sellTrigger) return 'SELL';
    return null;
}

export function isCrudeBreakoutEntryWindowOpen(nowMinutes: number, entryStartMinutes: number): boolean {
    const [cutoffHour, cutoffMinute] = CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME.split(':').map(Number);
    const cutoffMinutes = cutoffHour * 60 + cutoffMinute;
    return Number.isFinite(nowMinutes)
        && Number.isFinite(entryStartMinutes)
        && nowMinutes >= entryStartMinutes
        && nowMinutes < cutoffMinutes;
}

export function getCrudeBreakoutTriggerPrice(
    direction: BreakoutDirection,
    referenceHigh: number,
    referenceLow: number,
    buffer = CRUDE_BREAKOUT_BUFFER
): number {
    if (![referenceHigh, referenceLow, buffer].every(Number.isFinite)
        || referenceHigh <= referenceLow || referenceLow <= 0 || buffer < 0) {
        throw new Error('Reference high, low, and breakout buffer must be valid positive prices');
    }
    return direction === 'BUY' ? referenceHigh + buffer : referenceLow - buffer;
}

export function calculateCrudeLevels(
    direction: BreakoutDirection,
    entryPrice: number,
    reference: { high: number; low: number; range: number },
    targetMultiplier: number
): { stopLoss: number; target: number } {
    if (![entryPrice, reference.high, reference.low, reference.range, targetMultiplier].every(Number.isFinite)
        || entryPrice <= 0 || reference.low <= 0 || reference.high <= reference.low
        || reference.range <= 0 || targetMultiplier <= 0) {
        throw new Error('Entry price, reference candle, and target multiplier must be positive finite numbers');
    }
    return direction === 'BUY'
        ? { stopLoss: reference.low, target: entryPrice + reference.range * targetMultiplier }
        : { stopLoss: reference.high, target: entryPrice - reference.range * targetMultiplier };
}

export function calculateEstimatedRisk(stopDistance: number, lotSize: number, lots: number): number {
    if (![stopDistance, lotSize, lots].every(Number.isFinite)
        || stopDistance <= 0 || lotSize <= 0 || lots <= 0) {
        throw new Error('Stop distance, lot size, and lots must be positive finite numbers');
    }
    return stopDistance * lotSize * lots;
}

export function calculateCrudeTrailingLevels(
    direction: BreakoutDirection,
    entryPrice: number,
    initialStopLoss: number,
    currentStopLoss: number,
    currentTarget: number,
    highestSinceEntry: number,
    lowestSinceEntry: number,
    atr: number | null,
    trailingActive: boolean,
    breakevenOffset: number,
    atrMultiplier = 2
): { stopLoss: number; target: number; trailingActive: boolean } {
    if (![entryPrice, initialStopLoss, currentStopLoss, currentTarget, highestSinceEntry, lowestSinceEntry,
        breakevenOffset, atrMultiplier].every(Number.isFinite)
        || entryPrice <= 0 || initialStopLoss <= 0 || currentStopLoss <= 0 || currentTarget <= 0
        || highestSinceEntry <= 0 || lowestSinceEntry <= 0 || breakevenOffset < 0 || atrMultiplier <= 0
        || (atr !== null && (!Number.isFinite(atr) || atr <= 0))) {
        throw new Error('Crude trailing levels require positive finite prices and valid ATR settings');
    }

    const initialRisk = direction === 'BUY'
        ? entryPrice - initialStopLoss
        : initialStopLoss - entryPrice;
    if (initialRisk <= 0) throw new Error('Initial stop must remain on the loss side of the entry');

    const reachedActivation = direction === 'BUY'
        ? highestSinceEntry >= entryPrice + initialRisk
        : lowestSinceEntry <= entryPrice - initialRisk;
    const isActive = trailingActive || reachedActivation;
    if (!isActive) return { stopLoss: currentStopLoss, target: currentTarget, trailingActive: false };

    const breakevenStop = direction === 'BUY'
        ? entryPrice + breakevenOffset
        : entryPrice - breakevenOffset;
    const atrStop = atr === null ? breakevenStop
        : direction === 'BUY'
            ? highestSinceEntry - atr * atrMultiplier
            : lowestSinceEntry + atr * atrMultiplier;
    const stopLoss = direction === 'BUY'
        ? Math.max(currentStopLoss, breakevenStop, atrStop)
        : Math.min(currentStopLoss, breakevenStop, atrStop);
    return { stopLoss, target: currentTarget, trailingActive: true };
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
    direction: BreakoutDirection,
    buyTradeInitiated: boolean,
    sellTradeInitiated: boolean,
    dayStatus: string
): boolean {
    if (dayStatus !== 'READY') return false;
    return direction === 'BUY' ? !buyTradeInitiated : !sellTradeInitiated;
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
