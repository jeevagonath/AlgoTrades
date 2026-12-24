import { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarDays, RefreshCw } from 'lucide-react';
import { CalendarHeatmap } from '@/components/CalendarHeatmap';
import { niftyWeeklyApi, strategyApi } from '@/services/api.service';
import { calculateChargesForTrade } from '@/utils/chargesCalculator';

interface ConsolidatedTrade {
    id: string;
    date: string;
    strategy: string;
    mode: string;
    status: string;
    instrument: string;
    direction: string;
    entryPrice: number | null;
    exitPrice: number | null;
    quantity: number | null;
    pnl: number;
    charges: number;
    netPnl: number;
    reason: string;
}

interface TradeHistoryRecord {
    id: string;
    exit_time: string;
    pnl: number;
    is_virtual: boolean;
    position_history_log?: Array<Record<string, unknown>>;
    strategy?: string | null;
    instrument?: string | null;
    symbol?: string | null;
    direction?: string | null;
    entry_price?: number | null;
    exit_price?: number | null;
    quantity?: number | null;
    status?: string;
    reason?: string | null;
}

interface WeeklyAnalyticsTrade {
    weeklyExpiry: string;
    status: string;
    mode: string;
    entryDate: string;
    createdAt: string;
    completedAt: string;
    grossPnl: number;
    charges: number;
    netPnl: number;
    reason: string;
}

interface DailyPnL {
    date: string;
    pnl: number;
    tradeCount: number;
    tradeIds: string[];
}

const getDateKey = (date: Date): string => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const getTradeDate = (value: string | null | undefined): string => {
    if (!value) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : getDateKey(date);
};

const numberOrZero = (value: unknown): number => {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
};

const formatMoney = (value: number, signed = true): string => {
    const sign = signed ? (value >= 0 ? '+' : '-') : '';
    return `${sign}₹${Math.abs(value).toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    })}`;
};

const formatStrategy = (strategy: string | null | undefined): string => {
    if (strategy === 'NIFTY_OPTIONS') return 'NIFTY Options';
    if (strategy === 'CRUDE_OIL_5PM_BREAKOUT') return 'Crude Futures';
    if (strategy === 'CRUDE_OIL_OPTIONS_5PM_BREAKOUT') return 'Crude Options';
    return strategy || 'NIFTY Options';
};

const dateLabel = (date: string): string => {
    if (!date) return '';
    return new Date(`${date}T00:00:00`).toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
    });
};

