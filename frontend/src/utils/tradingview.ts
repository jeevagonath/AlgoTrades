// GoCharting symbol formatter utility

const MONTH_CODE: { [key: string]: string } = {
    'JAN': 'J', 'FEB': 'F', 'MAR': 'M', 'APR': 'A',
    'MAY': 'M', 'JUN': 'J', 'JUL': 'J', 'AUG': 'A',
    'SEP': 'S', 'OCT': 'O', 'NOV': 'N', 'DEC': 'D'
};

/**
 * Converts option symbol to GoCharting format
 * Input: "NIFTY24JAN26C23000", "BANKNIFTY24JAN26C48000"
 * Output: "NSE:NIFTY26J2423000CE", "NSE:BANKNIFTY26J2448000CE"
 */
export const formatTradingViewSymbol = (symbol: string): string => {
    try {
        // Extract components from symbol
        // Format: {INDEX}{DD}{MMM}{YY}{C/P}{STRIKE}
        // Example match for NIFTY: NIFTY24JAN26C23000
        const match = symbol.match(/^([A-Z]+)(\d{2})([A-Z]{3})(\d{2})([CP])(\d+)$/);

        if (!match) {
            console.warn('Invalid symbol format:', symbol);
            return '';
        }

        const [, index, day, monthName, year, optionType, strike] = match;
        const month = MONTH_CODE[monthName.toUpperCase()];

        if (!month) {
            console.warn('Invalid month in symbol:', monthName);
            return '';
        }

        const goChartingOptionType = optionType === 'C' ? 'CE' : 'PE';
        return `NSE:${index}${year}${month}${day}${strike}${goChartingOptionType}`;
    } catch (error) {
        console.error('Error formatting TradingView symbol:', error);
        return '';
    }
};

/**
 * Generates GoCharting chart URL
 */
export const getTradingViewUrl = (symbol: string): string => {
    const encodedSymbol = encodeURIComponent(symbol);
    return `https://gocharting.com/terminal?ticker=${encodedSymbol}`;
};

/**
 * Opens GoCharting chart in new window
 */
export const openTradingViewChart = (symbol: string): void => {
    const url = getTradingViewUrl(symbol);
    window.open(url, '_blank', 'noopener,noreferrer');
};

/**
 * Get NIFTY spot chart URL
 */
export const getNiftySpotChartUrl = (): string => {
    return getTradingViewUrl('NSE:NIFTY');
};
