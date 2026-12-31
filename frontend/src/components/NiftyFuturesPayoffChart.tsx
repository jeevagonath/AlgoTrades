import { useMemo } from 'react';
import {
    CartesianGrid,
    Line,
    LineChart,
    ReferenceLine,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis
} from 'recharts';

interface NiftyFuturesPosition {
    symbol: string;
    expiry: string;
    entryPrice: number;
    ltp: number;
    openedQuantity: number;
    exitedQuantity: number;
}

interface NiftyFuturesPayoffChartProps {
    position: NiftyFuturesPosition;
    entryDate: string;
    createdAt: string;
}

const formatMoney = (value: number) => `₹${value.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
})}`;

export function NiftyFuturesPayoffChart({
    position,
    entryDate,
    createdAt
}: NiftyFuturesPayoffChartProps) {
    const entryPrice = Number(position.entryPrice);
    const currentPrice = Number(position.ltp);
    const openedQuantity = Math.max(0, Number(position.openedQuantity) || 0);
    const exitedQuantity = Math.min(openedQuantity, Math.max(0, Number(position.exitedQuantity) || 0));
    const openQuantity = openedQuantity - exitedQuantity;

    const chartData = useMemo(() => {
        if (!Number.isFinite(entryPrice) || entryPrice <= 0
            || !Number.isFinite(currentPrice) || currentPrice <= 0
            || openQuantity <= 0) {
            return [];
        }

        const minPrice = Math.min(entryPrice, currentPrice) * 0.95;
        const maxPrice = Math.max(entryPrice, currentPrice) * 1.05;
        const points = Array.from({ length: 41 }, (_, index) => {
            const price = minPrice + ((maxPrice - minPrice) * index) / 40;
            return { price, pnl: (price - entryPrice) * openQuantity };
        });

        points.push(
            { price: entryPrice, pnl: 0 },
            { price: currentPrice, pnl: (currentPrice - entryPrice) * openQuantity }
        );
        return points.sort((a, b) => a.price - b.price);
    }, [currentPrice, entryPrice, openQuantity]);

    const currentPnl = (currentPrice - entryPrice) * openQuantity;
    const entryTime = createdAt
        ? new Date(createdAt).toLocaleTimeString('en-IN', {
            timeZone: 'Asia/Kolkata',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        })
        : '—';

    if (chartData.length === 0) return null;

    return (
        <section className="border-t border-border p-4" aria-label="NIFTY futures payoff chart">
            <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h3 className="font-bold text-foreground">NIFTY Futures payoff</h3>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        Open-position gross P&amp;L by futures price · excludes options, realized P&amp;L, and charges
                    </p>
                </div>
                <span className="rounded-md bg-blue-50 px-2 py-1 text-[10px] font-bold text-blue-700 dark:bg-blue-900/30 dark:text-blue-300">
                    LONG FUTURES
                </span>
            </div>

            <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                <Detail label="Contract" value={position.symbol} />
                <Detail label="Expiry" value={position.expiry || '—'} />
                <Detail label="Entry date / time" value={`${entryDate || '—'} · ${entryTime}`} />
                <Detail label="Entry price" value={formatMoney(entryPrice)} />
                <Detail label="Live price" value={formatMoney(currentPrice)} />
                <Detail label="Open qty" value={openQuantity.toLocaleString('en-IN')} />
            </div>

            <div className="h-72 w-full">
                <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={chartData} margin={{ top: 8, right: 16, bottom: 8, left: 8 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#64748b" opacity={0.2} />
                        <XAxis
                            type="number"
                            dataKey="price"
                            domain={['dataMin', 'dataMax']}
                            tickFormatter={(value: number) => value.toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                            tick={{ fill: '#94a3b8', fontSize: 10 }}
                            tickLine={false}
                            axisLine={false}
                            label={{ value: 'NIFTY futures price (₹)', position: 'insideBottom', offset: -4, fill: '#94a3b8', fontSize: 10 }}
                        />
                        <YAxis
                            tickFormatter={(value: number) => `₹${value.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`}
                            tick={{ fill: '#94a3b8', fontSize: 10 }}
                            tickLine={false}
                            axisLine={false}
                            width={82}
                        />
                        <Tooltip
                            contentStyle={{
                                backgroundColor: '#0f172a',
                                borderColor: '#334155',
                                borderRadius: '8px',
                                color: '#f8fafc'
                            }}
                            formatter={(value) => [formatMoney(Number(value)), 'Open-position P&L']}
                            labelFormatter={(value) => `Futures price: ${formatMoney(Number(value))}`}
                        />
                        <ReferenceLine y={0} stroke="#94a3b8" strokeDasharray="4 4" />
                        <ReferenceLine x={entryPrice} stroke="#f59e0b" strokeDasharray="4 4" />
                        <ReferenceLine x={currentPrice} stroke="#38bdf8" strokeDasharray="4 4" />
                        <Line
                            type="linear"
                            dataKey="pnl"
                            name="Open-position P&L"
                            stroke={currentPnl >= 0 ? '#10b981' : '#f43f5e'}
                            strokeWidth={2.5}
                            dot={false}
                            activeDot={{ r: 5 }}
                        />
                    </LineChart>
                </ResponsiveContainer>
            </div>
            <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs">
                <span className="text-slate-500 dark:text-slate-400">Break-even: {formatMoney(entryPrice)}</span>
                <span className={`font-bold ${currentPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                    Current open P&amp;L: {formatMoney(currentPnl)}
                </span>
            </div>
        </section>
    );
}

function Detail({ label, value }: { label: string; value: string }) {
    return (
        <div className="min-w-0 rounded-lg bg-background/70 p-3">
            <div className="text-[9px] font-bold uppercase tracking-wider text-slate-500">{label}</div>
            <div className="mt-1 truncate text-xs font-semibold text-foreground" title={value}>{value}</div>
        </div>
    );
}
