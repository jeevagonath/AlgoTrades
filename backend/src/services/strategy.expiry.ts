function parseExpiryDate(dateStr: string): Date {
    const months: { [key: string]: number } = {
        'JAN': 0, 'FEB': 1, 'MAR': 2, 'APR': 3, 'MAY': 4, 'JUN': 5,
        'JUL': 6, 'AUG': 7, 'SEP': 8, 'OCT': 9, 'NOV': 10, 'DEC': 11
    };
    const parts = dateStr.split('-');
    const day = parseInt(parts[0], 10);
    const month = months[parts[1]?.toUpperCase()] ?? 0;
    const year = parseInt(parts[2], 10);
    return new Date(year, month, day);
}

function sortExpiries(expiries: string[]): string[] {
    return expiries
        .filter((value) => Boolean(value))
        .map((value) => value.trim().toUpperCase())
        .sort((a, b) => parseExpiryDate(a).getTime() - parseExpiryDate(b).getTime());
}

export function getCurrentWeekExpiry(expiries: string[]): string {
    const sorted = sortExpiries(expiries);
    return sorted[0] || '';
}

export function getNextWeeklyExpiry(expiries: string[]): string {
    const sorted = sortExpiries(expiries);
    return sorted[1] || sorted[0] || '';
}
