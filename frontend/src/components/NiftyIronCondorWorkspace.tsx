import { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, RefreshCw, Shield, SlidersHorizontal } from 'lucide-react';
import { niftyIronCondorApi } from '@/services/api.service';

type Scenario = 'NIFTY_UP_200' | 'NIFTY_DOWN_200' | 'VIX_UP_3' | 'ONE_TRADING_DAY';

interface Leg {
    token: string;
    symbol: string;
    strike: number;
    type: 'CE' | 'PE';
    side: 'BUY' | 'SELL';
    quantity: number;
    ltp: number;
    entryPrice: number;
    delta: number;
    gamma: number;
    theta: number;
    vega: number;
    iv: number;
}

interface Risk {
    credit: number;
    maxProfit: number;
    maxLoss: number;
    callBreakeven: number;
    putBreakeven: number;
}

interface EngineState {
    enabled: boolean;
    status: string;
    config: Record<string, number | string | boolean>;
    spot: number | null;
    vix: number | null;
    analysis: {
        eligible: boolean;
        rejectionReasons: string[];
        vixRegime: string;
        ivPercentile: number | null;
        vixIvSensitivity: number;
        legs: Leg[];
        risk: Risk | null;
        greeks: { delta: number; gamma: number; theta: number; vega: number } | null;
        analyzedAt: string;
    } | null;
    activeRun: {
        status: string;
        legs: Leg[];
        risk: Risk;
        entryIv: number;
        currentIv: number;
        currentVix: number;
        currentPnl: number;
        realizedPnl: number;
        unrealizedPnl: number;
        closeoutDebit: number;
        profitTarget: number;
        stopLoss: number;
        entryGreeks: { delta: number; gamma: number; theta: number; vega: number };
        currentGreeks: { delta: number; gamma: number; theta: number; vega: number };
        warnings: string[];
        expiry: string;
        mode: 'PAPER' | 'LIVE';
    } | null;
    lastError: string | null;
}

interface StressResult {
    pnl: number;
    spot: number;
    volatility: number;
}

const SCENARIOS: Array<{ key: Scenario; label: string }> = [
    { key: 'NIFTY_UP_200', label: 'NIFTY +200 pts' },
    { key: 'NIFTY_DOWN_200', label: 'NIFTY −200 pts' },
    { key: 'VIX_UP_3', label: 'India VIX +3' },
    { key: 'ONE_TRADING_DAY', label: 'One trading day' }
];

const money = (value: number) => `₹${(Number(value) || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
})}`;

const number = (value: unknown, fallback: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};

function isShortDeltaWarning(leg: Leg, state: EngineState | null) {
    if (leg.side !== 'SELL') return false;
    return Math.abs(leg.delta) >= number(state?.config.deltaWarning, 0.2);
}

