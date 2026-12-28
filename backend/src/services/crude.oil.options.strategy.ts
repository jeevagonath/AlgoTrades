import { getContractExpiry, type CrudeContract, type CrudeInstrument } from './crude.oil.breakout.strategy';

export type CrudeOptionType = 'CE' | 'PE';

export interface CrudeOptionContract extends CrudeContract {
    name?: string;
    symname?: string;
    optt?: string;
    strprc?: string | number;
}

export function selectCrudeOptionSeedContract<T extends CrudeOptionContract>(
    contracts: readonly T[],
    instrument: CrudeInstrument,
    futureExpiry: string,
    tradeDate: string,
    type: CrudeOptionType
): T {
    const futureMonth = futureExpiry.slice(0, 7);
    const selected = contracts.find(contract => {
        const symbol = String(contract.tsym || '').toUpperCase().replace(/\s+/g, '');
        const followingCharacter = symbol.slice(instrument.length, instrument.length + 1);
        const symbolExpiry = new RegExp(
            `^${instrument}(\\d{1,2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(?:\\d{2}|\\d{4}))`
        ).exec(symbol)?.[1];
        const expiry = getContractExpiry(contract)
            || (symbolExpiry ? getContractExpiry({ tsym: `${instrument}${symbolExpiry}` }) : null);
        return String(contract.exch || 'MCX').toUpperCase() === 'MCX'
            && symbol.startsWith(instrument)
            && /^\d$/.test(followingCharacter)
            && Boolean(contract.token)
            && Boolean(expiry && expiry > tradeDate && expiry.slice(0, 7) === futureMonth)
            && optionType(contract) === type;
    });

    if (!selected) {
        throw new Error(`Shoonya returned no unexpired ${instrument} ${type} option for futures month ${futureMonth}`);
    }
    return selected;
}

function getCrudeOptionExpiry(
    contract: CrudeOptionContract,
    instrument: CrudeInstrument,
    futureExpiry: string,
    futureSymbol: string
): string | null {
    const exchangeExpiry = getContractExpiry(contract);
    if (exchangeExpiry) return exchangeExpiry;

    const symbol = String(contract.tsym || '').toUpperCase().replace(/\s+/g, '');
    const symbolExpiry = new RegExp(
        `^${instrument}(\\d{1,2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(?:\\d{2}|\\d{4}))`
    ).exec(symbol)?.[1];
    if (symbolExpiry) {
        return getContractExpiry({ tsym: `${instrument}${symbolExpiry}` });
    }

    const normalizedFutureSymbol = futureSymbol.toUpperCase().replace(/\s+/g, '');
    return normalizedFutureSymbol && symbol.startsWith(normalizedFutureSymbol)
        ? futureExpiry
        : null;
}

function optionType(contract: CrudeOptionContract): CrudeOptionType | null {
    const type = String(contract.optt || '').toUpperCase();
    if (type === 'CE' || type === 'C') return 'CE';
    if (type === 'PE' || type === 'P') return 'PE';

    const symbol = String(contract.tsym || '').toUpperCase().replace(/\s+/g, '');
    if (/(?:C|CE)\d+(?:\.\d+)?$/.test(symbol) || /\d+(?:\.\d+)?CE$/.test(symbol)) return 'CE';
    if (/(?:P|PE)\d+(?:\.\d+)?$/.test(symbol) || /\d+(?:\.\d+)?PE$/.test(symbol)) return 'PE';
    return null;
}

export function selectCrudeOptionContract<T extends CrudeOptionContract>(
    contracts: readonly T[],
    instrument: CrudeInstrument,
    futureExpiry: string,
    tradeDate: string,
    type: CrudeOptionType,
    underlyingPrice: number,
    futureSymbol?: string
): T {
    if (!Number.isFinite(underlyingPrice) || underlyingPrice <= 0) {
        throw new Error('A valid crude futures price is required to select the ATM option');
    }

    const futureMonth = futureExpiry.slice(0, 7);
    const normalizedFutureSymbol = String(futureSymbol || '');
    const candidates = contracts
        .filter(contract => {
            const symbol = String(contract.tsym || '').toUpperCase().replace(/\s+/g, '');
            const followingCharacter = symbol.slice(instrument.length, instrument.length + 1);
            const exchange = String(contract.exch || 'MCX').toUpperCase();
            const expiry = getCrudeOptionExpiry(contract, instrument, futureExpiry, normalizedFutureSymbol);
            const strike = Number(contract.strprc);
            return exchange === 'MCX'
                && symbol.startsWith(instrument)
                && !/^[A-Z]$/.test(followingCharacter)
                && Boolean(contract.token)
                && Boolean(expiry && expiry > tradeDate && expiry.slice(0, 7) === futureMonth)
                && optionType(contract) === type
                && Number.isFinite(strike)
                && strike > 0;
        })
        .sort((left, right) => {
            const leftExpiry = getCrudeOptionExpiry(left, instrument, futureExpiry, normalizedFutureSymbol) || '';
            const rightExpiry = getCrudeOptionExpiry(right, instrument, futureExpiry, normalizedFutureSymbol) || '';
            if (leftExpiry !== rightExpiry) return leftExpiry.localeCompare(rightExpiry);
            const strikeDifference = Math.abs(Number(left.strprc) - underlyingPrice)
                - Math.abs(Number(right.strprc) - underlyingPrice);
            return strikeDifference || Number(left.strprc) - Number(right.strprc);
        });

    const selected = candidates[0];
    if (!selected) {
        throw new Error(`Shoonya returned no unexpired ${instrument} ${type} option for the active futures month ${futureMonth}`);
    }
    return selected;
}

export function getCrudeOptionExitReason(
    direction: 'BUY' | 'SELL',
    underlyingPrice: number,
    stopLoss: number,
    target: number
): 'STOP_LOSS' | 'TARGET' | null {
    if (![underlyingPrice, stopLoss, target].every(Number.isFinite)
        || underlyingPrice <= 0 || stopLoss <= 0 || target <= 0) return null;
    if (direction === 'BUY') {
        if (underlyingPrice <= stopLoss) return 'STOP_LOSS';
        if (underlyingPrice >= target) return 'TARGET';
    } else {
        if (underlyingPrice >= stopLoss) return 'STOP_LOSS';
        if (underlyingPrice <= target) return 'TARGET';
    }
    return null;
}
