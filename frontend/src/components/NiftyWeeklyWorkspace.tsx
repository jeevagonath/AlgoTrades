import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { AlertTriangle, BarChart3, Play, Power, Save, Shield, Square, X } from 'lucide-react';
import { niftyWeeklyApi } from '@/services/api.service';
import { socketService } from '@/services/socket.service';
import { NiftyFuturesPayoffChart } from '@/components/NiftyFuturesPayoffChart';

interface NiftyWeeklyConfig {
    MODE: 'VIRTUAL' | 'LIVE';
    MONTHLY_FUTURES_LOTS: number;
    ATM_PE_LOTS: number;
    ADDITIONAL_PE_LOTS: number;
    ADDITIONAL_PE_DISTANCE: number;
    ENTRY_DAYS_BEFORE_EXPIRY: number;
    PROFIT_TARGET: number;
    STOP_LOSS: number;
    EXPIRY_TYPE: 'WEEKLY';
    FUTURES_EXPIRY_TYPE: 'CURRENT_MONTH';
    ENTRY_TIME: string;
}

interface NiftyLeg {
    token: string;
    role: 'MONTHLY_FUTURES' | 'ATM_PE' | 'ADDITIONAL_PE';
    symbol: string;
    expiry: string;
    strike: number | null;
    entryPrice: number;
    ltp: number;
    quantity: number;
    openedQuantity: number;
    exitedQuantity: number;
    exitPrice: number;
}

interface EngineState {
    enabled: boolean;
    status: string;
    config: NiftyWeeklyConfig;
    nextWeeklyExpiry: string | null;
    entryDate: string | null;
    activeRun: {
        mode: 'VIRTUAL' | 'LIVE';
        weeklyExpiry: string;
        entryDate: string;
        createdAt: string;
        positions: NiftyLeg[];
        netPnl: number;
        realizedPnl: number;
        unrealizedPnl: number;
        estimatedCharges: number;
        reason: string;
    } | null;
    availableMargin: number;
    requiredMargin: number;
    lastError: string | null;
}

interface NiftyWeeklyPriceUpdate {
    weeklyExpiry: string;
    token: string;
    ltp: number;
    netPnl: number;
    realizedPnl: number;
    unrealizedPnl: number;
    estimatedCharges: number;
}

interface NiftyAnalyticsTrade {
    weeklyExpiry: string;
    status: string;
    mode: 'VIRTUAL' | 'LIVE';
    entryDate: string;
    createdAt: string;
    completedAt: string;
    grossPnl: number;
    realizedPnl: number;
    unrealizedPnl: number;
    charges: number;
    netPnl: number;
    reason: string;
}

interface NiftyAnalytics {
    summary: {
        totalTrades: number;
        grossPnl: number;
        netPnl: number;
        charges: number;
        wins: number;
        losses: number;
        winRate: number;
        bestTrade: number;
        worstTrade: number;
    };
    trades: NiftyAnalyticsTrade[];
}

interface StrategyLog {
    weekly_expiry: string | null;
    level: string;
    message: string;
    created_at: string;
    createdAt?: string;
}

const INITIAL_CONFIG: NiftyWeeklyConfig = {
    MODE: 'VIRTUAL',
    MONTHLY_FUTURES_LOTS: 1,
    ATM_PE_LOTS: 1,
    ADDITIONAL_PE_LOTS: 1,
    ADDITIONAL_PE_DISTANCE: 100,
    ENTRY_DAYS_BEFORE_EXPIRY: 4,
    PROFIT_TARGET: 5000,
    STOP_LOSS: 2500,
    EXPIRY_TYPE: 'WEEKLY',
    FUTURES_EXPIRY_TYPE: 'CURRENT_MONTH',
    ENTRY_TIME: '09:25'
};

const formatMoney = (value: number) => `₹${value.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
})}`;

const formatEntryDate = (value: string): string => {
    if (!value) return '—';
    const date = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleDateString('en-IN', {
        timeZone: 'UTC',
        day: '2-digit',
        month: 'short',
        year: 'numeric'
    });
};

