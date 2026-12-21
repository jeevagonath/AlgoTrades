interface AdjustmentPosition {
    token: string;
    side: string;
}

export function isDuplicateAdjustmentTarget(
    targetToken: string,
    positions: readonly AdjustmentPosition[],
    inFlightTargets: ReadonlySet<string>
): boolean {
    return inFlightTargets.has(targetToken)
        || positions.some(position => String(position.token) === targetToken && position.side === 'BUY');
}
