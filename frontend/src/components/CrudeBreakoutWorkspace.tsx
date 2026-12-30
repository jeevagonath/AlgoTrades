

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Activity, Clock3, Play, Power, Save, Shield, Square } from 'lucide-react';
import { crudeBreakoutApi } from '@/services/api.service';
import { socketService } from '@/services/socket.service';

type CrudeInstrument = 'CRUDEOIL' | 'CRUDEOILM';
type ExecutionMode = 'VIRTUAL' | 'LIVE';

interface SessionOverride {
    isTradingDay: boolean;
    openTime: string;
    closeTime: string;
    squareOffTime?: string;
}

interface CrudeConfig {
    MODE: ExecutionMode;
    INSTRUMENT: CrudeInstrument;
    LOTS: number;
    ENTRY_START_TIME: string;
    REFERENCE_START_TIME: string;
    REFERENCE_END_TIME: string;
    TARGET_MULTIPLIER: number;
    MAX_TRADES_PER_DAY: 2;
    SESSION_OPEN_TIME: string;
    SESSION_CLOSE_TIME: string;
    SQUARE_OFF_TIME: string;
    SESSION_OVERRIDES: Record<string, SessionOverride>;
}

interface CrudeTradeRecord {
    tradeId: string;
    direction: 'BUY' | 'SELL';
    status: string;
    mode: ExecutionMode;
    instrument: CrudeInstrument;
    symbol: string;
    triggerPrice: number;
    estimatedRisk: number;
    requestedQuantity: number;
    entryPrice: number;
    stopLoss: number;
    target: number;
    initialStopLoss: number;
    initialTarget: number;
    entryTime: string;
    levelHistory: CrudeLevelSnapshot[];
    exitPrice: number;
    exitReason: string;
    realizedPnl: number;
    unrealizedPnl: number;
    createdAt: string;
    completedAt: string | null;
    error: string | null;
}

interface CrudeDay {
    tradeDate: string;
    status: string;
    tradeInitiated: boolean;
    tradeId?: string;
    mode: ExecutionMode;
    instrument: CrudeInstrument;
    contract: { token: string; symbol: string; expiry: string; lotSize: number } | null;
    reference: { high: number; low: number; range: number } | null;
    referencePreview?: { high: number; low: number; range: number; updatedAt: string } | null;
    confirmationCandle?: {
        time: number;
        direction: 'BUY' | 'SELL';
        high: number;
        low: number;
        close: number;
        confirmed: boolean;
    } | null;
    direction: 'BUY' | 'SELL' | null;
    trades?: CrudeTradeRecord[];
    breakoutStatus: string;
    triggerPrice: number;
    estimatedRisk: number;
    requiredMargin: number;
    availableMargin: number;
    marginError?: string | null;
    requestedQuantity: number;
    openQuantity: number;
    entryPrice: number;
    stopLoss: number;
    target: number;
    initialStopLoss?: number;
    initialTarget?: number;
    trailingActive?: boolean;
    levelHistory?: CrudeLevelSnapshot[];
    currentPrice: number;
    lastPriceAt: string;
    priceSource?: 'WEBSOCKET' | 'REST' | null;
    entryOrder: { status: string; orderId?: string } | null;
    exitPrice: number;
    exitReason: string;
    realizedPnl: number;
    unrealizedPnl: number;
    error: string | null;
}

interface CrudeLevelSnapshot {
    at: string;
    reason: string;
    stopLoss: number;
    target: number;
}

interface CrudeEngine {
    enabled: boolean;
    status: string;
    config: CrudeConfig;
    tradeDate: string;
    day: CrudeDay | null;
    lastError: string | null;
}

interface CrudeHistoryRow {
    trade_date: string;
    status: string;
    trade_initiated: boolean;
    data: CrudeDay;
}

interface StrategyLog {
    trade_date: string | null;
    level: string;
    message: string;
    created_at: string;
    createdAt?: string;
}

