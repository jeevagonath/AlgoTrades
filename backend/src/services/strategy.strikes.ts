export type OptionType = 'CE' | 'PE';

export interface OptionContract {
    optt: OptionType;
    strprc: string | number;
}

export function getHedgeBuyStrike(type: OptionType, sellStrike: number): number {
    return type === 'CE' ? sellStrike - 50 : sellStrike + 50;
}

export function findOptionAtStrike<T extends OptionContract>(
    options: readonly T[],
    type: OptionType,
    strike: number
): T | undefined {
    return options.find(option => option.optt === type && Number(option.strprc) === strike);
}
