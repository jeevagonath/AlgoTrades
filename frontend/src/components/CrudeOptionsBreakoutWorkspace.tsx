import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { AlertTriangle, Clock3, Play, Power, Save, Square } from 'lucide-react';
import { crudeOptionsBreakoutApi } from '@/services/api.service';
import { socketService } from '@/services/socket.service';

type CrudeInstrument = 'CRUDEOIL' | 'CRUDEOILM';
type ExecutionMode = 'VIRTUAL' | 'LIVE';
type OptionType = 'CE' | 'PE';

interface CrudeOptionsConfig {
    MODE: ExecutionMode;
    INSTRUMENT: CrudeInstrument;
    LOTS: number;
    ENTRY_START_TIME: string;
    TARGET_MULTIPLIER: number;
    SESSION_OPEN_TIME: string;
    SESSION_CLOSE_TIME: string;
    SQUARE_OFF_TIME: string;
    SESSION_OVERRIDES: Record<string, {
        isTradingDay: boolean;
        openTime: string;
        closeTime: string;
        squareOffTime?: string;
    }>;
}

interface CrudeOptionsTrade {
    tradeId: string;
    mode: ExecutionMode;
    direction: 'BUY' | 'SELL';
    optionType: OptionType;
    optionContract: { symbol: string; expiry: string; strike: number };
    status: string;
    triggerPrice: number;
    underlyingEntryPrice: number;
    underlyingPrice: number;
    underlyingStopLoss: number;
    underlyingTarget: number;
    trailingActive: boolean;
    entryPrice: number;
    optionPrice: number;
    exitOrder?: { averagePrice: number } | null;
    requestedQuantity: number;
    openQuantity: number;
    realizedPnl: number;
    unrealizedPnl: number;
    entryTime: string;
    exitTime: string | null;
    exitReason: string;
    error: string | null;
}

interface CrudeOptionsDay {
    tradeDate: string;
    status: string;
    tradeInitiated: boolean;
    callTradeInitiated: boolean;
    putTradeInitiated: boolean;
    instrument: CrudeInstrument;
    futureContract: { symbol: string; expiry: string } | null;
    reference: { high: number; low: number; range: number } | null;
    referencePreview: { high: number; low: number; range: number; updatedAt: string } | null;
    confirmationCandle: {
        time: number;
        direction: 'BUY' | 'SELL';
        high: number;
        low: number;
        close: number;
        confirmed: boolean;
    } | null;
    currentPrice: number;
    lastPriceAt: string;
    activeTrade: CrudeOptionsTrade | null;
    trades: CrudeOptionsTrade[];
    breakoutStatus: string;
}

interface EngineState {
    enabled: boolean;
    status: string;
    config: CrudeOptionsConfig;
    tradeDate: string;
    day: CrudeOptionsDay | null;
    lastError: string | null;
}

interface StrategyLog {
    level: string;
    message: string;
    created_at: string;
    createdAt?: string;
}

interface CrudeOptionsHistoryRow {
    trade_date: string;
    data: { trades?: CrudeOptionsTrade[] };
}

const INITIAL_CONFIG: CrudeOptionsConfig = {
    MODE: 'VIRTUAL',
    INSTRUMENT: 'CRUDEOIL',
    LOTS: 1,
    ENTRY_START_TIME: '18:00',
    TARGET_MULTIPLIER: 2,
    SESSION_OPEN_TIME: '09:15',
    SESSION_CLOSE_TIME: '23:30',
    SQUARE_OFF_TIME: '23:30',
    SESSION_OVERRIDES: {}
};

