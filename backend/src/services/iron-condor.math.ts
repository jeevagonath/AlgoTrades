export type OptionType = 'CE' | 'PE';
export type PositionSide = 'BUY' | 'SELL';

export interface OptionCandidate {
    symbol: string;
    token: string;
    expiry: string;
    strike: number;
    type: OptionType;
    lotSize: number;
    ltp: number;
    bid?: number;
    ask?: number;
    iv: number;
    delta: number;
    gamma: number;
    theta: number;
    vega: number;
    receivedAt: number;
    quoteReceivedAt?: number;
    greekReceivedAt?: number;
}

export interface IronCondorLeg extends OptionCandidate {
    side: PositionSide;
    quantity: number;
    entryPrice: number;
}

export interface IronCondorConfig {
    shortDeltaMin: number;
    shortDeltaMax: number;
    shortDeltaTarget: number;
    wingDeltaTarget: number;
    wingDeltaTolerance: number;
    maxLoss: number;
    transactionCostEstimate: number;
    maxGreekAgeMs: number;
    maxQuoteAgeMs: number;
    priceValidationTolerance: number;
    riskFreeRate: number;
    vixToIvSensitivity: number;
    profitTargetFraction: number;
    stopLossCreditMultiple: number;
    deltaWarning: number;
    deltaElevated: number;
    deltaExitEvaluation: number;
    gammaWarningMultiplier: number;
    gammaUrgentMultiplier: number;
    minNetTheta: number;
    maxAbsNetVega: number;
    ivWarningPoints: number;
    ivElevatedPoints: number;
    ivRecalculatePoints: number;
    ivExitEvaluationPoints: number;
}

export const DEFAULT_IRON_CONDOR_CONFIG: IronCondorConfig = {
    shortDeltaMin: 0.15,
    shortDeltaMax: 0.16,
    shortDeltaTarget: 0.155,
    wingDeltaTarget: 0.05,
    wingDeltaTolerance: 0.02,
    maxLoss: 2000,
    transactionCostEstimate: 100,
    maxGreekAgeMs: 60_000,
    maxQuoteAgeMs: 15_000,
    priceValidationTolerance: 0.2,
    riskFreeRate: 0.06,
    vixToIvSensitivity: 0.5,
    profitTargetFraction: 0.5,
    stopLossCreditMultiple: 1.5,
    deltaWarning: 0.2,
    deltaElevated: 0.25,
    deltaExitEvaluation: 0.3,
    gammaWarningMultiplier: 1.5,
    gammaUrgentMultiplier: 2,
    minNetTheta: 0,
    maxAbsNetVega: 2000,
    ivWarningPoints: 1,
    ivElevatedPoints: 2,
    ivRecalculatePoints: 3,
    ivExitEvaluationPoints: 5
};

const SQRT_TWO_PI = Math.sqrt(2 * Math.PI);

