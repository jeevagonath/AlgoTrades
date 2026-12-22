export type OptionType = 'CE' | 'PE';

export interface OptionContract {
    optt: OptionType;
    strprc: string | number;
}

export interface PricedOptionContract extends OptionContract {
    token: string;
    lp: number;
}

export function getHedgeSellStrike(type: OptionType, buyStrike: number): number {
    return type === 'CE' ? buyStrike + 50 : buyStrike - 50;
}

export function findOptionNearPremium<T extends PricedOptionContract>(
    options: readonly T[],
    type: OptionType,
    target: number,
    excludedTokens: readonly string[] = []
): T | undefined {
    const matches = options.filter(option =>
        option.optt === type && !excludedTokens.includes(option.token)
    );
    if (matches.length === 0) return undefined;
    return matches.reduce((previous, current) =>
        Math.abs(previous.lp - target) < Math.abs(current.lp - target) ? previous : current
    );
}

export function findOptionAtStrike<T extends OptionContract>(
    options: readonly T[],
    type: OptionType,
    strike: number
): T | undefined {
    return options.find(option => option.optt === type && Number(option.strprc) === strike);
}