const formatMoney = (value: number) => `₹${(Number(value) || 0).toLocaleString('en-IN', {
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
            <span>{label}</span>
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

function Metric({ label, value, tone = '' }: { label: string; value: string; tone?: string }) {
    return (
        <div className="rounded-lg border border-border bg-card p-3">
            <div className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{label}</div>
            <div className={`mt-1 break-words text-sm font-bold text-foreground ${tone}`}>{value}</div>
        </div>
    );
}

export function CrudeOptionsBreakoutWorkspace() {
    const [engine, setEngine] = useState<EngineState | null>(null);
    const [config, setConfig] = useState<CrudeOptionsConfig>(INITIAL_CONFIG);
    const [overrideText, setOverrideText] = useState('{}');
    const [logs, setLogs] = useState<StrategyLog[]>([]);
    const [history, setHistory] = useState<CrudeOptionsHistoryRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const configDirty = useRef(false);
    const day = engine?.day || null;
    const trade = day?.activeTrade || null;
    const displayedReference = day?.reference || day?.referencePreview || null;
    const configLocked = Boolean(day?.reference || trade);

    const refresh = useCallback(async () => {
        try {
            const [state, recentLogs, recentHistory] = await Promise.all([
                crudeOptionsBreakoutApi.getState(),
                crudeOptionsBreakoutApi.getLogs(),
                crudeOptionsBreakoutApi.getHistory()
            ]);
            setEngine(state);
            if (!configDirty.current) {
                setConfig(state.config);
                setOverrideText(JSON.stringify(state.config.SESSION_OVERRIDES || {}, null, 2));
            }
            setLogs(recentLogs);
            setHistory(recentHistory);
            setError('');
        } catch (requestError) {
            const message = axios.isAxiosError(requestError)
                ? requestError.response?.data?.message || requestError.message
                : requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void refresh();
        const timer = window.setInterval(() => { void refresh(); }, 10_000);
        const handleState = (state: EngineState) => {
            setEngine(state);
            if (!configDirty.current) {
                setConfig(state.config);
                setOverrideText(JSON.stringify(state.config.SESSION_OVERRIDES || {}, null, 2));
            }
        };
        const handleLog = (log: StrategyLog) => setLogs(current => [{
            ...log,
            created_at: log.created_at || log.createdAt || new Date().toISOString()
        }, ...current].slice(0, 100));
        socketService.on('crude_options_breakout_state', handleState);
        socketService.on('crude_options_breakout_log', handleLog);
        return () => {
            window.clearInterval(timer);
            socketService.off('crude_options_breakout_state', handleState);
            socketService.off('crude_options_breakout_log', handleLog);
        };
    }, [refresh]);

    const saveConfig = async () => {
        setSaving(true);
        try {
            const overrides = JSON.parse(overrideText) as CrudeOptionsConfig['SESSION_OVERRIDES'];
            if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
                throw new Error('Session overrides must be a JSON object keyed by YYYY-MM-DD');
            }
            const response = await crudeOptionsBreakoutApi.updateConfig({
                ...config,
                SESSION_OVERRIDES: overrides
            });
            setEngine(response.data);
            setConfig(response.data.config);
            setOverrideText(JSON.stringify(response.data.config.SESSION_OVERRIDES || {}, null, 2));
            configDirty.current = false;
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

    const toggleEngine = async () => {
        if (!engine?.enabled && config.MODE === 'LIVE' && !window.confirm(
            'Arm LIVE Crude Options? Entries and exits will submit real MCX option orders. Stop/target triggers are monitored using the underlying future price, not held as broker-side stops.'
        )) return;
        try {
            const response = engine?.enabled
                ? await crudeOptionsBreakoutApi.disable()
                : await crudeOptionsBreakoutApi.enable();
            setEngine(response.data);
            setError('');
        } catch (requestError) {
            const message = axios.isAxiosError(requestError)
                ? requestError.response?.data?.message || requestError.message
                : requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        }
    };

    const exitPosition = async () => {
        if (!window.confirm(config.MODE === 'LIVE'
            ? 'Submit a live LMT order to close the Crude Options position?'
            : 'Close the virtual Crude Options position at its current premium?')) return;
        try {
            const response = await crudeOptionsBreakoutApi.exit();
            setEngine(response.data);
            setError('');
        } catch (requestError) {
            const message = axios.isAxiosError(requestError)
                ? requestError.response?.data?.message || requestError.message
                : requestError instanceof Error ? requestError.message : String(requestError);
            setError(message);
        }
    };

    const setNumber = (key: keyof CrudeOptionsConfig, value: string) => {
        configDirty.current = true;
        setConfig(current => ({ ...current, [key]: Number(value) }));
    };
    const setTime = (key: keyof CrudeOptionsConfig, value: string) => {
        configDirty.current = true;
        setConfig(current => ({ ...current, [key]: value }));
    };
    const pnlTrades = day?.trades?.length ? day.trades : trade ? [trade] : [];
    const pnl = pnlTrades.reduce((total, item) =>
        total + (Number(item.realizedPnl) || 0) + (Number(item.unrealizedPnl) || 0), 0);
    const pnlTone = pnl >= 0
        ? 'text-emerald-600 dark:text-emerald-400'
        : 'text-rose-600 dark:text-rose-400';

    return (
        <div className="space-y-5">
            <header className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm lg:flex-row lg:items-start lg:justify-between">
                <div>
                    <h1 className="text-2xl font-black tracking-tight text-foreground">Crude Options</h1>
                    <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                        Entry window 18:00–21:00 IST; open positions are managed until the configured square-off time.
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
                <div className="flex flex-wrap gap-2">
                    {trade && trade.openQuantity > 0 && (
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

            <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
                Entry, stop, target, trailing and square-off triggers use the crude futures price. The option position is closed using its live premium; the stop/target is client-monitored and is not a broker-held option stop order.
            </div>

            {(error || engine?.lastError || engine?.status === 'SETUP_REQUIRED') && (
                <div role="alert" className="flex items-start gap-3 rounded-xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{error || engine?.lastError || 'Apply the Crude Options database migration before using this engine.'}</span>
                </div>
            )}

            <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-7">
                <Metric label="Monitoring" value={loading ? 'Loading…' : day?.breakoutStatus || 'Waiting for reference'} />
                <Metric label="Underlying future" value={day?.futureContract?.symbol || `${config.INSTRUMENT} · resolving current month`} />
                <Metric label="Underlying LTP" value={day?.currentPrice ? formatMoney(day.currentPrice) : '—'} />
                <Metric label={`Reference high / low${day?.referencePreview && !day.reference ? ' · forming' : ''}`} value={displayedReference
                    ? `${formatMoney(displayedReference.high)} / ${formatMoney(displayedReference.low)}`
                    : 'Pending 17:00–18:00 candle'} />
                <Metric label={`Reference range${day?.referencePreview && !day.reference ? ' · forming' : ''}`} value={displayedReference
                    ? `${formatMoney(displayedReference.range)} points`
                    : '—'} />
                <Metric label="Today's Portfolio P&L" value={formatMoney(pnl)} tone={pnlTone} />
                <Metric label="Active option" value={trade
                    ? `${trade.optionContract.symbol} · ${trade.openQuantity} open`
                    : 'No open option'} />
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
                        <Metric label="Candle high" value={formatMoney(day.confirmationCandle.high)} />
                        <Metric label="Candle low" value={formatMoney(day.confirmationCandle.low)} />
                        <Metric label="Candle close" value={formatMoney(day.confirmationCandle.close)} />
                    </div>
                </section>
            )}

            {trade && (
                <section className="rounded-xl border border-border bg-card p-4 shadow-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 className="font-bold text-foreground">Open option position</h2>
                        <span className="rounded-lg bg-background px-3 py-1 text-xs font-bold text-foreground">{trade.status}</span>
                    </div>
                    <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                        <Metric label="Option" value={`${trade.optionType} · ${trade.optionContract.symbol}`} />
                        <Metric label="Entry / current premium" value={`${formatMoney(trade.entryPrice)} / ${formatMoney(trade.optionPrice)}`} />
                        <Metric label="Underlying stop / target" value={`${formatMoney(trade.underlyingStopLoss)} / ${formatMoney(trade.underlyingTarget)}`} />
                        <Metric label="Underlying P&L monitor" value={`${formatMoney(trade.underlyingPrice)}${trade.trailingActive ? ' · trailing' : ''}`} />
                        <Metric label="Realized option P&L" value={formatMoney(trade.realizedPnl)} tone={trade.realizedPnl >= 0 ? pnlTone : 'text-rose-600 dark:text-rose-400'} />
                        <Metric label="Unrealized option P&L" value={formatMoney(trade.unrealizedPnl)} tone={trade.unrealizedPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'} />
                        <Metric label="Expiry / strike" value={`${trade.optionContract.expiry} · ${trade.optionContract.strike}`} />
                        <Metric label="Exit reason" value={trade.exitReason || 'Monitoring underlying stop/target'} />
                    </div>
                </section>
            )}

            <div className="grid gap-5 xl:grid-cols-[minmax(0,1.3fr)_minmax(340px,0.7fr)]">
                <section className="rounded-xl border border-border bg-card shadow-sm">
                    <div className="flex items-center justify-between border-b border-border p-4">
                        <div>
                            <h2 className="font-bold text-foreground">Crude Options settings</h2>
                            <p className="mt-1 text-xs text-slate-500">Saved independently from the Crude Futures engine.</p>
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
                    <div className="grid gap-3 p-4 sm:grid-cols-2">
                        <label className="space-y-1 text-xs font-semibold text-slate-600 dark:text-slate-300">
                            Execution mode
                            <div className="mt-1 grid grid-cols-2 gap-2">
                                {(['VIRTUAL', 'LIVE'] as const).map(mode => (
                                    <button
                                        key={mode}
                                        type="button"
                                        disabled={configLocked}
                                        onClick={() => {
                                            configDirty.current = true;
                                            setConfig(current => ({ ...current, MODE: mode }));
                                        }}
                                        className={`rounded-lg border px-3 py-2 text-sm font-black disabled:opacity-50 ${config.MODE === mode
                                            ? mode === 'LIVE'
                                                ? 'border-rose-500 bg-rose-50 text-rose-700 dark:bg-rose-950/30 dark:text-rose-300'
                                                : 'border-sky-500 bg-sky-50 text-sky-700 dark:bg-sky-950/30 dark:text-sky-300'
                                            : 'border-border bg-background text-slate-500'}`}
                                    >
                                        {mode === 'VIRTUAL' ? 'Virtual' : 'Live'}
                                    </button>
                                ))}
                            </div>
                        </label>
                        <label className="space-y-1 text-xs font-semibold text-slate-600 dark:text-slate-300">
                            Futures / option root
                            <select
                                value={config.INSTRUMENT}
                                disabled={configLocked}
                                onChange={event => {
                                    configDirty.current = true;
                                    setConfig(current => ({
                                        ...current,
                                        INSTRUMENT: event.target.value as CrudeInstrument
                                    }));
                                }}
                                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground disabled:opacity-50"
                            >
                                <option value="CRUDEOIL">CRUDEOIL — Regular</option>
                                <option value="CRUDEOILM">CRUDEOILM — Mini</option>
                            </select>
                        </label>
                        <ConfigInput label="Option lots" value={config.LOTS} onChange={value => setNumber('LOTS', value)} disabled={configLocked} />
                        <ConfigInput label="Entry start (IST)" type="time" value={config.ENTRY_START_TIME} onChange={value => setTime('ENTRY_START_TIME', value)} disabled={configLocked} />
                        <ConfigInput label="Target multiplier" value={config.TARGET_MULTIPLIER} onChange={value => setNumber('TARGET_MULTIPLIER', value)} disabled={configLocked} />
                        <ConfigInput label="Session open (IST)" type="time" value={config.SESSION_OPEN_TIME} onChange={value => setTime('SESSION_OPEN_TIME', value)} disabled={configLocked} />
                        <ConfigInput label="Session close (IST)" type="time" value={config.SESSION_CLOSE_TIME} onChange={value => setTime('SESSION_CLOSE_TIME', value)} disabled={configLocked} />
                        <ConfigInput label="Intraday square-off (IST)" type="time" value={config.SQUARE_OFF_TIME} onChange={value => setTime('SQUARE_OFF_TIME', value)} disabled={configLocked} />
                        <div className="sm:col-span-2 rounded-lg border border-border bg-background p-3 text-xs leading-5 text-slate-500">
                            Reference: 17:00–18:00 IST. Entry signals are accepted from 18:00 until 21:00 IST after a completed 5-minute close. A high breakout buys the active-month ATM CE; a low breakout buys the ATM PE. Open positions continue to be managed until the configured square-off time (default 23:30 IST). Virtual mode uses +1R breakeven and 2× ATR trailing; live mode uses +1R breakeven, matching Crude Futures.
                        </div>
                        <label className="space-y-1 text-xs font-semibold text-slate-600 dark:text-slate-300 sm:col-span-2">
                            MCX session overrides (JSON)
                            <textarea
                                value={overrideText}
                                onChange={event => {
                                    configDirty.current = true;
                                    setOverrideText(event.target.value);
                                }}
                                disabled={configLocked}
                                rows={4}
                                spellCheck={false}
                                placeholder={'{"2026-12-25":{"isTradingDay":false,"openTime":"09:15","closeTime":"23:30"}}'}
                                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs text-foreground outline-none focus:border-blue-500 disabled:opacity-50"
                            />
                        </label>
                    </div>
                </section>

                <section className="rounded-xl border border-border bg-card shadow-sm">
                    <div className="flex items-center justify-between border-b border-border p-4">
                        <div>
                            <h2 className="font-bold text-foreground">Strategy logs</h2>
                            <p className="mt-1 text-xs text-slate-500">Reference, signals, orders and exits</p>
                        </div>
                        <Clock3 className="h-4 w-4 text-slate-500" />
                    </div>
                    <div className="max-h-[520px] divide-y divide-border overflow-y-auto">
                        {logs.length ? logs.map((log, index) => (
                            <div key={`${log.created_at}-${index}`} className="flex gap-3 p-3">
                                <span className="shrink-0 text-[10px] text-slate-400">
                                    {new Date(log.created_at).toLocaleTimeString('en-IN', {
                                        timeZone: 'Asia/Kolkata',
                                        hour: '2-digit',
                                        minute: '2-digit',
                                        second: '2-digit'
                                    })}
                                </span>
                                <span className={`text-xs ${log.level === 'error'
                                    ? 'text-rose-600 dark:text-rose-400'
                                    : 'text-slate-600 dark:text-slate-300'}`}>{log.message}</span>
                            </div>
                        )) : <p className="p-4 text-sm text-slate-500">No Crude Options events recorded yet.</p>}
                    </div>
                </section>
            </div>

            <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                <div className="border-b border-border p-4">
                    <h2 className="font-bold text-foreground">Crude Options trade history</h2>
                    <p className="mt-1 text-xs text-slate-500">Completed option trades are included in All Strategies P&amp;L.</p>
                </div>
                <div className="overflow-x-auto">
                    <table className="w-full min-w-[780px] text-left text-xs">
                        <thead className="bg-background text-[10px] uppercase tracking-wide text-slate-400">
                            <tr>
                                <th className="px-4 py-3">Trade date</th>
                                <th className="px-4 py-3">Option</th>
                                <th className="px-4 py-3">Option order / crude direction</th>
                                <th className="px-4 py-3">Status</th>
                                <th className="px-4 py-3 text-right">Entry premium</th>
                                <th className="px-4 py-3 text-right">Exit premium</th>
                                <th className="px-4 py-3 text-right">Exit reason</th>
                                <th className="px-4 py-3 text-right">P&amp;L</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                            {history.length ? history.flatMap(row => {
                                const trades = Array.isArray(row.data?.trades) ? row.data.trades : [];
                                return trades.map((item: CrudeOptionsTrade, tradeIndex: number) => (
                                    <tr key={`${row.trade_date}-${item.tradeId}-${tradeIndex}`}>
                                        <td className="px-4 py-3">{row.trade_date}</td>
                                        <td className="px-4 py-3 font-semibold">{item.optionContract?.symbol || '—'}</td>
                                        <td className="px-4 py-3">BUY {item.optionType || '—'} · {item.direction || '—'} crude</td>
                                        <td className="px-4 py-3">{item.status}</td>
                                        <td className="px-4 py-3 text-right">{formatMoney(item.entryPrice)}</td>
                                        <td className="px-4 py-3 text-right">
                                            {formatMoney(item.exitOrder?.averagePrice || item.optionPrice)}
                                        </td>
                                        <td className="px-4 py-3 text-right">{item.exitReason || '—'}</td>
                                        <td className={`px-4 py-3 text-right font-bold ${(item.realizedPnl || 0) >= 0
                                            ? 'text-emerald-600 dark:text-emerald-400'
                                            : 'text-rose-600 dark:text-rose-400'}`}>
                                            {formatMoney(item.realizedPnl || 0)}
                                        </td>
                                    </tr>
                                ));
                            }) : (
                                <tr><td colSpan={8} className="p-5 text-center text-slate-500">No Crude Options trades yet.</td></tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </section>
        </div>
    );
}