function assertFinitePositive(value: number, label: string): void {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive finite number`);
}

function normalCdf(value: number): number {
    const sign = value < 0 ? -1 : 1;
    const x = Math.abs(value) / Math.sqrt(2);
    const t = 1 / (1 + 0.3275911 * x);
    const erf = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-x * x);
    return 0.5 * (1 + sign * erf);
}

function normalPdf(value: number): number {
    return Math.exp(-0.5 * value * value) / SQRT_TWO_PI;
}

export function blackScholesPrice(
    spot: number,
    strike: number,
    yearsToExpiry: number,
    rate: number,
    volatility: number,
    type: OptionType
): number {
    assertFinitePositive(spot, 'Spot');
    assertFinitePositive(strike, 'Strike');
    if (!Number.isFinite(yearsToExpiry) || yearsToExpiry < 0) throw new Error('Time to expiry must be non-negative');
    if (!Number.isFinite(rate)) throw new Error('Interest rate must be finite');
    if (!Number.isFinite(volatility) || volatility <= 0) throw new Error('Volatility must be positive');
    if (yearsToExpiry === 0) return type === 'CE' ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0);

    const rootTime = Math.sqrt(yearsToExpiry);
    const d1 = (Math.log(spot / strike) + (rate + volatility * volatility / 2) * yearsToExpiry) / (volatility * rootTime);
    const d2 = d1 - volatility * rootTime;
    return type === 'CE'
        ? spot * normalCdf(d1) - strike * Math.exp(-rate * yearsToExpiry) * normalCdf(d2)
        : strike * Math.exp(-rate * yearsToExpiry) * normalCdf(-d2) - spot * normalCdf(-d1);
}

export function blackScholesGreeks(
    spot: number,
    strike: number,
    yearsToExpiry: number,
    rate: number,
    volatility: number,
    type: OptionType
): Pick<OptionCandidate, 'delta' | 'gamma' | 'theta' | 'vega'> {
    assertFinitePositive(spot, 'Spot');
    assertFinitePositive(strike, 'Strike');
    if (yearsToExpiry <= 0 || !Number.isFinite(yearsToExpiry)) throw new Error('Positive time to expiry is required for Greeks');
    if (!Number.isFinite(rate) || !Number.isFinite(volatility) || volatility <= 0) throw new Error('Invalid rate or volatility for Greeks');

    const rootTime = Math.sqrt(yearsToExpiry);
    const d1 = (Math.log(spot / strike) + (rate + volatility * volatility / 2) * yearsToExpiry) / (volatility * rootTime);
    const d2 = d1 - volatility * rootTime;
    const discount = Math.exp(-rate * yearsToExpiry);
    const delta = type === 'CE' ? normalCdf(d1) : normalCdf(d1) - 1;
    const gamma = normalPdf(d1) / (spot * volatility * rootTime);
    const thetaPerYear = type === 'CE'
        ? -spot * normalPdf(d1) * volatility / (2 * rootTime) - rate * strike * discount * normalCdf(d2)
        : -spot * normalPdf(d1) * volatility / (2 * rootTime) + rate * strike * discount * normalCdf(-d2);
    const vegaPerVolatilityPoint = spot * normalPdf(d1) * rootTime / 100;
    return { delta, gamma, theta: thetaPerYear / 365, vega: vegaPerVolatilityPoint };
}

export function impliedVolatility(
    marketPrice: number,
    spot: number,
    strike: number,
    yearsToExpiry: number,
    rate: number,
    type: OptionType
): number {
    assertFinitePositive(marketPrice, 'Option market price');
    if (yearsToExpiry <= 0 || !Number.isFinite(yearsToExpiry)) throw new Error('A positive time to expiry is required for implied volatility');

    const intrinsic = type === 'CE' ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0);
    if (marketPrice < intrinsic - 0.01) throw new Error('Option market price is below intrinsic value');

    let low = 0.0001;
    let high = 5;
    for (let iteration = 0; iteration < 100; iteration += 1) {
        const mid = (low + high) / 2;
        const price = blackScholesPrice(spot, strike, yearsToExpiry, rate, mid, type);
        if (Math.abs(price - marketPrice) <= Math.max(0.01, marketPrice * 0.0001)) return mid;
        if (price < marketPrice) low = mid;
        else high = mid;
    }

    const result = (low + high) / 2;
    if (result < 0.0001 || result > 5) throw new Error('Could not solve a valid implied volatility');
    return result;
}

export function expiryYears(expiry: string, now: number): number {
    const parsed = Date.parse(expiry);
    if (!Number.isFinite(parsed)) throw new Error(`Invalid expiry timestamp: ${expiry}`);
    const years = (parsed - now) / (365 * 24 * 60 * 60 * 1000);
    if (years <= 0) throw new Error('Option expiry has passed');
    return years;
}

export function validateGreekResponse(
    response: Record<string, unknown>,
    type: OptionType,
    marketPrice: number,
    modelPrice: number,
    tolerance: number,
    marketBid?: number,
    marketAsk?: number
): Pick<OptionCandidate, 'delta' | 'gamma' | 'theta' | 'vega'> {
    const fields = type === 'CE'
        ? { delta: 'cal_delta', gamma: 'cal_gamma', theta: 'cal_theta', vega: 'cal_vega' }
        : { delta: 'put_delta', gamma: 'put_gamma', theta: 'put_theta', vega: 'put_vega' };
    const values = Object.fromEntries(
        Object.entries(fields).map(([key, field]) => [key, Number(response[field])])
    ) as Record<'delta' | 'gamma' | 'theta' | 'vega', number>;
    const apiPrice = Number(response[type === 'CE' ? 'cal_price' : 'put_price']);
    const priceTolerance = Math.max(0.5, marketPrice * tolerance);
    const hasValidBook = Number.isFinite(marketBid) && Number.isFinite(marketAsk)
        && Number(marketBid) > 0 && Number(marketAsk) >= Number(marketBid);
    const lowerMarketPrice = hasValidBook ? Number(marketBid) - priceTolerance : marketPrice - priceTolerance;
    const upperMarketPrice = hasValidBook ? Number(marketAsk) + priceTolerance : marketPrice + priceTolerance;
    const localModelTolerance = Math.max(0.05, marketPrice * 0.0001);

    if (Object.values(values).some(value => !Number.isFinite(value))) {
        throw new Error(`Shoonya returned missing or invalid ${type} Greeks`);
    }
    if (!Number.isFinite(apiPrice) || apiPrice <= 0
        || apiPrice < lowerMarketPrice || apiPrice > upperMarketPrice
        || Math.abs(modelPrice - marketPrice) > localModelTolerance) {
        const quoteBand = hasValidBook
            ? `bid=${Number(marketBid).toFixed(2)}, ask=${Number(marketAsk).toFixed(2)}`
            : 'bid/ask unavailable';
        throw new Error(
            `Shoonya ${type} model price mismatch: reference=${marketPrice.toFixed(2)}, `
            + `Shoonya=${Number.isFinite(apiPrice) ? apiPrice.toFixed(2) : 'invalid'}, `
            + `local=${modelPrice.toFixed(2)}, ${quoteBand}, tolerance=${priceTolerance.toFixed(2)}`
        );
    }
    if (Math.abs(values.delta) > 1 || Math.abs(values.gamma) > 1 || Math.abs(values.theta) > 10_000 || Math.abs(values.vega) > 10_000) {
        throw new Error(`Shoonya returned out-of-range ${type} Greeks`);
    }
    if ((type === 'CE' && values.delta < 0) || (type === 'PE' && values.delta > 0)
        || values.gamma < 0 || values.vega < 0) {
        throw new Error(`Shoonya returned directionally invalid ${type} Greeks`);
    }
    return values;
}

export function validateGreekFreshness(requestTime: unknown, now: number, maxAgeMs: number): void {
    if (typeof requestTime !== 'string') throw new Error('Shoonya Greek response has no request timestamp');
    const match = /^(\d{2}):(\d{2}):(\d{2})\s+(\d{2})-(\d{2})-(\d{4})$/.exec(requestTime.trim());
    if (!match) throw new Error('Shoonya Greek response has an invalid request timestamp');
    const [, hours, minutes, seconds, day, month, year] = match;
    const utc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hours), Number(minutes), Number(seconds));
    const date = new Date(utc);
    if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1
        || date.getUTCDate() !== Number(day) || Number(hours) > 23 || Number(minutes) > 59 || Number(seconds) > 59) {
        throw new Error('Shoonya Greek response has an invalid request timestamp');
    }
    const timestamp = utc - 330 * 60_000;
    const age = now - timestamp;
    if (!Number.isFinite(timestamp) || age < -5_000 || age > maxAgeMs) {
        throw new Error('Shoonya Greek response is stale or future-dated');
    }
}

function isFresh(receivedAt: number, now: number, maxAgeMs: number): boolean {
    return Number.isFinite(receivedAt) && receivedAt <= now && now - receivedAt <= maxAgeMs;
}

export function selectIronCondorLegs(
    candidates: readonly OptionCandidate[],
    config: IronCondorConfig,
    now: number
): Pick<IronCondorLeg, 'symbol' | 'token' | 'expiry' | 'strike' | 'type' | 'lotSize' | 'ltp' | 'bid' | 'ask' | 'iv' | 'delta' | 'gamma' | 'theta' | 'vega' | 'receivedAt' | 'side' | 'quantity' | 'entryPrice'>[] {
    const valid = candidates.filter(candidate =>
        candidate.token
        && candidate.symbol
        && candidate.strike > 0
        && candidate.lotSize > 0
        && candidate.ltp > 0
        && candidate.iv > 0
        && Number.isFinite(candidate.delta)
        && isFresh(candidate.greekReceivedAt ?? candidate.receivedAt, now, config.maxGreekAgeMs)
        && isFresh(candidate.quoteReceivedAt ?? candidate.receivedAt, now, config.maxQuoteAgeMs)
    );
    const choose = (type: OptionType, target: number, short: boolean): OptionCandidate => {
        const pool = valid.filter(candidate => {
            if (candidate.type !== type) return false;
            const absDelta = Math.abs(candidate.delta);
            if (short) return absDelta >= config.shortDeltaMin && absDelta <= config.shortDeltaMax;
            return Math.abs(absDelta - target) <= config.wingDeltaTolerance;
        });
        if (pool.length === 0) throw new Error(`No fresh ${type} option qualifies for ${short ? 'short' : 'protective wing'} Delta selection`);
        return pool.sort((a, b) => Math.abs(Math.abs(a.delta) - target) - Math.abs(Math.abs(b.delta) - target))[0];
    };

    const shortCall = choose('CE', config.shortDeltaTarget, true);
    const shortPut = choose('PE', config.shortDeltaTarget, true);
    const longCall = choose('CE', config.wingDeltaTarget, false);
    const longPut = choose('PE', config.wingDeltaTarget, false);

    if (longCall.strike <= shortCall.strike || longPut.strike >= shortPut.strike) {
        throw new Error('Protective wings must be further OTM than their short options');
    }
    const legs = [
        { ...longCall, side: 'BUY' as const, quantity: longCall.lotSize, entryPrice: longCall.ask || longCall.ltp },
        { ...shortCall, side: 'SELL' as const, quantity: shortCall.lotSize, entryPrice: shortCall.bid || shortCall.ltp },
        { ...longPut, side: 'BUY' as const, quantity: longPut.lotSize, entryPrice: longPut.ask || longPut.ltp },
        { ...shortPut, side: 'SELL' as const, quantity: shortPut.lotSize, entryPrice: shortPut.bid || shortPut.ltp }
    ];
    const sizes = new Set(legs.map(leg => leg.lotSize));
    if (sizes.size !== 1) throw new Error('Selected option contracts do not have matching one-lot quantities');
    return legs;
}

export function calculatePositionGreeks(legs: readonly IronCondorLeg[]) {
    return legs.reduce((total, leg) => {
        const signedQuantity = leg.quantity * (leg.side === 'BUY' ? 1 : -1);
        total.delta += signedQuantity * leg.delta;
        total.gamma += signedQuantity * leg.gamma;
        total.theta += signedQuantity * leg.theta;
        total.vega += signedQuantity * leg.vega;
        return total;
    }, { delta: 0, gamma: 0, theta: 0, vega: 0 });
}

export function calculateIronCondorRisk(
    legs: readonly IronCondorLeg[],
    transactionCosts: number
): { credit: number; maxProfit: number; maxLoss: number; callBreakeven: number; putBreakeven: number } {
    const shortCall = legs.find(leg => leg.type === 'CE' && leg.side === 'SELL');
    const longCall = legs.find(leg => leg.type === 'CE' && leg.side === 'BUY');
    const shortPut = legs.find(leg => leg.type === 'PE' && leg.side === 'SELL');
    const longPut = legs.find(leg => leg.type === 'PE' && leg.side === 'BUY');
    if (!shortCall || !longCall || !shortPut || !longPut) throw new Error('An iron condor requires exactly one long and short CE and PE');
    if (![shortCall, longCall, shortPut, longPut].every(leg => leg.quantity === shortCall.quantity)) {
        throw new Error('Iron condor legs must have matching quantities');
    }

    const quantity = shortCall.quantity;
    const creditPerUnit = shortCall.entryPrice + shortPut.entryPrice - longCall.entryPrice - longPut.entryPrice;
    const credit = creditPerUnit * quantity;
    const callWidth = shortCall.strike - longCall.strike;
    const putWidth = longPut.strike - shortPut.strike;
    const maxProfit = Math.max(0, credit - transactionCosts);
    const maxLoss = Math.max(0, Math.max(callWidth, putWidth) * quantity - credit + transactionCosts);
    return {
        credit,
        maxProfit,
        maxLoss,
        callBreakeven: shortCall.strike + creditPerUnit,
        putBreakeven: shortPut.strike - creditPerUnit
    };
}

export function calculatePositionPnl(
    legs: readonly IronCondorLeg[],
    prices: readonly number[]
): number {
    if (prices.length !== legs.length || prices.some(price => !Number.isFinite(price) || price < 0)) {
        throw new Error('A valid current price is required for every iron condor leg');
    }
    return legs.reduce((sum, leg, index) => {
        const direction = leg.side === 'BUY' ? 1 : -1;
        return sum + direction * (prices[index] - leg.entryPrice) * leg.quantity;
    }, 0);
}

export type StressScenario = 'NIFTY_UP_200' | 'NIFTY_DOWN_200' | 'VIX_UP_3' | 'ONE_TRADING_DAY';

export function simulateIronCondorStress(
    legs: readonly IronCondorLeg[],
    spot: number,
    yearsToExpiry: number,
    rate: number,
    scenario: StressScenario,
    currentVolatility: number,
    transactionCosts: number,
    vixToIvSensitivity = 0.5
): { scenario: StressScenario; spot: number; volatility: number; yearsToExpiry: number; legPrices: number[]; pnl: number } {
    let scenarioSpot = spot;
    let scenarioVolatility = currentVolatility;
    let scenarioTime = yearsToExpiry;
    if (scenario === 'NIFTY_UP_200') scenarioSpot += 200;
    if (scenario === 'NIFTY_DOWN_200') scenarioSpot -= 200;
    if (scenario === 'VIX_UP_3') scenarioVolatility += 3 * vixToIvSensitivity / 100;
    if (scenario === 'ONE_TRADING_DAY') scenarioTime = Math.max(0, scenarioTime - 1 / 252);
    if (scenarioSpot <= 0 || scenarioVolatility <= 0) throw new Error('Stress scenario produced invalid market inputs');

    const legPrices = legs.map(leg => blackScholesPrice(
        scenarioSpot,
        leg.strike,
        scenarioTime,
        rate,
        leg.iv + (scenarioVolatility - currentVolatility),
        leg.type
    ));
    return {
        scenario,
        spot: scenarioSpot,
        volatility: scenarioVolatility,
        yearsToExpiry: scenarioTime,
        legPrices,
        pnl: calculatePositionPnl(legs, legPrices) - transactionCosts
    };
}

export function getPositionRiskWarnings(
    legs: readonly IronCondorLeg[],
    entryGreeks: ReturnType<typeof calculatePositionGreeks>,
    config: IronCondorConfig,
    ivChangePoints: number
): string[] {
    const warnings: string[] = [];
    for (const leg of legs.filter(position => position.side === 'SELL')) {
        const absDelta = Math.abs(leg.delta);
        if (absDelta >= config.deltaExitEvaluation) warnings.push(`${leg.type} short Delta reached exit-evaluation level`);
        else if (absDelta >= config.deltaElevated) warnings.push(`${leg.type} short Delta is elevated`);
        else if (absDelta >= config.deltaWarning) warnings.push(`${leg.type} short Delta warning`);
    }
    const currentGamma = Math.abs(calculatePositionGreeks(legs).gamma);
    const positionGreeks = calculatePositionGreeks(legs);
    if (positionGreeks.theta < config.minNetTheta) warnings.push('Net Theta is below the configured favourable-carry threshold');
    if (Math.abs(positionGreeks.vega) > config.maxAbsNetVega) warnings.push('Absolute net Vega exceeds the configured volatility-risk threshold');
    const initialGamma = Math.abs(entryGreeks.gamma);
    if (initialGamma > 0 && currentGamma >= initialGamma * config.gammaUrgentMultiplier) warnings.push('Net Gamma doubled from entry');
    else if (initialGamma > 0 && currentGamma >= initialGamma * config.gammaWarningMultiplier) warnings.push('Net Gamma increased at least 50% from entry');
    if (ivChangePoints >= config.ivExitEvaluationPoints) warnings.push('IV increase reached exit-evaluation level');
    else if (ivChangePoints >= config.ivRecalculatePoints) warnings.push('Recalculate position risk and P&L after IV increase');
    else if (ivChangePoints >= config.ivElevatedPoints) warnings.push('IV increase is elevated');
    else if (ivChangePoints >= config.ivWarningPoints) warnings.push('IV increase warning');
    return warnings;
}

export function toGreekApiExpiry(expiry: string): string {
    const monthIndexes: Record<string, number> = {
        JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
        JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
    };
    const match = /^(\d{1,2})-([A-Z]{3})-(\d{2}|\d{4})$/i.exec(expiry.trim());
    const yearPart = match ? Number(match[3]) : 0;
    const year = match ? (match[3].length === 2 ? 2000 + yearPart : yearPart) : 0;
    const month = match ? monthIndexes[match[2].toUpperCase()] : undefined;
    const date = match && month !== undefined
        ? new Date(Date.UTC(year, month, Number(match[1])))
        : new Date(expiry);
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid contract expiry: ${expiry}`);
    const monthNames = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const day = String(date.getUTCDate()).padStart(2, '0');
    return `${day}-${monthNames[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}
