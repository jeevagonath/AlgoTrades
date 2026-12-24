type ErrorRecord = Record<string, unknown>;

function isRecord(value: unknown): value is ErrorRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string | null {
    if (typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value))) return null;
    const text = String(value).trim();
    return text ? text : null;
}

export function getErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    if (!isRecord(error)) return String(error);

    const response = isRecord(error.response) ? error.response : null;
    const responseData = response && isRecord(response.data) ? response.data : null;
    const candidates = [
        error.emsg,
        responseData?.emsg,
        responseData?.message,
        typeof response?.data === 'string' ? response.data : null,
        error.message,
        error.description,
        error.error
    ];
    for (const candidate of candidates) {
        const text = readText(candidate);
        if (text) return text;
    }

    const details = [
        readText(error.stat) ? `stat=${readText(error.stat)}` : null,
        readText(error.code) ? `code=${readText(error.code)}` : null,
        readText(error.status) ? `status=${readText(error.status)}` : null
    ].filter((detail): detail is string => detail !== null);
    return details.length
        ? `API error (${details.join(', ')})`
        : 'An error object was returned without a readable message';
}