export default function AllStrategiesPnl() {
    const [startDate, setStartDate] = useState(() => {
        const start = new Date();
        start.setMonth(start.getMonth() - 6);
        return getDateKey(start);
    });
    const [endDate, setEndDate] = useState(() => getDateKey(new Date()));
    const [trades, setTrades] = useState<ConsolidatedTrade[]>([]);
    const [selectedDate, setSelectedDate] = useState('');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    const fetchTrades = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const params = new URLSearchParams({ startDate, endDate });
            const historyResponse = await fetch(
                `${strategyApi.BASE_URL}/analytics/trade-history?${params.toString()}`
            );
            if (!historyResponse.ok) {
                throw new Error(`Could not load trade history (${historyResponse.status})`);
            }
            const [historyResult, weeklyResult] = await Promise.all([
                historyResponse.json(),
                niftyWeeklyApi.getAnalytics()
            ]);
            if (historyResult.status !== 'success') {
                throw new Error(historyResult.message || 'Could not load trade history');
            }

            const legacyTrades: ConsolidatedTrade[] = (historyResult.data as TradeHistoryRecord[] || []).map(trade => {
                const pnl = numberOrZero(trade.pnl);
                const positionHistory = Array.isArray(trade.position_history_log)
                    ? trade.position_history_log
                    : [];
                const charges = positionHistory.length
                    ? calculateChargesForTrade(positionHistory).total
                    : 0;
                const timestamp = trade.exit_time || '';
                return {
                    id: `history-${trade.id}`,
                    date: getTradeDate(timestamp),
                    strategy: formatStrategy(trade.strategy),
                    mode: trade.is_virtual ? 'Virtual' : 'Live',
                    status: trade.status || 'COMPLETE',
                    instrument: [trade.instrument, trade.symbol].filter(Boolean).join(' · ') || '—',
                    direction: trade.direction || '—',
                    entryPrice: trade.entry_price == null ? null : numberOrZero(trade.entry_price),
                    exitPrice: trade.exit_price == null ? null : numberOrZero(trade.exit_price),
                    quantity: trade.quantity == null ? null : numberOrZero(trade.quantity),
                    pnl,
                    charges,
                    netPnl: pnl - charges,
                    reason: trade.reason || ''
                };
            }).filter(trade => trade.date >= startDate && trade.date <= endDate);

            const weeklyTrades: ConsolidatedTrade[] = ((weeklyResult?.trades || []) as WeeklyAnalyticsTrade[])
                .map((trade, index) => {
                    const pnl = numberOrZero(trade.grossPnl);
                    const charges = numberOrZero(trade.charges);
                    return {
                        id: `nifty-weekly-${trade.weeklyExpiry || index}`,
                        date: getTradeDate(trade.entryDate || trade.completedAt || trade.createdAt),
                        strategy: 'NIFTY Futures',
                        mode: trade.mode === 'LIVE' ? 'Live' : 'Virtual',
                        status: trade.status || '—',
                        instrument: `Weekly expiry ${trade.weeklyExpiry || '—'}`,
                        direction: '—',
                        entryPrice: null,
                        exitPrice: null,
                        quantity: null,
                        pnl,
                        charges,
                        netPnl: pnl - charges,
                        reason: trade.reason || ''
                    };
                })
                .filter(trade => trade.date >= startDate && trade.date <= endDate);

            setTrades([...legacyTrades, ...weeklyTrades].sort((a, b) =>
                b.date.localeCompare(a.date) || b.id.localeCompare(a.id)
            ));
            setSelectedDate('');
        } catch (requestError) {
            const message = requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
            setTrades([]);
        } finally {
            setLoading(false);
        }
    }, [startDate, endDate]);

    useEffect(() => {
        if (startDate && endDate) void fetchTrades();
    }, [startDate, endDate, fetchTrades]);

    const dailyPnL = useMemo<DailyPnL[]>(() => {
        const grouped = new Map<string, DailyPnL>();
        trades.forEach(trade => {
            const day = grouped.get(trade.date) || {
                date: trade.date,
                pnl: 0,
                tradeCount: 0,
                tradeIds: []
            };
            day.pnl += trade.netPnl;
            day.tradeCount += 1;
            day.tradeIds.push(trade.id);
            grouped.set(trade.date, day);
        });
        return Array.from(grouped.values()).sort((a, b) => a.date.localeCompare(b.date));
    }, [trades]);

    const totals = useMemo(() => {
        const grossPnl = trades.reduce((total, trade) => total + trade.pnl, 0);
        const charges = trades.reduce((total, trade) => total + trade.charges, 0);
        const profits = trades.reduce((total, trade) => total + Math.max(0, trade.pnl), 0);
        const losses = trades.reduce((total, trade) => total + Math.min(0, trade.pnl), 0);
        return { grossPnl, charges, profits, losses, netPnl: grossPnl - charges };
    }, [trades]);

    const selectedTrades = selectedDate
        ? trades.filter(trade => trade.date === selectedDate)
        : [];
    const selectedTotals = selectedTrades.reduce((total, trade) => ({
        profits: total.profits + Math.max(0, trade.pnl),
        losses: total.losses + Math.min(0, trade.pnl),
        charges: total.charges + trade.charges,
        netPnl: total.netPnl + trade.netPnl
    }), { profits: 0, losses: 0, charges: 0, netPnl: 0 });

    const summaryCards = [
        {
            label: 'Total Profits',
            value: totals.profits,
            cardClass: 'border-emerald-500/30',
            labelClass: 'text-emerald-600 dark:text-emerald-400',
            valueClass: 'text-emerald-600 dark:text-emerald-400'
        },
        {
            label: 'Total Losses',
            value: totals.losses,
            cardClass: 'border-rose-500/30',
            labelClass: 'text-rose-600 dark:text-rose-400',
            valueClass: 'text-rose-600 dark:text-rose-400'
        },
        {
            label: 'Charges & Taxes',
            value: -totals.charges,
            cardClass: 'border-orange-500/30',
            labelClass: 'text-orange-600 dark:text-orange-400',
            valueClass: 'text-orange-600 dark:text-orange-400'
        },
        {
            label: 'Net Realized P&L',
            value: totals.netPnl,
            cardClass: 'border-blue-500/30',
            labelClass: 'text-blue-600 dark:text-blue-400',
            valueClass: totals.netPnl >= 0 ? 'text-blue-600 dark:text-blue-400' : 'text-rose-600 dark:text-rose-400'
        }
    ];

    return (
        <div className="space-y-6">
            <header>
                <h1 className="text-2xl font-black text-foreground">All Strategies P&amp;L</h1>
                <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                    Consolidated trade performance across strategies. Select a calendar day to inspect its trades.
                </p>
            </header>

            <div className="flex flex-col gap-3 rounded-xl border border-border bg-background p-4 dark:bg-slate-900/50 sm:flex-row sm:items-center">
                <CalendarDays className="hidden h-5 w-5 text-blue-600 sm:block" />
                <label className="flex flex-wrap items-center gap-2 text-sm font-bold text-slate-600 dark:text-slate-400">
                    Date from:
                    <input
                        type="date"
                        value={startDate}
                        max={endDate}
                        onChange={event => setStartDate(event.target.value)}
                        className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground"
                    />
                </label>
                <span className="hidden text-slate-400 sm:inline">–</span>
                <label className="flex flex-wrap items-center gap-2 text-sm font-bold text-slate-600 dark:text-slate-400">
                    To:
                    <input
                        type="date"
                        value={endDate}
                        min={startDate}
                        onChange={event => setEndDate(event.target.value)}
                        className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground"
                    />
                </label>
                <button
                    type="button"
                    onClick={() => void fetchTrades()}
                    disabled={loading}
                    className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-blue-700 disabled:opacity-60 sm:ml-auto"
                >
                    <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
                    Refresh
                </button>
            </div>

            {error && (
                <div role="alert" className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-700 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-300">
                    Unable to load consolidated analytics: {error}
                </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {summaryCards.map(card => (
                    <div key={card.label} className={`rounded-xl border ${card.cardClass} bg-card p-4 shadow-sm`}>
                        <div className={`mb-1 text-[10px] font-black uppercase tracking-widest ${card.labelClass}`}>
                            {card.label}
                        </div>
                        <div className={`text-2xl font-black tabular-nums ${card.valueClass}`}>
                            {formatMoney(card.value)}
                        </div>
                    </div>
                ))}
            </div>

            <CalendarHeatmap
                data={dailyPnL}
                startDate={startDate}
                endDate={endDate}
                onDateClick={date => setSelectedDate(date)}
            />

            <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
                    <div>
                        <h2 className="font-bold text-foreground">
                            {selectedDate ? `Trades on ${dateLabel(selectedDate)}` : 'Trades in selected date range'}
                        </h2>
                        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                            {selectedDate
                                ? `${selectedTrades.length} trade${selectedTrades.length === 1 ? '' : 's'}`
                                : `${trades.length} trade${trades.length === 1 ? '' : 's'} across all strategies`}
                        </p>
                    </div>
                    {selectedDate ? (
                        <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm font-bold tabular-nums">
                            <span className="text-emerald-600 dark:text-emerald-400">Profit {formatMoney(selectedTotals.profits)}</span>
                            <span className="text-rose-600 dark:text-rose-400">Loss {formatMoney(selectedTotals.losses)}</span>
                            <span className="text-orange-600 dark:text-orange-400">Charges {formatMoney(-selectedTotals.charges)}</span>
                            <span className={selectedTotals.netPnl >= 0 ? 'text-blue-600 dark:text-blue-400' : 'text-rose-600 dark:text-rose-400'}>
                                Net {formatMoney(selectedTotals.netPnl)}
                            </span>
                        </div>
                    ) : (
                        <div className={`text-lg font-black tabular-nums ${totals.netPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                            Net P&amp;L {formatMoney(totals.netPnl)}
                        </div>
                    )}
                </div>
                {loading ? (
                    <div className="px-5 py-10 text-center text-sm text-slate-500">Loading strategy trades…</div>
                ) : selectedTrades.length || (!selectedDate && trades.length) ? (
                    <div className="overflow-x-auto">
                        <table className="w-full min-w-[900px] text-left text-xs">
                            <thead className="bg-background text-[10px] uppercase tracking-wider text-slate-500">
                                <tr>
                                    <th className="px-4 py-3">Date</th>
                                    <th className="px-4 py-3">Strategy</th>
                                    <th className="px-4 py-3">Instrument</th>
                                    <th className="px-4 py-3">Mode / Status</th>
                                    <th className="px-4 py-3 text-right">Gross P&amp;L</th>
                                    <th className="px-4 py-3 text-right">Charges</th>
                                    <th className="px-4 py-3 text-right">Net P&amp;L</th>
                                    <th className="px-4 py-3">Exit reason</th>
                                </tr>
                            </thead>
                            <tbody>
                                {(selectedDate ? selectedTrades : trades).map(trade => (
                                    <tr key={trade.id} className="border-t border-border">
                                        <td className="whitespace-nowrap px-4 py-3">{dateLabel(trade.date)}</td>
                                        <td className="px-4 py-3 font-semibold text-foreground">{trade.strategy}</td>
                                        <td className="px-4 py-3">{trade.instrument}</td>
                                        <td className="px-4 py-3 whitespace-nowrap">{trade.mode} · {trade.status}</td>
                                        <td className={`px-4 py-3 text-right font-mono font-bold ${trade.pnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                                            {formatMoney(trade.pnl)}
                                        </td>
                                        <td className="px-4 py-3 text-right font-mono text-orange-600 dark:text-orange-400">
                                            {formatMoney(-trade.charges)}
                                        </td>
                                        <td className={`px-4 py-3 text-right font-mono font-bold ${trade.netPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                                            {formatMoney(trade.netPnl)}
                                        </td>
                                        <td className="px-4 py-3">{trade.reason || '—'}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : (
                    <div className="px-5 py-10 text-center text-sm text-slate-500">
                        {selectedDate
                            ? 'No strategy trades were recorded for this day.'
                            : 'No completed trades are available for this date range.'}
                    </div>
                )}
            </section>
        </div>
    );
}