const formatEntryTime = (value: string): string => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    });
};

const calculateLegPnl = (position: NiftyLeg): number => {
    const openedQuantity = Math.max(0, Number(position.openedQuantity) || 0);
    const exitedQuantity = Math.min(openedQuantity, Math.max(0, Number(position.exitedQuantity) || 0));
    const openQuantity = Math.max(0, openedQuantity - exitedQuantity);
    const entryPrice = Number(position.entryPrice) || 0;
    const exitPrice = Number(position.exitPrice) || entryPrice;
    const realizedPnl = (exitPrice - entryPrice) * exitedQuantity;
    const unrealizedPnl = (Number(position.ltp) - entryPrice) * openQuantity;
    return realizedPnl + unrealizedPnl;
};

export function NiftyWeeklyWorkspace() {
    const [engine, setEngine] = useState<EngineState | null>(null);
    const [config, setConfig] = useState<NiftyWeeklyConfig>(INITIAL_CONFIG);
    const [logs, setLogs] = useState<StrategyLog[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [startingVirtualEntry, setStartingVirtualEntry] = useState(false);
    const [startingLiveEntry, setStartingLiveEntry] = useState(false);
    const [analytics, setAnalytics] = useState<NiftyAnalytics | null>(null);
    const [showAnalytics, setShowAnalytics] = useState(false);
    const [loadingAnalytics, setLoadingAnalytics] = useState(false);
    const [error, setError] = useState('');
    const [marginLoading, setMarginLoading] = useState(false);
    const [marginError, setMarginError] = useState('');
    const activeRun = engine?.activeRun || null;
    const activeMode = engine?.activeRun?.mode || engine?.config.MODE || 'VIRTUAL';
    const futuresPosition = activeRun?.positions.find(position => position.role === 'MONTHLY_FUTURES');

    const refresh = useCallback(async () => {
        try {
            const [state, recentLogs] = await Promise.all([
                niftyWeeklyApi.getState(),
                niftyWeeklyApi.getLogs()
            ]);
            setEngine(state);
            setConfig(state.config);
            setLogs(recentLogs);
            setError('');
        } catch (requestError) {
            const message = requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        } finally {
            setLoading(false);
        }
    }, []);

    const refreshMargin = useCallback(async () => {
        setMarginLoading(true);
        try {
            const state = await niftyWeeklyApi.refreshMargin();
            setEngine(state);
            setConfig(state.config);
            setMarginError('');
        } catch (requestError) {
            const message = axios.isAxiosError(requestError)
                ? requestError.response?.data?.message || requestError.message
                : requestError instanceof Error ? requestError.message : String(requestError);
            setMarginError(message);
        } finally {
            setMarginLoading(false);
        }
    }, []);

    useEffect(() => {
        void refresh().then(() => refreshMargin());
        const timer = window.setInterval(() => { void refresh(); }, 15000);
        const handleState = (state: EngineState) => {
            setEngine(state);
            setConfig(state.config);
        };
        const handlePrice = (update: NiftyWeeklyPriceUpdate) => {
            setEngine(current => {
                const run = current?.activeRun;
                if (!current || !run || run.weeklyExpiry !== update.weeklyExpiry) return current;
                return {
                    ...current,
                    activeRun: {
                        ...run,
                        netPnl: update.netPnl,
                        realizedPnl: update.realizedPnl,
                        unrealizedPnl: update.unrealizedPnl,
                        estimatedCharges: update.estimatedCharges,
                        positions: run.positions.map(position => position.token === update.token
                            ? { ...position, ltp: update.ltp }
                            : position)
                    }
                };
            });
        };
        const handleLog = (log: StrategyLog) => setLogs(current => [{
            ...log,
            created_at: log.created_at || log.createdAt || new Date().toISOString()
        }, ...current].slice(0, 100));
        socketService.on('nifty_weekly_state', handleState);
        socketService.on('nifty_weekly_price', handlePrice);
        socketService.on('nifty_weekly_log', handleLog);
        return () => {
            window.clearInterval(timer);
            socketService.off('nifty_weekly_state', handleState);
            socketService.off('nifty_weekly_price', handlePrice);
            socketService.off('nifty_weekly_log', handleLog);
        };
    }, [refresh, refreshMargin]);

    const setNumeric = (key: keyof NiftyWeeklyConfig, value: string) => {
        setConfig(current => ({ ...current, [key]: Number(value) }));
    };

    const saveConfig = async () => {
        setSaving(true);
        try {
            const response = await niftyWeeklyApi.updateConfig(config);
            setEngine(response.data);
            setConfig(response.data.config);
            setError('');
        } catch (requestError) {
            const message = requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        } finally {
            setSaving(false);
        }
    };

    const enable = async () => {
        const prompt = activeMode === 'VIRTUAL'
            ? 'Start virtual paper trading? It will use live market quotes but will not submit broker orders.'
            : 'Arm LIVE trading? This can submit real orders to your connected Shoonya account.';
        if (!window.confirm(prompt)) return;
        try {
            const response = await niftyWeeklyApi.enable();
            setEngine(response.data);
            setError('');
        } catch (requestError) {
            const message = requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        }
    };

    const initiateVirtualEntry = async () => {
        if (!window.confirm(
            'Initiate a virtual trade now using the strategy entry logic? This bypasses the scheduled entry date/time, requires an active NSE session, and sends no broker orders.'
        )) return;
        setStartingVirtualEntry(true);
        try {
            const response = await niftyWeeklyApi.manualVirtualEntry();
            setEngine(response.data);
            setError('');
        } catch (requestError) {
            const message = axios.isAxiosError(requestError)
                ? requestError.response?.data?.message || requestError.message
                : requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        } finally {
            setStartingVirtualEntry(false);
        }
    };

    const initiateLiveEntry = async () => {
        if (!window.confirm(
            'Initiate a LIVE trade now using the strategy entry logic? This will submit real NIFTY monthly futures and weekly PE buy orders to Shoonya.'
        )) return;
        setStartingLiveEntry(true);
        try {
            const response = await niftyWeeklyApi.manualLiveEntry();
            setEngine(response.data);
            setError('');
        } catch (requestError) {
            const message = axios.isAxiosError(requestError)
                ? requestError.response?.data?.message || requestError.message
                : requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        } finally {
            setStartingLiveEntry(false);
        }
    };

    const switchMode = async (mode: 'VIRTUAL' | 'LIVE') => {
        if (mode === config.MODE) return;
        if (mode === 'LIVE' && !window.confirm(
            'Switch to LIVE mode? New entries will submit real orders to Shoonya after margin and contract validation.'
        )) return;
        setSaving(true);
        try {
            const response = await niftyWeeklyApi.updateConfig({ MODE: mode });
            setEngine(response.data);
            setConfig(response.data.config);
            setError('');
        } catch (requestError) {
            const message = axios.isAxiosError(requestError)
                ? requestError.response?.data?.message || requestError.message
                : requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        } finally {
            setSaving(false);
        }
    };

    const openAnalytics = async () => {
        setShowAnalytics(true);
        setLoadingAnalytics(true);
        try {
            const data = await niftyWeeklyApi.getAnalytics();
            setAnalytics(data);
        } catch (requestError) {
            const message = axios.isAxiosError(requestError)
                ? requestError.response?.data?.message || requestError.message
                : requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        } finally {
            setLoadingAnalytics(false);
        }
    };

    const disable = async () => {
        try {
            const response = await niftyWeeklyApi.disable();
            setEngine(response.data);
            setError('');
        } catch (requestError) {
            const message = requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        }
    };

    const exit = async () => {
        const prompt = activeRun?.mode === 'VIRTUAL'
            ? 'Close all open virtual positions at current live quotes?'
            : 'Send live exit orders for all open positions in this strategy?';
        if (!window.confirm(prompt)) return;
        try {
            const response = await niftyWeeklyApi.exit();
            setEngine(response.data);
            setError('');
        } catch (requestError) {
            const message = requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        }
    };

    const configLocked = Boolean(activeRun) || engine?.status === 'PREPARING';
    const pnl = activeRun?.netPnl || 0;

    return (
        <section className="space-y-6" aria-labelledby="nifty-weekly-title">
            <header className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm sm:flex-row sm:items-start sm:justify-between">
                <div>
                    <h1 id="nifty-weekly-title" className="text-2xl font-black tracking-tight text-foreground">
                        NIFTY Futures
                    </h1>
                    <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                        Dedicated engine and persistent portfolio, isolated from the existing NIFTY strategy.
                    </p>
                </div>
                <div className="flex flex-wrap gap-2">
                    <span className={`rounded-lg px-3 py-2 text-xs font-black ${activeMode === 'VIRTUAL'
                        ? 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200'
                        : 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200'}`}>
                        {activeMode === 'VIRTUAL' ? 'VIRTUAL PAPER' : 'LIVE ORDERS'}
                    </span>
                    <button
                        type="button"
                        onClick={() => void openAnalytics()}
                        className="inline-flex items-center gap-2 rounded-lg border border-violet-300 px-4 py-2 text-xs font-bold text-violet-700 hover:bg-violet-50 dark:border-violet-800 dark:text-violet-300 dark:hover:bg-violet-950/30"
                    >
                        <BarChart3 className="h-4 w-4" /> P&L analytics
                    </button>
                    {engine?.config.MODE === 'VIRTUAL' && !activeRun && (
                        <button
                            type="button"
                            onClick={() => void initiateVirtualEntry()}
                            disabled={loading || startingVirtualEntry || engine.status === 'SETUP_REQUIRED'}
                            className="inline-flex items-center gap-2 rounded-lg border border-sky-300 px-4 py-2 text-xs font-bold text-sky-800 hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-sky-800 dark:text-sky-200 dark:hover:bg-sky-900/20"
                        >
                            <Play className="h-4 w-4" /> {startingVirtualEntry ? 'Starting…' : 'Initiate virtual trade now'}
                        </button>
                    )}
                    {engine?.config.MODE === 'LIVE' && !activeRun && (
                        <button
                            type="button"
                            onClick={() => void initiateLiveEntry()}
                            disabled={loading || startingLiveEntry || engine.status === 'SETUP_REQUIRED'}
                            className="inline-flex items-center gap-2 rounded-lg border border-rose-300 px-4 py-2 text-xs font-bold text-rose-800 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-rose-800 dark:text-rose-200 dark:hover:bg-rose-900/20"
                        >
                            <Play className="h-4 w-4" /> {startingLiveEntry ? 'Submitting…' : 'Initiate live trade now'}
                        </button>
                    )}
                    {!engine?.enabled ? (
                        <button
                            type="button"
                            onClick={() => void enable()}
                            className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700"
                        >
                            <Play className="h-4 w-4" /> {activeMode === 'VIRTUAL' ? 'Start virtual trading' : 'Arm LIVE trading'}
                        </button>
                    ) : (
                        <button
                            type="button"
                            onClick={() => void disable()}
                            className="inline-flex items-center gap-2 rounded-lg border border-amber-300 px-4 py-2 text-xs font-bold text-amber-700 hover:bg-amber-50 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-900/20"
                        >
                            <Power className="h-4 w-4" /> Disable new entries
                        </button>
                    )}
                    {activeRun && engine?.status !== 'ENTERING' && (
                        <button
                            type="button"
                            onClick={() => void exit()}
                            className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-700"
                        >
                            <Square className="h-4 w-4" /> Exit this portfolio
                        </button>
                    )}
                </div>
            </header>

            <div className={`rounded-xl border p-4 text-sm ${activeMode === 'VIRTUAL'
                ? 'border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950/30 dark:text-sky-200'
                : 'border-rose-300 bg-rose-50 text-rose-900 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200'}`}>
                {activeMode === 'VIRTUAL'
                    ? 'Virtual paper mode: simulated fills use current live quotes. No real entry or exit orders are sent to Shoonya.'
                    : 'LIVE mode: entry and exit actions submit real orders to Shoonya. Verify the account and configuration before arming.'}
            </div>

            {(error || engine?.lastError) && (
                <div role="alert" className="flex items-start gap-3 rounded-xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{error || engine?.lastError}</span>
                </div>
            )}

            {engine?.status === 'SETUP_REQUIRED' && (
                <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                    Apply <code>backend/supabase/migrations/20261216_add_nifty_weekly_strategy.sql</code> before using this engine.
                </div>
            )}

            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
                <MetricCard label="Engine" value={loading ? 'Loading…' : engine?.status || 'Unavailable'} />
                <MetricCard
                    label={activeRun ? 'Active weekly expiry' : 'Next weekly expiry'}
                    value={activeRun?.weeklyExpiry || engine?.nextWeeklyExpiry || 'Waiting for expiry dates'}
                />
                <MetricCard label="Calculated entry date" value={engine?.entryDate || '—'} />
                <MetricCard
                    label="Portfolio net P&L (gross)"
                    value={activeRun ? formatMoney(pnl) : 'No open portfolio'}
                    className={pnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}
                />
            </div>

            <div className="grid gap-6 xl:grid-cols-[minmax(0,1.3fr)_minmax(340px,0.7fr)]">
                <div className="space-y-6">
                    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                        <div className="flex items-center justify-between border-b border-border p-4">
                            <div>
                                <h2 className="font-bold text-foreground">Current portfolio</h2>
                                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                    {activeRun ? `Weekly expiry ${activeRun.weeklyExpiry}` : 'No positions currently managed'}
                                </p>
                            </div>
                            <Shield className="h-5 w-5 text-blue-600 dark:text-blue-400" />
                        </div>
                        {activeRun ? (
                            <>
                                <div className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-4">
                                    <SmallMetric label="Realized" value={formatMoney(activeRun.realizedPnl)} />
                                    <SmallMetric label="Unrealized" value={formatMoney(activeRun.unrealizedPnl)} />
                                    <SmallMetric
                                        label="Est. charges incl. exit"
                                        value={formatMoney(activeRun.estimatedCharges)}
                                        note="Includes estimated close at current prices."
                                    />
                                    <SmallMetric label="Exit trigger" value={activeRun.reason || 'Target / stop'} />
                                </div>
                                <div className="overflow-x-auto">
                                    <table className="w-full min-w-[760px] text-left text-xs">
                                        <thead className="bg-background text-[10px] uppercase tracking-wider text-slate-500">
                                            <tr>
                                                <th className="px-4 py-3">Instrument</th>
                                                <th className="px-4 py-3">Expiry</th>
                                                <th className="px-4 py-3">Entry date</th>
                                                <th className="px-4 py-3">Entry time (IST)</th>
                                                <th className="px-4 py-3">Entry</th>
                                                <th className="px-4 py-3">LTP</th>
                                                <th className="px-4 py-3">Open quantity</th>
                                                <th className="px-4 py-3 text-right">P&amp;L</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {activeRun.positions.map(position => {
                                                const legPnl = calculateLegPnl(position);
                                                return (
                                                    <tr key={position.token} className="border-t border-border">
                                                        <td className="px-4 py-3 font-semibold text-foreground">{position.symbol}</td>
                                                        <td className="px-4 py-3 text-slate-500">{position.expiry}</td>
                                                        <td className="px-4 py-3">{formatEntryDate(activeRun.entryDate)}</td>
                                                        <td className="px-4 py-3">{formatEntryTime(activeRun.createdAt)}</td>
                                                        <td className="px-4 py-3">{formatMoney(position.entryPrice)}</td>
                                                        <td className="px-4 py-3">{formatMoney(position.ltp)}</td>
                                                        <td className="px-4 py-3">{position.quantity.toLocaleString('en-IN')}</td>
                                                        <td className={`px-4 py-3 text-right font-bold ${legPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                                                            {formatMoney(legPnl)}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                                {futuresPosition && (
                                    <NiftyFuturesPayoffChart
                                        position={futuresPosition}
                                        entryDate={activeRun.entryDate}
                                        createdAt={activeRun.createdAt}
                                    />
                                )}
                            </>
                        ) : (
                            <p className="p-5 text-sm text-slate-500 dark:text-slate-400">
                                The engine will select one current-month NIFTY future and two same-expiry weekly puts on the calculated entry day.
                            </p>
                        )}
                    </div>

                    <div className="rounded-xl border border-border bg-card shadow-sm">
                        <div className="border-b border-border p-4">
                            <h2 className="font-bold text-foreground">Engine activity</h2>
                        </div>
                        <div className="max-h-80 divide-y divide-border overflow-y-auto">
                            {logs.length ? logs.map((log, index) => (
                                <div key={`${log.created_at}-${index}`} className="flex gap-3 px-4 py-3 text-xs">
                                    <time className="shrink-0 text-slate-400">
                                        {new Date(log.created_at).toLocaleTimeString('en-IN', { hour12: false })}
                                    </time>
                                    <span className={log.level === 'error' ? 'text-rose-600 dark:text-rose-300' : 'text-slate-600 dark:text-slate-300'}>
                                        {log.message}
                                    </span>
                                </div>
                            )) : (
                                <p className="p-4 text-sm text-slate-500">No NIFTY weekly engine events recorded yet.</p>
                            )}
                        </div>
                    </div>
                </div>

                <div className="rounded-xl border border-border bg-card p-5 shadow-sm">
                    <div className="mb-4 flex items-center justify-between">
                        <div>
                            <h2 className="font-bold text-foreground">Strategy configuration</h2>
                            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                Active portfolios cannot switch modes. LIVE switching requires Shoonya login.
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={() => void saveConfig()}
                            disabled={saving || configLocked}
                            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-3 py-2 text-xs font-bold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            <Save className="h-4 w-4" /> {saving ? 'Saving…' : 'Save'}
                        </button>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                        <label className="col-span-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
                            Execution mode
                            <div className="mt-1 grid grid-cols-2 gap-2">
                                {(['VIRTUAL', 'LIVE'] as const).map(mode => (
                                    <button
                                        key={mode}
                                        type="button"
                                        onClick={() => void switchMode(mode)}
                                        disabled={configLocked || saving}
                                        className={`rounded-lg border px-3 py-2.5 text-sm font-black transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                                            config.MODE === mode
                                                ? mode === 'LIVE'
                                                    ? 'border-rose-500 bg-rose-50 text-rose-700 dark:bg-rose-950/30 dark:text-rose-300'
                                                    : 'border-sky-500 bg-sky-50 text-sky-700 dark:bg-sky-950/30 dark:text-sky-300'
                                                : 'border-border bg-background text-slate-500 hover:border-slate-400'
                                        }`}
                                    >
                                        {mode === 'VIRTUAL' ? 'Virtual' : 'Real (Shoonya)'}
                                    </button>
                                ))}
                            </div>
                        </label>
                        <ConfigNumber label="Monthly futures lots" value={config.MONTHLY_FUTURES_LOTS} onChange={value => setNumeric('MONTHLY_FUTURES_LOTS', value)} disabled={configLocked} />
                        <ConfigNumber label="ATM PE lots" value={config.ATM_PE_LOTS} onChange={value => setNumeric('ATM_PE_LOTS', value)} disabled={configLocked} />
                        <ConfigNumber label="Additional PE lots" value={config.ADDITIONAL_PE_LOTS} onChange={value => setNumeric('ADDITIONAL_PE_LOTS', value)} disabled={configLocked} />
                        <ConfigNumber label="Additional strike distance" value={config.ADDITIONAL_PE_DISTANCE} onChange={value => setNumeric('ADDITIONAL_PE_DISTANCE', value)} disabled={configLocked} />
                        <ConfigNumber label="Trading days before expiry" value={config.ENTRY_DAYS_BEFORE_EXPIRY} onChange={value => setNumeric('ENTRY_DAYS_BEFORE_EXPIRY', value)} disabled={configLocked} />
                        <ConfigNumber label="Entry window: 09:25-09:30 IST" value={config.ENTRY_TIME} onChange={value => setConfig(current => ({ ...current, ENTRY_TIME: value }))} disabled={configLocked} type="time" />
                        <ConfigNumber label="Profit target (₹)" value={config.PROFIT_TARGET} onChange={value => setNumeric('PROFIT_TARGET', value)} disabled={configLocked} />
                        <ConfigNumber label="Maximum loss (₹)" value={config.STOP_LOSS} onChange={value => setNumeric('STOP_LOSS', value)} disabled={configLocked} />
                        <div className="col-span-2 grid grid-cols-2 gap-3">
                            <ConfigStatic label="Options expiry" value={config.EXPIRY_TYPE} />
                            <ConfigStatic label="Futures expiry" value={config.FUTURES_EXPIRY_TYPE} />
                        </div>
                    </div>
                    <div className="mt-4 rounded-lg bg-background p-3 text-[11px] leading-5 text-slate-500 dark:text-slate-400">
                    Virtual mode estimates charges and simulates fills at live quotes without broker orders. Live mode uses broker margin checks and submits real orders. Disable stops future entries but keeps open positions monitored.
                    </div>
                    {engine && (
                        <div className="mt-4 grid grid-cols-2 gap-3">
                        <SmallMetric label="Available margin" value={marginLoading ? 'Refreshing…' : marginError ? 'Unavailable' : formatMoney(engine.availableMargin)} />
                        <SmallMetric label="Required margin" value={marginLoading ? 'Refreshing…' : marginError ? 'Unavailable' : formatMoney(engine.requiredMargin)} />
                        </div>
                    )}
                    {marginError && <p className="mt-2 text-xs font-medium text-amber-600">{marginError}</p>}
                </div>
            </div>
            {showAnalytics && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4" role="dialog" aria-modal="true">
                    <div className="max-h-[90vh] w-full max-w-5xl overflow-y-auto rounded-2xl border border-border bg-card shadow-2xl">
                        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-border bg-card px-5 py-4">
                            <div>
                                <h2 className="text-lg font-black text-foreground">NIFTY P&amp;L Analytics</h2>
                                <p className="mt-1 text-xs text-slate-500">Completed and active strategy trades</p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowAnalytics(false)}
                                className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                                aria-label="Close P&L analytics"
                            >
                                <X className="h-5 w-5" />
                            </button>
                        </div>

                        {loadingAnalytics ? (
                            <div className="p-10 text-center text-sm text-slate-500">Loading trade analytics…</div>
                        ) : analytics ? (
                            <div className="space-y-5 p-5">
                                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                                    <SmallMetric label="Total trades" value={String(analytics.summary.totalTrades)} />
                                    <SmallMetric label="Gross P&L" value={formatMoney(analytics.summary.grossPnl)} />
                                    <SmallMetric label="Net P&L" value={formatMoney(analytics.summary.netPnl)} />
                                    <SmallMetric label="Estimated charges" value={formatMoney(analytics.summary.charges)} />
                                    <SmallMetric label="Wins" value={String(analytics.summary.wins)} />
                                    <SmallMetric label="Losses" value={String(analytics.summary.losses)} />
                                    <SmallMetric label="Win rate" value={`${analytics.summary.winRate.toFixed(1)}%`} />
                                    <SmallMetric label="Best / worst" value={`${formatMoney(analytics.summary.bestTrade)} / ${formatMoney(analytics.summary.worstTrade)}`} />
                                </div>

                                <div className="overflow-x-auto rounded-xl border border-border">
                                    <table className="w-full min-w-[900px] text-left text-xs">
                                        <thead className="bg-background text-[10px] uppercase tracking-wider text-slate-500">
                                            <tr>
                                                <th className="px-4 py-3">Expiry</th>
                                                <th className="px-4 py-3">Mode</th>
                                                <th className="px-4 py-3">Entry date</th>
                                                <th className="px-4 py-3">Entry time</th>
                                                <th className="px-4 py-3">Status</th>
                                                <th className="px-4 py-3 text-right">Realized</th>
                                                <th className="px-4 py-3 text-right">Unrealized</th>
                                                <th className="px-4 py-3 text-right">Charges</th>
                                                <th className="px-4 py-3 text-right">Net P&amp;L</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {analytics.trades.length ? analytics.trades.map(trade => (
                                                <tr key={trade.weeklyExpiry} className="border-t border-border">
                                                    <td className="px-4 py-3 font-semibold text-foreground">{formatEntryDate(trade.weeklyExpiry)}</td>
                                                    <td className="px-4 py-3">
                                                        <span className={trade.mode === 'LIVE' ? 'font-bold text-rose-600' : 'font-bold text-sky-600'}>
                                                            {trade.mode}
                                                        </span>
                                                    </td>
                                                    <td className="px-4 py-3">{formatEntryDate(trade.entryDate)}</td>
                                                    <td className="px-4 py-3">{formatEntryTime(trade.createdAt)}</td>
                                                    <td className="px-4 py-3">{trade.status}</td>
                                                    <td className="px-4 py-3 text-right">{formatMoney(trade.realizedPnl)}</td>
                                                    <td className={`px-4 py-3 text-right ${trade.unrealizedPnl >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                                                        {formatMoney(trade.unrealizedPnl)}
                                                    </td>
                                                    <td className="px-4 py-3 text-right">{formatMoney(trade.charges)}</td>
                                                    <td className={`px-4 py-3 text-right font-black ${trade.netPnl >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                                                        {formatMoney(trade.netPnl)}
                                                    </td>
                                                </tr>
                                            )) : (
                                                <tr>
                                                    <td colSpan={9} className="px-4 py-8 text-center text-slate-500">
                                                        No completed or active NIFTY trades found.
                                                    </td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        ) : (
                            <div className="p-10 text-center text-sm text-slate-500">P&amp;L analytics unavailable.</div>
                        )}
                    </div>
                </div>
            )}
        </section>
    );
}

function MetricCard({ label, value, className = '' }: { label: string; value: string; className?: string }) {
    return (
        <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">{label}</div>
            <div className={`mt-2 text-lg font-black ${className || 'text-foreground'}`}>{value}</div>
        </div>
    );
}

function SmallMetric({ label, value, note }: { label: string; value: string; note?: string }) {
    return (
        <div className="rounded-lg bg-background p-3">
            <div className="text-[10px] uppercase tracking-wide text-slate-400">{label}</div>
            <div className="mt-1 truncate text-sm font-bold text-foreground">{value}</div>
            {note && <div className="mt-1 text-[10px] text-slate-500">{note}</div>}
        </div>
    );
}

function ConfigNumber({
    label,
    value,
    onChange,
    disabled,
    type = 'number'
}: {
    label: string;
    value: number | string;
    onChange: (value: string) => void;
    disabled: boolean;
    type?: 'number' | 'time';
}) {
    return (
        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
            {label}
            <input
                type={type}
                min={type === 'number' ? 1 : undefined}
                value={value}
                onChange={event => onChange(event.target.value)}
                disabled={disabled}
                className="mt-1.5 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-blue-500 disabled:opacity-50"
            />
        </label>
    );
}

function ConfigStatic({ label, value }: { label: string; value: string }) {
    return (
        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
            {label}
            <select
                value={value}
                disabled
                className="mt-1.5 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground opacity-70"
            >
                <option>{value}</option>
            </select>
        </label>
    );
}
