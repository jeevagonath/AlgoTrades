interface CrudeMarginOrder {
    exch: string;
    tsym: string;
    qty: string;
    prc: string;
    prd: string;
    trantype: string;
    prctyp: string;
}

interface MarginApiResponse {
    [key: string]: unknown;
}

interface CrudeMarginValues {
    required: number;
    available: number;
}

function getPositiveAmount(response: MarginApiResponse, keys: string[]): number {
    for (const key of keys) {
        const value = response[key];
        if (value === undefined || value === null || value === '') continue;
        const amount = Number(value);
        if (Number.isFinite(amount) && amount > 0) return amount;
    }
    return Number.NaN;
}

function getOptionalAmount(response: MarginApiResponse, keys: string[]): number {
    for (const key of keys) {
        const value = response[key];
        if (value === undefined || value === null || value === '') continue;
        return Number(value);
    }
    return 0;
}

function summarizeFields(response: object, keys: string[]): string {
    return keys.map(key => `${key}=${String(Reflect.get(response, key) ?? 'missing')}`).join(', ');
}

export function getCrudeMarginValues(
    order: CrudeMarginOrder,
    marginResponse: MarginApiResponse,
    limitsResponse: MarginApiResponse
): CrudeMarginValues {
    const required = getPositiveAmount(marginResponse, [
        'basket_margin',
        'margin_used',
        'marginusedtrade',
        'margin'
    ]);
    const cash = getOptionalAmount(limitsResponse, ['cash']);
    const payin = getOptionalAmount(limitsResponse, ['payin']);
    const collateral = getOptionalAmount(limitsResponse, ['collateral', 'collat']);
    const available = cash + payin + collateral;

    if (!Number.isFinite(required) || !Number.isFinite(available)) {
        const requestFields = ['exch', 'tsym', 'qty', 'prc', 'prd', 'trantype', 'prctyp'];
        const marginFields = ['basket_margin', 'margin_used', 'marginusedtrade', 'margin'];
        const limitsFields = ['cash', 'payin', 'collateral', 'collat'];
        throw new Error(
            `Shoonya returned invalid available/required margin values; request {${summarizeFields(order, requestFields)}}; `
            + `margin response {${summarizeFields(marginResponse, marginFields)}}; `
            + `limits response {${summarizeFields(limitsResponse, limitsFields)}}`
        );
    }
    return { required, available };
}