function getStrategyMonitoringStatus(engine: CrudeEngine | null, day: CrudeDay | null): string {
    if (day?.status === 'ENTERING') return 'Entry order in progress';
    if (day?.status === 'ACTIVE') return 'Managing open position';
    if (day?.status === 'EXITING') return 'Managing exit orders';
    if (day?.status === 'COMPLETE') return 'Trade complete';
    if (day?.status === 'REJECTED') return 'Entry rejected';
    if (day?.status === 'NO_TRADE') return 'No trade today';
    if (!engine?.enabled) return 'New entries disabled';
    if (day?.reference) return 'Monitoring MCX price for breakout';
    if (day?.breakoutStatus.includes('Building')) return 'Tracking reference candle; price feed active';
    if (day?.breakoutStatus.includes('Confirming')) return 'Confirming completed reference candle';
    return 'Waiting for 17:00 IST reference candle';
}

function getBreakoutDisplayStatus(day: CrudeDay | null): string {
    if (!day?.reference) return 'Breakout checks start after reference confirms';
    if (day.direction) return `${day.direction} breakout at ${day.triggerPrice.toFixed(2)}`;
    return day.breakoutStatus;
}

const INITIAL_CONFIG: CrudeConfig = {
    MODE: 'VIRTUAL',
    INSTRUMENT: 'CRUDEOIL',
    LOTS: 1,
    ENTRY_START_TIME: '18:00',
    REFERENCE_START_TIME: '17:00',
    REFERENCE_END_TIME: '18:00',
    TARGET_MULTIPLIER: 2,
    MAX_TRADES_PER_DAY: 2,
    SESSION_OPEN_TIME: '09:15',
    SESSION_CLOSE_TIME: '23:30',
    SQUARE_OFF_TIME: '23:30',
    SESSION_OVERRIDES: {}
};

const money = (value: number | undefined) => `₹${(Number(value) || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
})}`;

function formatCandleInterval(startTime: number): string {
    const formatTime = (time: number) => new Date(time).toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    });
    return `${formatTime(startTime)}–${formatTime(startTime + 5 * 60_000)} IST`;
}

function Metric({ label, value, tone = 'text-foreground' }: { label: string; value: string; tone?: string }) {
    return (
        <div className="rounded-lg border border-border bg-card p-3 shadow-sm">
            <div className="text-[9px] font-bold uppercase tracking-wider text-slate-500">{label}</div>
            <div className={`mt-1 break-words text-sm font-extrabold ${tone}`}>{value}</div>
        </div>
    );
}

function ConfigInput({
    label,
    value,
    onChange,
    type = 'number',
    disabled = false
}: {
    label: string;
    value: string | number;
    onChange: (value: string) => void;
    type?: string;
    disabled?: boolean;
}) {
    return (
        <label className="space-y-1 text-xs font-semibold text-slate-600 dark:text-slate-300">
            {label}
            <input
                type={type}
                value={value}
                onChange={event => onChange(event.target.value)}
                disabled={disabled}
                min={type === 'number' ? 1 : undefined}
                step={type === 'number' ? 'any' : undefined}
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-blue-500 disabled:opacity-50"
            />
        </label>
    );
}