export function NiftyIronCondorWorkspace() {
    const [engine, setEngine] = useState<EngineState | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [stress, setStress] = useState<Partial<Record<Scenario, StressResult>>>({});
    const [configDraft, setConfigDraft] = useState<Record<string, number | boolean>>({
        shortDeltaMin: 0.15,
        shortDeltaMax: 0.16,
        shortDeltaTarget: 0.155,
        wingDeltaTarget: 0.05,
        wingDeltaTolerance: 0.02,
        maxLoss: 2000,
        transactionCostEstimate: 100,
        maxGreekAgeMs: 60_000,
        maxQuoteAgeMs: 15_000,
        priceValidationTolerance: 0.2,
        riskFreeRate: 0.06,
        vixToIvSensitivity: 0.5,
        profitTargetFraction: 0.5,
        stopLossCreditMultiple: 1.5,
        deltaWarning: 0.2,
        deltaElevated: 0.25,
        deltaExitEvaluation: 0.3,
        gammaWarningMultiplier: 1.5,
        gammaUrgentMultiplier: 2,
        minNetTheta: 0,
        maxAbsNetVega: 2000,
        ivWarningPoints: 1,
        ivElevatedPoints: 2,
        ivRecalculatePoints: 3,
        ivExitEvaluationPoints: 5,
        VIX_LOW_MAX: 12,
        VIX_NORMAL_MAX: 20,
        VIX_ELEVATED_MAX: 30,
        MIN_IV_HISTORY_SAMPLES: 20,
        MIN_IV_PERCENTILE: 40,
        MAX_INTRADAY_RANGE_PERCENT: 0.8,
        EVENT_RISK_CLEARED: false
    });

    const refresh = useCallback(async () => {
        try {
            const state = await niftyIronCondorApi.getState();
            setEngine(state as EngineState);
            setConfigDraft(Object.fromEntries(Object.entries(state.config)
                .filter(([, value]) => typeof value === 'number' || typeof value === 'boolean')) as Record<string, number | boolean>);
            setError('');
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : String(requestError));
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void refresh();
        const timer = window.setInterval(() => { void refresh(); }, 30_000);
        return () => window.clearInterval(timer);
    }, [refresh]);

    const activeRun = engine?.activeRun && !['CLOSED', 'FAILED'].includes(engine.activeRun.status) ? engine.activeRun : null;
    const currentLegs = activeRun?.legs || engine?.analysis?.legs || [];
    const currentGreeks = activeRun?.currentGreeks || engine?.analysis?.greeks;
    const risk = activeRun?.risk || engine?.analysis?.risk;
    const currentPnl = activeRun?.currentPnl || 0;
    const meanIv = currentLegs.length
        ? currentLegs.reduce((sum, leg) => sum + leg.iv, 0) / currentLegs.length
        : 0;
    const currentVix = activeRun?.currentVix || engine?.vix || null;
    const vixRegime = currentVix == null
        ? engine?.analysis?.vixRegime || '—'
        : currentVix < number(engine?.config.VIX_LOW_MAX, 12) ? 'LOW'
            : currentVix < number(engine?.config.VIX_NORMAL_MAX, 20) ? 'NORMAL'
                : currentVix < number(engine?.config.VIX_ELEVATED_MAX, 30) ? 'ELEVATED' : 'EXTREME';

    const warnings = useMemo(() => {
        const activeWarnings = activeRun?.warnings || [];
        return [...new Set([
            ...activeWarnings,
            ...(engine?.analysis?.rejectionReasons || [])
        ])];
    }, [activeRun?.warnings, engine?.analysis?.rejectionReasons]);

    const runAction = async (action: () => Promise<unknown>) => {
        setBusy(true);
        try {
            await action();
            await refresh();
            setError('');
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : String(requestError));
        } finally {
            setBusy(false);
        }
    };

    const runStress = async (scenario: Scenario) => {
        setBusy(true);
        try {
            const result = await niftyIronCondorApi.stressTest(scenario);
            setStress(previous => ({ ...previous, [scenario]: result }));
            setError('');
        } catch (requestError) {
            setError(requestError instanceof Error ? requestError.message : String(requestError));
        } finally {
            setBusy(false);
        }
    };

    const saveConfig = async () => {
        await runAction(() => niftyIronCondorApi.updateConfig(configDraft));
    };

    if (loading) {
        return <div className="p-8 text-sm font-semibold text-slate-500">Loading NIFTY Iron Condor workspace…</div>;
    }

    return (
        <section className="space-y-5 p-4 sm:p-6">
            <header className="flex flex-col justify-between gap-4 rounded-2xl border border-border bg-card p-5 sm:flex-row sm:items-center">
                <div>
                    <div className="flex items-center gap-2">
                        <Shield className="h-5 w-5 text-blue-500" />
                        <h1 className="text-xl font-black tracking-tight">NIFTY Weekly Iron Condor</h1>
                        <span className="rounded-full bg-amber-100 px-2.5 py-1 text-[10px] font-black uppercase tracking-wide text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                            Paper default
                        </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">Delta-selected, defined-risk four-leg position · Live execution requires explicit server-side gates.</p>
                </div>
                <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={busy} onClick={() => void refresh()}
                        className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs font-bold hover:bg-background disabled:opacity-50">
                        <RefreshCw size={14} /> Refresh
                    </button>
                    <button type="button" disabled={busy} onClick={() => void runAction(() => niftyIronCondorApi.analyze())}
                        className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-bold text-white hover:bg-blue-700 disabled:opacity-50">
                        Analyze market
                    </button>
                    {!activeRun && (
                        engine?.config.MODE === 'LIVE'
                            ? <button type="button" disabled={busy || !engine?.analysis?.eligible}
                                onClick={() => {
                                    if (window.confirm('This submits real Shoonya orders. Confirm you have completed paper validation and reviewed all four contracts. Continue?')) {
                                        const confirmation = window.prompt('Enter the private live confirmation token configured on the backend.');
                                        if (confirmation) void runAction(() => niftyIronCondorApi.liveEntry(confirmation));
                                    }
                                }}
                                className="rounded-lg bg-rose-600 px-3 py-2 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50">
                                Place LIVE iron condor
                            </button>
                            : <button type="button" disabled={busy || !engine?.analysis?.eligible}
                                onClick={() => void runAction(() => niftyIronCondorApi.paperEntry())}
                                className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50">
                                Record paper entry
                            </button>
                    )}
                    {activeRun && (
                        <button type="button" disabled={busy}
                            onClick={() => {
                                const isLive = activeRun.mode === 'LIVE';
                                if (!isLive || window.confirm('Submit broker orders to close this LIVE position? Shorts are closed before protective wings.')) {
                                    void runAction(() => niftyIronCondorApi.exit());
                                }
                            }}
                            className="rounded-lg border border-rose-300 px-3 py-2 text-xs font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-50">
                            Exit position
                        </button>
                    )}
                </div>
            </header>

            {error && <div role="alert" className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:bg-rose-950/30 dark:text-rose-200">{error}</div>}
            {engine?.lastError && <div role="alert" className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:bg-rose-950/30 dark:text-rose-200">{engine.lastError}</div>}

            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                {([
                    ['Delta', currentGreeks?.delta, 'Directional exposure'],
                    ['Gamma', currentGreeks?.gamma, 'Risk acceleration'],
                    ['Theta', currentGreeks?.theta, 'Daily time-decay sensitivity'],
                    ['Vega', currentGreeks?.vega, 'Sensitivity per IV point']
                ] as const).map(([label, value, help]) => (
                    <article key={label} className={`rounded-xl border bg-card p-4 ${warnings.some(warning => warning.toLowerCase().includes(label.toLowerCase())) ? 'border-amber-400 ring-1 ring-amber-400/30' : 'border-border'}`}>
                        <div className="flex items-center justify-between text-[10px] font-black uppercase tracking-widest text-slate-500">
                            {label}<Activity size={14} className="text-blue-500" />
                        </div>
                        <div className="mt-2 font-mono text-2xl font-black">{value === undefined ? '—' : value.toFixed(4)}</div>
                        <div className="mt-1 text-[10px] text-slate-500">{help}</div>
                    </article>
                ))}
            </div>

            <div className="grid gap-4 xl:grid-cols-[1.4fr_1fr]">
                <article className="overflow-hidden rounded-xl border border-border bg-card">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-4">
                        <div>
                            <h2 className="font-bold">Four-leg position</h2>
                            <p className="text-[10px] text-slate-500">{activeRun ? `Expiry ${activeRun.expiry}` : 'Candidate contracts from latest analysis'}</p>
                        </div>
                        <span className={`rounded-full px-2.5 py-1 text-[10px] font-black uppercase ${engine?.analysis?.eligible ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}>
                            {engine?.activeRun?.status || engine?.status || 'Not analyzed'}
                        </span>
                    </div>
                    <div className="overflow-x-auto">
                        <table className="w-full min-w-[850px] text-left text-xs">
                            <thead className="bg-background text-[9px] uppercase tracking-wider text-slate-500">
                                <tr>
                                    {['Symbol', 'Strike', 'CE/PE', 'Side', 'Quantity', 'LTP', 'Delta', 'Gamma', 'Theta', 'Vega', 'P&L'].map(label => (
                                        <th key={label} className="px-3 py-3 font-black">{label}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {currentLegs.map((leg, index) => {
                                    const pnl = (leg.ltp - leg.entryPrice) * leg.quantity * (leg.side === 'BUY' ? 1 : -1);
                                    return (
                                        <tr key={`${leg.token || leg.symbol}-${index}`} className="border-t border-border">
                                            <td className="px-3 py-3 font-semibold">{leg.symbol}</td>
                                            <td className="px-3 py-3 font-mono">{leg.strike}</td>
                                            <td className="px-3 py-3">{leg.type}</td>
                                            <td className={`px-3 py-3 font-bold ${leg.side === 'BUY' ? 'text-blue-600' : 'text-amber-600'}`}>{leg.side}</td>
                                            <td className="px-3 py-3 font-mono">{leg.quantity}</td>
                                            <td className="px-3 py-3 font-mono">{money(leg.ltp)}</td>
                                            <td className={`px-3 py-3 font-mono ${isShortDeltaWarning(leg, engine) ? 'font-black text-rose-600' : ''}`}>{leg.delta.toFixed(3)}</td>
                                            <td className="px-3 py-3 font-mono">{leg.gamma.toFixed(5)}</td>
                                            <td className="px-3 py-3 font-mono">{leg.theta.toFixed(3)}</td>
                                            <td className="px-3 py-3 font-mono">{leg.vega.toFixed(3)}</td>
                                            <td className={`px-3 py-3 font-mono font-bold ${pnl >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{money(pnl)}</td>
                                        </tr>
                                    );
                                })}
                                {currentLegs.length === 0 && <tr><td colSpan={11} className="px-4 py-8 text-center text-slate-500">Analyze current market data to select contracts.</td></tr>}
                            </tbody>
                        </table>
                    </div>
                </article>

                <div className="space-y-4">
                    <article className="rounded-xl border border-border bg-card p-4">
                        <h2 className="mb-3 font-bold">Position risk</h2>
                        <div className="grid grid-cols-2 gap-3 text-xs">
                            <Metric label="India VIX" value={currentVix ?? undefined} />
                            <Metric label="VIX regime" value={vixRegime} />
                            <Metric label="Net Δ change" value={activeRun ? (activeRun.currentGreeks.delta - activeRun.entryGreeks.delta).toFixed(4) : '—'} />
                            <Metric label="Net Γ change" value={activeRun && Math.abs(activeRun.entryGreeks.gamma) > 0
                                ? `${(((Math.abs(activeRun.currentGreeks.gamma) - Math.abs(activeRun.entryGreeks.gamma)) / Math.abs(activeRun.entryGreeks.gamma)) * 100).toFixed(1)}%`
                                : '—'} />
                            <Metric label="Entry IV" value={activeRun?.entryIv ? `${(activeRun.entryIv * 100).toFixed(2)}%` : '—'} />
                            <Metric label="Current IV" value={activeRun ? `${(activeRun.currentIv * 100).toFixed(2)}%` : meanIv ? `${(meanIv * 100).toFixed(2)}%` : '—'} />
                            <Metric label="Net credit" value={risk ? money(risk.credit) : '—'} />
                            <Metric label="Current P&L" value={activeRun ? money(currentPnl) : engine?.activeRun?.status === 'CLOSED' ? money(engine.activeRun.currentPnl) : '—'} />
                            <Metric label="Realised P&L" value={engine?.activeRun ? money(engine.activeRun.realizedPnl || 0) : '—'} />
                            <Metric label="Estimated costs" value={money(number(engine?.config.transactionCostEstimate, 0))} />
                            <Metric label="Unrealised P&L" value={activeRun ? money(activeRun.unrealizedPnl) : '—'} />
                            <Metric label="Close-out debit" value={activeRun ? money(activeRun.closeoutDebit) : '—'} />
                            <Metric label="Profit target" value={activeRun ? money(activeRun.profitTarget) : risk ? money(risk.credit * 0.5) : '—'} />
                            <Metric label="Stop-loss cap" value={activeRun ? money(activeRun.stopLoss) : risk ? money(Math.min(risk.credit * 1.5, risk.maxLoss)) : '—'} />
                            <Metric label="Max possible profit" value={risk ? money(risk.maxProfit) : '—'} />
                            <Metric label="Max possible loss" value={risk ? money(risk.maxLoss) : '—'} />
                            <Metric label="Call breakeven" value={risk ? risk.callBreakeven.toFixed(2) : '—'} />
                            <Metric label="Put breakeven" value={risk ? risk.putBreakeven.toFixed(2) : '—'} />
                        </div>
                        <div className="mt-3 border-t border-border pt-3 text-[10px] text-slate-500">
                            Estimated daily theta sensitivity: {currentGreeks ? money(currentGreeks.theta) : '—'} · not a guaranteed daily return.
                            {activeRun && <div className="mt-1">Current close-out debit: {money(activeRun.closeoutDebit)}</div>}
                        </div>
                    </article>

                    <article className="rounded-xl border border-border bg-card p-4">
                        <div className="mb-3 flex items-center gap-2">
                            <SlidersHorizontal size={15} className="text-blue-500" />
                            <h2 className="font-bold">Risk settings</h2>
                        </div>
                        <label className="mb-3 block text-[10px] font-semibold text-slate-500">
                            Execution mode
                            <select value={String(engine?.config.MODE || 'PAPER')} disabled={busy || Boolean(activeRun)}
                                onChange={event => void runAction(() => niftyIronCondorApi.updateConfig({ MODE: event.target.value }))}
                                className="mt-1 w-full rounded-lg border border-border bg-background px-2.5 py-2 text-xs font-bold text-foreground outline-none focus:border-blue-500">
                                <option value="PAPER">Paper — no broker orders</option>
                                <option value="LIVE">Live — environment gate required</option>
                            </select>
                        </label>
                        <div className={`grid max-h-80 grid-cols-2 gap-3 overflow-y-auto pr-1 ${activeRun ? 'opacity-50' : ''}`}>
                            {Object.entries(configDraft).filter(([, value]) => typeof value === 'number').map(([key, value]) => (
                                <ConfigInput key={key} label={key.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').trim()}
                                    value={value as number}
                                    disabled={busy || Boolean(activeRun)}
                                    step={key.toLowerCase().includes('ms') ? '1000' : key.toLowerCase().includes('percent') || key.toLowerCase().includes('delta') || key.toLowerCase().includes('rate') || key.toLowerCase().includes('multiplier') || key.toLowerCase().includes('tolerance') ? '0.01' : '1'}
                                    onChange={updated => setConfigDraft(previous => ({ ...previous, [key]: updated }))} />
                            ))}
                        </div>
                        <label className="mt-3 flex items-start gap-2 text-[10px] font-semibold text-slate-500">
                            <input type="checkbox" checked={Boolean(configDraft.EVENT_RISK_CLEARED)}
                                disabled={busy || Boolean(activeRun)}
                                onChange={event => setConfigDraft(previous => ({ ...previous, EVENT_RISK_CLEARED: event.target.checked }))}
                                className="mt-0.5 accent-blue-600" />
                            I reviewed the scheduled events and cleared this entry window.
                        </label>
                        <button type="button" disabled={busy || Boolean(activeRun)} onClick={() => void saveConfig()}
                            className="mt-3 w-full rounded-lg border border-border px-3 py-2 text-xs font-bold hover:bg-background disabled:opacity-50">Save settings</button>
                        {activeRun && <p className="mt-2 text-[10px] text-slate-500">Close the active position before changing execution or risk settings.</p>}
                    </article>
                </div>
            </div>

            <article className="rounded-xl border border-border bg-card p-4">
                <div className="mb-3 flex items-center justify-between">
                    <div>
                        <h2 className="font-bold">Greek repricing stress test</h2>
                            <p className="text-[10px] text-slate-500">Reprices each leg with Black–Scholes. VIX shock changes option IV using its historical relationship, or the configured fallback sensitivity.</p>
                    </div>
                    <span className="text-[10px] font-semibold text-slate-500">
                        IV percentile: {engine?.analysis?.ivPercentile == null ? 'history unavailable' : `${engine.analysis.ivPercentile.toFixed(0)}%`}
                        {' · '}VIX/IV: {engine?.analysis?.vixIvSensitivity?.toFixed(2) || number(engine?.config.vixToIvSensitivity, 0.5).toFixed(2)} IV points per VIX point
                    </span>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                    {SCENARIOS.map(scenario => {
                        const result = stress[scenario.key];
                        return (
                            <button key={scenario.key} type="button" disabled={busy || currentLegs.length !== 4}
                                onClick={() => void runStress(scenario.key)}
                                className="rounded-lg border border-border p-3 text-left transition-colors hover:border-blue-400 hover:bg-background disabled:opacity-50">
                                <div className="text-xs font-bold">{scenario.label}</div>
                                {result
                                    ? <div className={`mt-2 font-mono text-sm font-black ${result.pnl >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>Est. P&amp;L {money(result.pnl)}</div>
                                    : <div className="mt-2 text-[10px] text-slate-500">Run scenario</div>}
                                {result && <div className="mt-1 text-[10px] text-slate-500">Spot {result.spot.toFixed(2)} · IV {(result.volatility * 100).toFixed(2)}%</div>}
                            </button>
                        );
                    })}
                </div>
            </article>

            <div className="grid gap-4 md:grid-cols-2">
                <article className="rounded-xl border border-border bg-card p-4">
                    <h2 className="mb-2 flex items-center gap-2 font-bold"><AlertTriangle size={15} className="text-amber-500" />Risk alerts</h2>
                    {warnings.length
                        ? <ul className="space-y-1 text-xs text-amber-700 dark:text-amber-300">{warnings.map(item => <li key={item}>• {item}</li>)}</ul>
                        : <p className="flex items-center gap-2 text-xs text-slate-500"><CheckCircle2 size={14} className="text-emerald-500" />No configured alert thresholds breached.</p>}
                </article>
                <article className="rounded-xl border border-border bg-card p-4">
                    <h2 className="mb-2 font-bold">Entry decision</h2>
                    <p className="text-xs text-slate-500">
                        {engine?.analysis
                            ? engine.analysis.eligible
                                ? 'All currently implemented filters passed. Entry remains manual; live orders require explicit environment gates.'
                                : 'No entry: at least one configured risk/data filter did not pass.'
                            : 'Run market analysis to check contract freshness, delta selection, VIX regime, and maximum spread loss.'}
                    </p>
                </article>
            </div>
        </section>
    );
}

function Metric({ label, value }: { label: string; value: string | number | undefined }) {
    return (
        <div className="rounded-lg bg-background p-2.5">
            <div className="text-[9px] font-bold uppercase tracking-wide text-slate-500">{label}</div>
            <div className="mt-1 break-words font-mono text-xs font-bold">{value === undefined ? '—' : value}</div>
        </div>
    );
}

function ConfigInput({ label, value, step, disabled, onChange }: {
    label: string;
    value: number;
    step: string;
    disabled: boolean;
    onChange: (value: number) => void;
}) {
    return (
        <label className="text-[10px] font-semibold text-slate-500">
            {label}
            <input type="number" value={value} step={step} disabled={disabled}
                onChange={event => onChange(Number(event.target.value))}
                className="mt-1 w-full rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-xs text-foreground outline-none focus:border-blue-500 disabled:cursor-not-allowed" />
        </label>
    );
}
