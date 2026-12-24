const MONTHS: Record<string, number> = {
    JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
    JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
};

export type NiftyEntryRole = 'MONTHLY_FUTURES' | 'ATM_PE' | 'ADDITIONAL_PE';

export function orderNiftyEntryLegs<T extends { role: NiftyEntryRole }>(positions: readonly T[]): T[] {
    const priority: Record<NiftyEntryRole, number> = {
        ATM_PE: 0,
        ADDITIONAL_PE: 1,
        MONTHLY_FUTURES: 2
    };
    return [...positions].sort((a, b) => priority[a.role] - priority[b.role]);
}

export function parseNseDate(value: string): Date {
    const match = /^(\d{1,2})-([A-Z]{3})-(\d{2}|\d{4})$/i.exec(value.trim());
    if (!match || MONTHS[match[2].toUpperCase()] === undefined) {
        throw new Error(`Invalid NSE date: ${value}`);
    }

    const yearPart = Number(match[3]);
    const year = match[3].length === 2 ? 2000 + yearPart : yearPart;
    return new Date(Date.UTC(year, MONTHS[match[2].toUpperCase()], Number(match[1])));
}

export function formatNseDate(date: Date): string {
    const day = String(date.getUTCDate()).padStart(2, '0');
    const month = Object.keys(MONTHS).find(key => MONTHS[key] === date.getUTCMonth());
    if (!month) throw new Error('Invalid date month');
    return `${day}-${month}-${date.getUTCFullYear()}`;
}

export function toDateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
}

export function selectCurrentWeeklyExpiry(
    expiries: readonly string[],
    today: string,
    nowMinutes: number
): string | null {
    return expiries
        .map(value => value.trim().toUpperCase())
        .filter(Boolean)
        .sort((a, b) => parseNseDate(a).getTime() - parseNseDate(b).getTime())
        .find(expiry => {
            const expiryDate = toDateKey(parseNseDate(expiry));
            return expiryDate > today || (expiryDate === today && nowMinutes < 15 * 60);
        }) || null;
}

export function isWithinNiftyEntryWindow(nowMinutes: number): boolean {
    const windowStart = 9 * 60 + 25;
    const windowEnd = 9 * 60 + 30;
    return nowMinutes >= windowStart && nowMinutes <= windowEnd;
}

export function getNiftyExitReason(
    unrealizedPnl: number,
    profitTarget: number,
    stopLoss: number
): 'PROFIT_TARGET' | 'STOP_LOSS' | null {
    if (unrealizedPnl >= profitTarget) return 'PROFIT_TARGET';
    if (unrealizedPnl <= -stopLoss) return 'STOP_LOSS';
    return null;
}

export interface NiftyExitConfirmation {
    reason: 'PROFIT_TARGET' | 'STOP_LOSS';
    startedAt: number;
}

export function updateNiftyExitConfirmation(
    unrealizedPnl: number,
    profitTarget: number,
    stopLoss: number,
    now: number,
    holdDurationMs: number,
    pending: NiftyExitConfirmation | null
): { pending: NiftyExitConfirmation | null; confirmedReason: NiftyExitConfirmation['reason'] | null } {
    const reason = getNiftyExitReason(unrealizedPnl, profitTarget, stopLoss);
    if (!reason) return { pending: null, confirmedReason: null };

    const currentPending = pending?.reason === reason ? pending : { reason, startedAt: now };
    const confirmedReason = now - currentPending.startedAt >= holdDurationMs
        ? currentPending.reason
        : null;
    return { pending: currentPending, confirmedReason };
}

export function calculateEntryDate(
    expiry: string,
    tradingHolidayDates: readonly string[],
    tradingDaysBefore: number
): string {
    if (!Number.isInteger(tradingDaysBefore) || tradingDaysBefore < 1) {
        throw new Error('Entry days before expiry must be a positive integer');
    }

    const date = parseNseDate(expiry);
    const holidays = new Set(tradingHolidayDates);
    let remainingSessions = tradingDaysBefore;

    while (remainingSessions > 0) {
        date.setUTCDate(date.getUTCDate() - 1);
        const weekday = date.getUTCDay();
        const key = toDateKey(date);
        if (weekday !== 0 && weekday !== 6 && !holidays.has(key)) {
            remainingSessions -= 1;
        }
    }

    return toDateKey(date);
}

export function selectNearestStrike(strikes: readonly number[], spot: number): number {
    if (!Number.isFinite(spot) || spot <= 0 || strikes.length === 0) {
        throw new Error('A valid spot price and option strike list are required');
    }

    return strikes.reduce((nearest, strike) => {
        const distance = Math.abs(strike - spot);
        const nearestDistance = Math.abs(nearest - spot);
        return distance < nearestDistance || (distance === nearestDistance && strike > nearest)
            ? strike
            : nearest;
    });
}

export function selectMonthlyFuture<T extends { expiry: string }>(
    contracts: readonly T[],
    now: Date
): T {
    const indiaDateParts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric'
    }).formatToParts(now);
    const indiaDate = Object.fromEntries(indiaDateParts.map(part => [part.type, part.value]));
    const currentYear = Number(indiaDate.year);
    const currentMonth = Number(indiaDate.month) - 1;
    const currentDate = Date.UTC(currentYear, currentMonth, Number(indiaDate.day));
    const currentMonthContracts = contracts
        .filter(contract => {
            const expiry = parseNseDate(contract.expiry);
            return expiry.getUTCFullYear() === currentYear
                && expiry.getUTCMonth() === currentMonth
                && expiry.getTime() >= currentDate;
        })
        .sort((a, b) => parseNseDate(a.expiry).getTime() - parseNseDate(b.expiry).getTime());
    if (currentMonthContracts[0]) return currentMonthContracts[0];

    const nextContract = contracts
        .filter(contract => parseNseDate(contract.expiry).getTime() >= currentDate)
        .sort((a, b) => parseNseDate(a.expiry).getTime() - parseNseDate(b.expiry).getTime())[0];
    if (!nextContract) throw new Error('No current or next monthly NIFTY futures contract is available');
    return nextContract;
}