export function CrudeBreakoutWorkspace() {
    const [engine, setEngine] = useState<CrudeEngine | null>(null);
    const [config, setConfig] = useState<CrudeConfig>(INITIAL_CONFIG);
    const [overrideText, setOverrideText] = useState('{}');
    const [logs, setLogs] = useState<StrategyLog[]>([]);
    const [history, setHistory] = useState<CrudeHistoryRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const marginRefreshOnMount = useRef(false);
    const day = engine?.day || null;
    const quoteAge = day?.lastPriceAt ? Date.now() - Date.parse(day.lastPriceAt) : Number.POSITIVE_INFINITY;
    const quoteIsLive = day?.priceSource === 'WEBSOCKET'
        && Number.isFinite(quoteAge)
        && quoteAge >= 0
        && quoteAge <= 30_000;
    const displayedReference = day?.reference || day?.referencePreview || null;
    const referenceIsForming = !day?.reference
        && (Boolean(day?.referencePreview) || Boolean(day?.breakoutStatus.includes('Building')));
    const configLocked = Boolean(day?.reference
        || (day?.tradeInitiated && ['ENTERING', 'ACTIVE', 'EXITING'].includes(day.status)));
    const tradingHistory = useMemo(
        () => history.filter(row => row.trade_initiated || row.data?.tradeInitiated),
        [history]
    );

    const refresh = useCallback(async () => {
        try {
            const [state, recentLogs, recentHistory] = await Promise.all([
                crudeBreakoutApi.getState(),
                crudeBreakoutApi.getLogs(),
                crudeBreakoutApi.getHistory()
            ]);
            setEngine(state);
            setConfig(state.config);
            setOverrideText(JSON.stringify(state.config.SESSION_OVERRIDES || {}, null, 2));
            setLogs(recentLogs);
            setHistory(recentHistory);
            setError('');
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : String(requestError));
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        const refreshOnPageLoad = async () => {
            await refresh();
            try {
                const state = await crudeBreakoutApi.refreshMargin();
                setEngine(state);
                setConfig(state.config);
                setOverrideText(JSON.stringify(state.config.SESSION_OVERRIDES || {}, null, 2));
            } catch (requestError) {
                setError(requestError instanceof Error ? requestError.message : String(requestError));
            }
        };
        if (marginRefreshOnMount.current) {
            void refresh();
        } else {
            marginRefreshOnMount.current = true;
            void refreshOnPageLoad();
        }
        const timer = window.setInterval(() => { void refresh(); }, 10_000);
        const handleState = (state: CrudeEngine) => {
            setEngine(state);
            setConfig(state.config);
            setOverrideText(JSON.stringify(state.config.SESSION_OVERRIDES || {}, null, 2));
        };
        const handlePrice = (update: { tradeDate: string; ltp: number; updatedAt?: string }) => {
            setEngine(current => {
                if (!current?.day || current.day.tradeDate !== update.tradeDate) return current;
                return {
                    ...current,
                    day: {
                        ...current.day,
                        currentPrice: update.ltp,
                        lastPriceAt: update.updatedAt || current.day.lastPriceAt,
                        priceSource: 'WEBSOCKET'
                    }
                };
            });
        };
        const handleLog = (log: StrategyLog) => setLogs(current => [{
            ...log,
            created_at: log.created_at || log.createdAt || new Date().toISOString()
        }, ...current].slice(0, 100));
        socketService.on('crude_breakout_state', handleState);
        socketService.on('crude_breakout_price', handlePrice);
        socketService.on('crude_breakout_log', handleLog);
        return () => {
            window.clearInterval(timer);
            socketService.off('crude_breakout_state', handleState);
            socketService.off('crude_breakout_price', handlePrice);
            socketService.off('crude_breakout_log', handleLog);
        };
    }, [refresh]);

    const saveConfig = async () => {
        setSaving(true);
        try {
            const overrides = JSON.parse(overrideText) as Record<string, SessionOverride>;
            if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
                throw new Error('Session overrides must be a JSON object keyed by YYYY-MM-DD');
            }
            const response = await crudeBreakoutApi.updateConfig({ ...config, SESSION_OVERRIDES: overrides });
            setEngine(response.data);
            setConfig(response.data.config);
            setError('');
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : String(requestError));
        } finally {
            setSaving(false);
        }
    };

    const changeMode = async (mode: ExecutionMode) => {
        if (mode === 'LIVE' && !window.confirm(
            'Switch to LIVE mode? Paper trading will be stopped. You must separately arm LIVE trading before real MCX orders can be submitted.'
        )) return;
        setSaving(true);
        try {
            if (mode === 'LIVE' && engine?.enabled) {
                const disabled = await crudeBreakoutApi.disable();
                setEngine(disabled.data);
            }
            const response = await crudeBreakoutApi.updateConfig({ ...config, MODE: mode });
            setEngine(response.data);
            setConfig(response.data.config);
            setError('');
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : String(requestError));
        } finally {
            setSaving(false);
        }
    };

    const toggleEngine = async () => {
        if (!engine?.enabled && config.MODE === 'LIVE' && !window.confirm(
            'Arm LIVE Crude trading? The engine can submit one real MCX LMT entry per day and automatically manage separate stop/target orders. These exits are not atomic OCO and can race during cancellation.'
        )) return;
        try {
            const response = engine?.enabled
                ? await crudeBreakoutApi.disable()
                : await crudeBreakoutApi.enable();
            setEngine(response.data);
            setError('');
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : String(requestError));
        }
    };

    const exitPosition = async () => {
        if (!window.confirm(day?.mode === 'LIVE'
            ? 'Request automatic LMT square-off of the live Crude position?'
            : 'Close the virtual Crude position at the current Shoonya quote?')) return;
        try {
            const response = await crudeBreakoutApi.exit();
            setEngine(response.data);
            setError('');
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : String(requestError));
        }
    };

    const setNumber = (key: keyof CrudeConfig, value: string) => {
        setConfig(current => ({ ...current, [key]: Number(value) }));
    };
    const setText = (key: keyof CrudeConfig, value: string) => {
        setConfig(current => ({ ...current, [key]: value } as CrudeConfig));
    };
    const pnlTone = (value: number) => value >= 0
        ? 'text-emerald-600 dark:text-emerald-400'
        : 'text-rose-600 dark:text-rose-400';

    return (
        <section className="space-y-6" aria-labelledby="crude-breakout-title">
            <header className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm lg:flex-row lg:items-start lg:justify-between">
                <div>
                    <h1 id="crude-breakout-title" className="text-2xl font-black tracking-tight text-foreground">
                        Crude Futures
                    </h1>
                    <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                        MCX breakout engine. Entries run 18:00–21:00 IST; open positions are managed until square-off.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                        <span className={`rounded-lg px-3 py-1.5 text-xs font-black ${config.MODE === 'VIRTUAL'
                            ? 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200'
                            : 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200'}`}>
                            {config.MODE === 'VIRTUAL' ? 'VIRTUAL PAPER' : 'LIVE ORDERS'}
                        </span>
                        <span className="rounded-lg bg-background px-3 py-1.5 text-xs font-bold text-foreground">
                            {engine?.status || 'Loading…'}
                        </span>
                    </div>
                </div>
                <div className="min-w-56 rounded-xl border border-border bg-background px-5 py-4">
                    <div className="flex items-center justify-between gap-3">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                            Shoonya MCX live price
                        </span>
                        <span className={`rounded-full px-2 py-1 text-[10px] font-black ${quoteIsLive
                            ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                            : 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'}`}>
                            {quoteIsLive ? 'LIVE' : day?.currentPrice
                                ? day.priceSource === 'WEBSOCKET' ? 'STALE' : 'LAST QUOTE'
                                : 'WAITING'}
                        </span>
                    </div>
                    <div className="mt-1 text-3xl font-black tabular-nums text-foreground">
                        {day?.currentPrice ? money(day.currentPrice) : '—'}
                    </div>
                    <div className="mt-1 text-xs text-slate-500">
                        {day?.contract
                            ? `${day.contract.symbol} · expires ${day.contract.expiry}`
                            : `${config.INSTRUMENT} · resolving nearest unexpired future`}
                    </div>
                    <div className="mt-1 text-[10px] text-slate-500"  style={{ display: 'none' }}>
                        {day?.lastPriceAt
                            ? `Last update ${new Date(day.lastPriceAt).toLocaleTimeString('en-IN', {
                                timeZone: 'Asia/Kolkata',
                                hour12: false
                            })} IST`
                            : 'Waiting for an MCX quote'}
                    </div>
                    <div className="mt-1 text-[10px] text-slate-500" style={{ display: 'none' }}>
                        Price display is read-only; trading can remain disabled.
                    </div>
                </div>
                <div className="flex flex-wrap gap-2">
                    {day?.tradeInitiated && day.openQuantity > 0 && (
                        <button
                            type="button"
                            onClick={() => void exitPosition()}
                            className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-700"
                        >
                            <Square className="h-4 w-4" /> Exit position
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => void toggleEngine()}
                        className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-bold text-white ${engine?.enabled
                            ? 'bg-amber-600 hover:bg-amber-700'
                            : 'bg-emerald-600 hover:bg-emerald-700'}`}
                    >
                        {engine?.enabled ? <Power className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                        {engine?.enabled ? 'Disable new entries' : config.MODE === 'LIVE' ? 'Arm LIVE trading' : 'Start paper trading'}
                    </button>
                </div>
            </header>

            <div  style={{ display: 'none' }} className={`rounded-xl border p-4 text-sm ${config.MODE === 'VIRTUAL'
                ? 'border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950/30 dark:text-sky-200'
                : 'border-rose-300 bg-rose-50 text-rose-900 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200'}`}>
                {config.MODE === 'VIRTUAL'
                    ? 'Paper trading is armed by default, uses Shoonya MCX prices to simulate entry/exit fills, and never submits broker orders.'
                    : 'LIVE mode uses Shoonya-supported MCX MIS limit orders. Entry uses a 1-point directional buffer; SL-LMT and target LMT are separate client-managed exits, not atomic OCO.'}
                {' '}{config.MODE === 'VIRTUAL'
                    ? 'After +1R, the stop moves to entry ±2 points, then trails at 2× Wilder ATR(14) on completed 5-minute candles. The target remains at its original level.'
                    : 'After +1R, the stop moves to entry ±2 points. Live mode does not apply ATR trailing, and the target remains at its original level.'}
            </div>

            {(error || engine?.lastError || engine?.status === 'SETUP_REQUIRED') && (
                <div role="alert" className="flex items-start gap-3 rounded-xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{error || engine?.lastError || 'Apply backend/supabase/migrations/20261221_add_crude_oil_breakout.sql before using this engine.'}</span>
                </div>
            )}

            <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
                <Metric label="Strategy monitoring" value={loading
                    ? 'Loading…'
                    : getStrategyMonitoringStatus(engine, day)} />
                <Metric label="Instrument / active future" value={`${day?.instrument || config.INSTRUMENT} · ${day?.contract?.symbol || 'Resolving nearest unexpired future'}`} />
                <Metric
                    label={`Reference high / low${referenceIsForming ? ' · forming' : ''}`}
                    value={displayedReference
                        ? `${displayedReference.high.toFixed(2)} / ${displayedReference.low.toFixed(2)}`
                        : day?.breakoutStatus.includes('Building')
                            ? 'Waiting for first candle price'
                            : 'Pending 17:00–18:00 candle'}
                />
                <Metric
                    label={`Reference range${referenceIsForming ? ' · forming' : ''}`}
                    value={displayedReference ? `${displayedReference.range.toFixed(2)} points` : '—'}
                />
                <Metric label="Breakout / direction" value={getBreakoutDisplayStatus(day)} />
                <Metric label="Entry / stop / target" value={day?.entryPrice
                    ? `${day.direction} ${day.entryPrice.toFixed(2)} / ${day.stopLoss.toFixed(2)} / ${day.target.toFixed(2)}`
                    : '—'} />
                <Metric label="MCX LTP / open quantity" value={`${day?.currentPrice ? day.currentPrice.toFixed(2) : '—'} / ${day?.openQuantity || 0}`} />
                <Metric label="Unrealized P&L" value={money(day?.unrealizedPnl)} tone={pnlTone(day?.unrealizedPnl || 0)} />
                <Metric label="Realized P&L" value={money(day?.realizedPnl)} tone={pnlTone(day?.realizedPnl || 0)} />
                <Metric label="Estimated stop risk" value={money(day?.estimatedRisk)} />
                <Metric label="Entry order status" value={day?.entryOrder
                    ? `${day.entryOrder.status}${day.entryOrder.orderId ? ` · ${day.entryOrder.orderId}` : ''}`
                    : 'No entry order yet'} />
                <Metric label="Square-off status" value={day?.exitReason || `${config.SQUARE_OFF_TIME} IST`} />
            </div>

            {day?.confirmationCandle && (
                <section className="rounded-xl border border-border bg-card p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-sm font-bold text-foreground">5-minute breakout candle</h2>
                        <span className="text-xs text-muted-foreground">
                            {formatCandleInterval(day.confirmationCandle.time)} · {day.confirmationCandle.direction} · {day.confirmationCandle.confirmed ? 'Confirmed' : 'Not confirmed'}
                        </span>
                    </div>
                    <div className="mt-3 grid gap-2 sm:grid-cols-3">
                        <Metric label="Candle high" value={day.confirmationCandle.high.toFixed(2)} />
                        <Metric label="Candle low" value={day.confirmationCandle.low.toFixed(2)} />
                        <Metric label="Candle close" value={day.confirmationCandle.close.toFixed(2)} />
                    </div>
                </section>
            )}

            <div className="grid gap-6 xl:grid-cols-[minmax(0,1.25fr)_minmax(340px,0.75fr)]">
                <div className="space-y-6">
                    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                        <div className="flex items-center justify-between border-b border-border p-4">
                            <div>
                                <h2 className="font-bold text-foreground">Current trading day</h2>
                                <p className="mt-1 text-xs text-slate-500">
                                    {day?.tradeDate || engine?.tradeDate || '—'} · {day?.contract?.expiry ? `Contract expiry ${day.contract.expiry}` : 'No contract selected'}
                                </p>
                            </div>
                            <Shield className="h-5 w-5 text-blue-600 dark:text-blue-400" />
                        </div>
                        {day ? (
                            <div className="grid gap-3 p-4 sm:grid-cols-3">
                                <Metric label="Actual entry price" value={day.entryPrice ? money(day.entryPrice) : 'Awaiting fill'} />
                                <Metric label="Actual exit / reason" value={day.exitPrice ? `${money(day.exitPrice)} · ${day.exitReason}` : day.exitReason || '—'} />
                                <Metric
                                    label="Margin required / available"
                                    value={day.contract
                                        ? `${day.requiredMargin > 0 ? money(day.requiredMargin) : day.marginError ? 'Unavailable' : 'Refreshing…'} / ${day.marginError ? 'Unavailable' : money(day.availableMargin)}`
                                        : 'Waiting for contract'}
                                />
                                <p className="sm:col-span-3 text-xs text-slate-500">
                                    Contract lot size: {day.contract?.lotSize || '—'} · Lots: {config.LOTS} · Quantity: {day.requestedQuantity || '—'} · Last feed: {day.lastPriceAt || '—'}
                                </p>
                                {day.levelHistory?.length ? (
                                    <div className="sm:col-span-3 rounded-lg border border-border bg-background p-3">
                                        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">Original and trailing SL / target</h3>
                                        <div className="mt-2 max-h-52 space-y-2 overflow-y-auto">
                                            {day.levelHistory.map((level, index) => (
                                                <div key={`${level.at}-${index}`} className="grid gap-1 border-t border-border pt-2 text-xs sm:grid-cols-[minmax(120px,1fr)_auto_auto] sm:items-center">
                                                    <span className="font-semibold">{index === 0 ? 'Original' : `Update ${index}`} · {level.reason}</span>
                                                    <span className="text-slate-500">{new Date(level.at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })} IST</span>
                                                    <span className="font-bold">SL {money(level.stopLoss)} · Target {money(level.target)}</span>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                ) : null}
                                {day.marginError && <p className="sm:col-span-2 text-sm font-semibold text-amber-600">{day.marginError}</p>}
                                {day.error && <p className="sm:col-span-2 text-sm font-semibold text-rose-600">{day.error}</p>}
                            </div>
                        ) : (
                            <p className="p-5 text-sm text-slate-500">The engine will resolve and stream the nearest unexpired Shoonya MCX future independently of the 17:00–18:00 IST reference candle.</p>
                        )}
                    </div>

                    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                        <div className="flex items-center justify-between border-b border-border p-4">
                            <div>
                                <h2 className="font-bold text-foreground">Daily trade history</h2>
                                <p className="mt-1 text-xs text-slate-500">A completed row closes that trade only; the unused BUY or SELL direction remains eligible until square-off.</p>
                            </div>
                            <Activity className="h-5 w-5 text-blue-600" />
                        </div>
                        <div className="max-h-80 overflow-auto">
                            {tradingHistory.length ? (
                                <table className="w-full min-w-[720px] text-left text-xs">
                                    <thead className="sticky top-0 bg-background text-[10px] uppercase tracking-wider text-slate-500">
                                        <tr>
                                            <th className="px-4 py-3">Date / future</th>
                                            <th className="px-4 py-3">Entry</th>
                                            <th className="px-4 py-3">Exit</th>
                                            <th className="px-4 py-3">Reason</th>
                                            <th className="px-4 py-3">SL / target progression</th>
                                            <th className="px-4 py-3 text-right">P&L</th>
                                            <th className="px-4 py-3">Status / mode</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {tradingHistory.map((row, index) => {
                                            const trade = row.data;
                                            return (
                                                <tr key={`${row.trade_date}-${trade.tradeId || trade.direction || index}`} className="border-t border-border">
                                                    <td className="px-4 py-3 font-semibold">{row.trade_date}<br /><span className="font-normal text-slate-500">{trade.contract?.symbol || trade.instrument}</span></td>
                                                    <td className="px-4 py-3">{trade.direction || '—'} {trade.entryPrice ? money(trade.entryPrice) : '—'}</td>
                                                    <td className="px-4 py-3">{trade.exitPrice ? money(trade.exitPrice) : '—'}</td>
                                                    <td className="px-4 py-3">{trade.exitReason || trade.error || '—'}</td>
                                                    <td className="px-4 py-3">
                                                        {trade.levelHistory?.length ? (
                                                            <details>
                                                                <summary className="cursor-pointer font-semibold">{trade.levelHistory.length} level updates</summary>
                                                                <ol className="mt-2 space-y-1">
                                                                    {trade.levelHistory.map((level, index) => (
                                                                        <li key={`${level.at}-${index}`}>
                                                                            {index === 0 ? 'Original' : `Update ${index}`} · {level.reason} · {new Date(level.at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })} IST · SL {money(level.stopLoss)} · Target {money(level.target)}
                                                                        </li>
                                                                    ))}
                                                                </ol>
                                                            </details>
                                                        ) : '—'}
                                                    </td>
                                                    <td className={`px-4 py-3 text-right font-bold ${pnlTone(trade.realizedPnl || 0)}`}>{money(trade.realizedPnl)}</td>
                                                    <td className="px-4 py-3">{row.status} · {trade.mode}</td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            ) : <p className="p-5 text-sm text-slate-500">No Crude breakout trade has been initiated yet.</p>}
                        </div>
                    </div>

                    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                        <div className="flex items-center justify-between border-b border-border p-4">
                            <h2 className="font-bold text-foreground">Crude strategy logs</h2>
                            <Clock3 className="h-4 w-4 text-slate-500" />
                        </div>
                        <div className="max-h-72 divide-y divide-border overflow-y-auto">
                            {logs.length ? logs.map((log, index) => (
                                <div key={`${log.created_at}-${index}`} className="flex gap-3 px-4 py-3 text-xs">
                                    <time className="shrink-0 text-slate-400">
                                        {new Date(log.created_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })}
                                    </time>
                                    <span className={log.level === 'error' ? 'text-rose-600 dark:text-rose-300' : 'text-slate-600 dark:text-slate-300'}>
                                        {log.message}
                                    </span>
                                </div>
                            )) : <p className="p-4 text-sm text-slate-500">No Crude strategy events recorded yet.</p>}
                        </div>
                    </div>
                </div>

                <div className="rounded-xl border border-border bg-card p-5 shadow-sm">
                    <div className="mb-4 flex items-center justify-between">
                        <div>
                            <h2 className="font-bold text-foreground">Strategy configuration</h2>
                            <p className="mt-1 text-xs text-slate-500">Config changes are locked while an entry or position is being managed.</p>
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
                                        onClick={() => void changeMode(mode)}
                                        disabled={configLocked || saving}
                                        className={`rounded-lg border px-3 py-2 text-sm font-black disabled:opacity-50 ${config.MODE === mode
                                            ? mode === 'LIVE'
                                                ? 'border-rose-500 bg-rose-50 text-rose-700 dark:bg-rose-950/30 dark:text-rose-300'
                                                : 'border-sky-500 bg-sky-50 text-sky-700 dark:bg-sky-950/30 dark:text-sky-300'
                                            : 'border-border bg-background text-slate-500'}`}
                                    >
                                        {mode === 'VIRTUAL' ? 'Virtual paper' : 'Live Shoonya'}
                                    </button>
                                ))}
                            </div>
                        </label>
                        <label className="col-span-2 space-y-1 text-xs font-semibold text-slate-600 dark:text-slate-300">
                            Futures instrument
                            <select
                                value={config.INSTRUMENT}
                                disabled={configLocked}
                                onChange={event => setConfig(current => ({ ...current, INSTRUMENT: event.target.value as CrudeInstrument }))}
                                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground disabled:opacity-50"
                            >
                                <option value="CRUDEOIL">CRUDEOIL — Regular</option>
                                <option value="CRUDEOILM">CRUDEOILM — Mini</option>
                            </select>
                        </label>
                        <ConfigInput label="Lots" value={config.LOTS} onChange={value => setNumber('LOTS', value)} disabled={configLocked} />
                        <ConfigInput label="Entry start (IST)" type="time" value={config.ENTRY_START_TIME} onChange={value => setText('ENTRY_START_TIME', value)} disabled={configLocked} />
                        <ConfigInput label="Target multiplier" value={config.TARGET_MULTIPLIER} onChange={value => setNumber('TARGET_MULTIPLIER', value)} disabled={configLocked} />
                        <ConfigInput label="Max trades per day (fixed)" value={config.MAX_TRADES_PER_DAY} onChange={() => undefined} disabled />
                        <ConfigInput label="Session open (IST)" type="time" value={config.SESSION_OPEN_TIME} onChange={value => setText('SESSION_OPEN_TIME', value)} disabled={configLocked} />
                        <ConfigInput label="Session close (IST)" type="time" value={config.SESSION_CLOSE_TIME} onChange={value => setText('SESSION_CLOSE_TIME', value)} disabled={configLocked} />
                        <ConfigInput label="Intraday square-off (IST)" type="time" value={config.SQUARE_OFF_TIME} onChange={value => setText('SQUARE_OFF_TIME', value)} disabled={configLocked} />
                        <div className="col-span-2 rounded-lg border border-border bg-background p-3 text-xs text-slate-500">
                            Reference candle is fixed at 17:00–18:00 IST. After a reference high +1 or low -1 crossing, the matching 5-minute candle must close beyond the reference range before 21:00 IST. One BUY and one SELL are allowed per day, only after the open trade closes. Open positions remain managed until square-off (default 23:30 IST).
                        </div>
                        <label className="col-span-2 space-y-1 text-xs font-semibold text-slate-600 dark:text-slate-300">
                            Per-date MCX session overrides (JSON)
                            <textarea
                                value={overrideText}
                                onChange={event => setOverrideText(event.target.value)}
                                disabled={configLocked}
                                rows={5}
                                spellCheck={false}
                                placeholder={'{"2026-12-25":{"isTradingDay":false,"openTime":"09:15","closeTime":"23:30"}}'}
                                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs text-foreground outline-none focus:border-blue-500 disabled:opacity-50"
                            />
                            <span className="block font-normal text-slate-500">
                                Mark holidays with <code>isTradingDay:false</code>; specify changed hours and squareOffTime for exceptional sessions.
                            </span>
                        </label>
                    </div>
                    <div className="mt-4 rounded-lg bg-background p-3 text-[11px] leading-5 text-slate-500">
                        Live mode checks the active MCX contract, account position and Shoonya margin. Entry is a re-priced LMT order at the latest quote ±1 point. Stop and target orders use the currently open quantity; if one fills, the engine cancels the other and reconciles broker fills. LMT/SL-LMT orders may not fill, and client-side cancellation is not atomic.
                    </div>
                </div>
            </div>
        </section>
    );
}
