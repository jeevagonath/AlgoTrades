import { parseNseDate, toDateKey } from './nifty.weekly.strategy';

export interface IronCondorContract {
    exch?: string;
    token?: string;
    tsym?: string;
    name?: string;
    exd?: string;
    ls?: number | string;
    optt?: string;
    strprc?: number | string;
    lp?: number | string;
}

export interface ParsedNiftyOptionSymbol {
    expiry: string;
    type: 'CE' | 'PE';
    strike: number;
}

export function parseNiftyOptionSymbol(symbol: string): ParsedNiftyOptionSymbol | null {
    const match = /^NIFTY(\d{1,2})-?([A-Z]{3})-?(\d{2}|\d{4})(?:([CP])(\d+)|(\d+)(CE|PE))$/i.exec(symbol);
    if (!match) return null;
    const year = match[3].length === 2 ? `20${match[3]}` : match[3];
    let expiry: string;
    try { expiry = toDateKey(parseNseDate(`${match[1]}-${match[2]}-${year}`)); } catch { return null; }
    const optionType = match[4] || match[7][0];
    const strike = Number(match[5] || match[6]);
    if (!Number.isFinite(strike) || strike <= 0) return null;
    return {
        expiry,
        type: optionType.toUpperCase() === 'C' ? 'CE' : 'PE',
        strike
    };
}

export function getContractExpiry(contract: IronCondorContract): string | null {
    if (contract.exd) {
        try {
            if (/^\d{4}-\d{2}-\d{2}$/.test(contract.exd)) {
                const date = new Date(`${contract.exd}T00:00:00.000Z`);
                if (toDateKey(date) === contract.exd) return contract.exd;
            } else {
                return toDateKey(parseNseDate(contract.exd));
            }
        } catch {
            // Fall back to the expiry encoded in the trading symbol.
        }
    }
    return contract.tsym ? parseNiftyOptionSymbol(contract.tsym)?.expiry || null : null;
}

export function getContractOptionType(contract: IronCondorContract): 'CE' | 'PE' | null {
    const symbolType = contract.tsym ? parseNiftyOptionSymbol(contract.tsym)?.type : null;
    if (contract.optt === 'CE' || contract.optt === 'PE') {
        if (symbolType && contract.optt !== symbolType) return null;
        return contract.optt;
    }
    return symbolType || null;
}

export function getContractStrike(contract: IronCondorContract): number {
    const strike = Number(contract.strprc);
    const symbolStrike = contract.tsym ? parseNiftyOptionSymbol(contract.tsym)?.strike : null;
    const hasValidStrike = Number.isFinite(strike) && strike > 0;
    if (symbolStrike && hasValidStrike && strike !== symbolStrike) return 0;
    if (hasValidStrike) return strike;
    return symbolStrike || 0;
}

export function contractMatchesExpiry(contract: IronCondorContract, expiry: string): boolean {
    return getContractExpiry(contract) === expiry;
}
