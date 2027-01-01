import { timingSafeEqual } from 'node:crypto';
import { db } from './supabase.service';
import { shoonya } from './shoonya.service';
import { socketService } from './socket.service';
import {
    contractMatchesExpiry,
    getContractOptionType,
    getContractStrike,
    type IronCondorContract
} from './iron-condor.contract';
import {
    closeIronCondorLivePosition,
    executeIronCondorLiveEntry,
    IronCondorExecutionError,
    type ExecutionOrder
} from './iron-condor.execution';
import {
    blackScholesGreeks,
    blackScholesPrice,
    calculateIronCondorRisk,
    calculatePositionGreeks,
    calculatePositionPnl,
    DEFAULT_IRON_CONDOR_CONFIG,
    expiryYears,
    getPositionRiskWarnings,
    impliedVolatility,
    selectIronCondorLegs,
    simulateIronCondorStress,
    toGreekApiExpiry,
    validateGreekFreshness,
    validateGreekResponse,
    type IronCondorConfig,
    type IronCondorLeg,
    type OptionCandidate,
    type StressScenario
} from './iron-condor.math';
import {
    calculateEntryDate,
    formatNseDate,
    parseNseDate,
    selectCurrentWeeklyExpiry,
    toDateKey
} from './nifty.weekly.strategy';

type ExecutionMode = 'PAPER' | 'LIVE';

const NIFTY_OPTION_STRIKE_INTERVAL = 50;

interface IronCondorRun {
    mode: ExecutionMode;
    expiry: string;
    entrySpot: number;
    entryVix: number;
    entryIv: number;
    vixIvSensitivity: number;
    entryGreeks: ReturnType<typeof calculatePositionGreeks>;
    legs: IronCondorLeg[];
    risk: ReturnType<typeof calculateIronCondorRisk>;
    realizedPnl: number;
    unrealizedPnl: number;
    currentPnl: number;
    currentIv: number;
    currentVix: number;
    currentGreeks: ReturnType<typeof calculatePositionGreeks>;
    closeoutDebit: number;
    profitTarget: number;
    stopLoss: number;
    warnings: string[];
    status: string;
    createdAt: string;
    updatedAt: string;
    message: string;
    orders: ExecutionOrder[];
    completedAt?: string;
}

interface EngineState {
    enabled: boolean;
    status: string;
    config: IronCondorConfig & {
        MODE: ExecutionMode;
        VIX_LOW_MAX: number;
        VIX_NORMAL_MAX: number;
        VIX_ELEVATED_MAX: number;
        MIN_IV_HISTORY_SAMPLES: number;
        MIN_IV_PERCENTILE: number;
        MAX_INTRADAY_RANGE_PERCENT: number;
        EVENT_RISK_CLEARED: boolean;
        EVENT_RISK_CLEARED_DATE: string;
    };
    expiry: string | null;
    spot: number | null;
    vix: number | null;
    analysis: {
        eligible: boolean;
        rejectionReasons: string[];
        vixRegime: string;
        ivPercentile: number | null;
        vixIvSensitivity: number;
        legs: IronCondorLeg[];
        risk: ReturnType<typeof calculateIronCondorRisk> | null;
        greeks: ReturnType<typeof calculatePositionGreeks> | null;
        stress: ReturnType<typeof simulateIronCondorStress>[];
        estimatedCosts: number;
        analyzedAt: string;
    } | null;
    activeRun: IronCondorRun | null;
    lastError: string | null;
    updatedAt: string;
}

const LIVE_TRADING_ENABLED = process.env.ENABLE_NIFTY_IRON_CONDOR_LIVE === 'true';
const LIVE_CONFIRMATION_TOKEN = process.env.NIFTY_IRON_CONDOR_LIVE_CONFIRMATION || '';
const DEFAULT_CONFIG = {
    ...DEFAULT_IRON_CONDOR_CONFIG,
    MODE: 'PAPER' as const,
    VIX_LOW_MAX: 12,
    VIX_NORMAL_MAX: 20,
    VIX_ELEVATED_MAX: 30,
    MIN_IV_HISTORY_SAMPLES: 20,
    MIN_IV_PERCENTILE: 40,
    MAX_INTRADAY_RANGE_PERCENT: 0.8,
    EVENT_RISK_CLEARED: false,
    EVENT_RISK_CLEARED_DATE: ''
};
const DEFAULT_STATE: EngineState = {
    enabled: false,
    status: 'DISABLED',
    config: { ...DEFAULT_CONFIG },
    expiry: null,
    spot: null,
    vix: null,
    analysis: null,
    activeRun: null,
    lastError: null,
    updatedAt: new Date().toISOString()
};

function isPositive(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function getExpiryDate(value: string): string {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return value.trim();
    return toDateKey(parseNseDate(value));
}

function brokerExpiry(expiry: string): string {
    const [day, month, year] = formatNseDate(parseNseDate(expiry)).split('-');
    return `${day}${month}${year.slice(-2)}`;
}

function validateConfig(config: EngineState['config']): void {
    if (config.MODE !== 'PAPER' && config.MODE !== 'LIVE') throw new Error('Execution mode must be PAPER or LIVE');
    for (const [key, value] of Object.entries(config)) {
        if (key === 'MODE' || key === 'EVENT_RISK_CLEARED' || key === 'EVENT_RISK_CLEARED_DATE') continue;
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${key} must be a finite number`);
    }
    if (config.MODE === 'LIVE' && !LIVE_TRADING_ENABLED) {
        throw new Error('Live execution is disabled. Set ENABLE_NIFTY_IRON_CONDOR_LIVE=true only after completing paper-trading validation.');
    }
    if (config.MODE === 'LIVE' && !LIVE_CONFIRMATION_TOKEN) {
        throw new Error('Live execution also requires a private NIFTY_IRON_CONDOR_LIVE_CONFIRMATION token.');
    }
    if (config.maxLoss <= 0 || config.maxLoss > 2_000) throw new Error('Maximum theoretical loss must be between ₹1 and ₹2,000');
    if (config.transactionCostEstimate < 0 || config.riskFreeRate < 0 || config.riskFreeRate > 1
        || config.profitTargetFraction <= 0 || config.profitTargetFraction > 1
        || config.stopLossCreditMultiple <= 0 || config.priceValidationTolerance <= 0 || config.priceValidationTolerance >= 1
        || config.maxAbsNetVega <= 0 || config.vixToIvSensitivity <= 0 || config.vixToIvSensitivity > 5) {
        throw new Error('Risk, pricing, or transaction-cost configuration is outside its valid range');
    }
    if (!(config.shortDeltaMin > 0 && config.shortDeltaMin <= config.shortDeltaTarget
        && config.shortDeltaTarget <= config.shortDeltaMax && config.shortDeltaMax < 0.5)) {
        throw new Error('Short Delta range and target are inconsistent');
    }
    if (config.wingDeltaTarget <= 0 || config.wingDeltaTarget >= config.shortDeltaMin
        || config.wingDeltaTolerance <= 0 || config.maxGreekAgeMs <= 0 || config.maxQuoteAgeMs <= 0) {
        throw new Error('Protective wing and freshness settings are invalid');
    }
    if (!(config.VIX_LOW_MAX > 0 && config.VIX_LOW_MAX < config.VIX_NORMAL_MAX
        && config.VIX_NORMAL_MAX < config.VIX_ELEVATED_MAX)) {
        throw new Error('VIX regime thresholds must be strictly increasing');
    }
    if (!(config.deltaWarning > 0 && config.deltaWarning < config.deltaElevated
        && config.deltaElevated < config.deltaExitEvaluation)
        || !(config.gammaWarningMultiplier > 1 && config.gammaWarningMultiplier < config.gammaUrgentMultiplier)
        || !(config.ivWarningPoints > 0 && config.ivWarningPoints < config.ivElevatedPoints
            && config.ivElevatedPoints < config.ivRecalculatePoints
            && config.ivRecalculatePoints < config.ivExitEvaluationPoints)) {
        throw new Error('Delta, Gamma, and IV warning thresholds must be strictly increasing');
    }
    if (!Number.isInteger(config.MIN_IV_HISTORY_SAMPLES) || config.MIN_IV_HISTORY_SAMPLES < 1
        || config.MIN_IV_PERCENTILE < 0 || config.MIN_IV_PERCENTILE > 100
        || config.MAX_INTRADAY_RANGE_PERCENT <= 0
        || typeof config.EVENT_RISK_CLEARED !== 'boolean'
        || typeof config.EVENT_RISK_CLEARED_DATE !== 'string') {
        throw new Error('Historical-IV, range, or event-risk settings are invalid');
    }
}

function getVixRegime(vix: number, config: EngineState['config']): string {
    if (vix < config.VIX_LOW_MAX) return 'LOW';
    if (vix < config.VIX_NORMAL_MAX) return 'NORMAL';
    if (vix < config.VIX_ELEVATED_MAX) return 'ELEVATED';
    return 'EXTREME';
}

function istDateKey(now: number): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date(now));
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function istMinutes(date: Date): number {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, Number(part.value)]));
    return values.hour * 60 + values.minute;
}

function istMarketOpenEpochSeconds(now: number): string {
    return String(Date.parse(`${istDateKey(now)}T03:45:00.000Z`) / 1000);
}

class IronCondorEngine {
    private state: EngineState = { ...DEFAULT_STATE, config: { ...DEFAULT_CONFIG } };
    private busy = false;
    private monitorTimer: NodeJS.Timeout | null = null;

    async resume(): Promise<void> {
        const [savedConfig, activeRow] = await Promise.all([
            db.getNiftyIronCondorConfig(),
            db.getActiveNiftyIronCondorRun()
        ]);
        if (savedConfig?.config) {
            const config = { ...DEFAULT_CONFIG, ...savedConfig.config } as EngineState['config'];
            if (config.MODE === 'LIVE' && !LIVE_TRADING_ENABLED) config.MODE = 'PAPER';
            validateConfig(config);
            this.state.config = config;
            this.state.enabled = savedConfig.enabled && config.MODE === 'PAPER';
        }
        if (activeRow?.data) {
            this.state.activeRun = activeRow.data as IronCondorRun;
            this.state.status = String(activeRow.status);
            this.state.expiry = this.state.activeRun.expiry;
            this.state.enabled = false;
        } else {
            this.state.status = this.state.enabled ? 'READY' : 'DISABLED';
        }
        this.state.updatedAt = new Date().toISOString();
        if (this.state.activeRun && ['ACTIVE', 'EXIT_EVALUATION', 'EXITING', 'RECONCILIATION_REQUIRED'].includes(this.state.activeRun.status)) {
            this.startMonitoring();
        }
        this.emitState();
    }

    getState(): EngineState {
        return structuredClone(this.state);
    }

    async getLogs() {
        return db.getNiftyIronCondorLogs();
    }

    async updateConfig(input: Record<string, unknown>): Promise<EngineState> {
        const allowed = new Set(Object.keys(DEFAULT_CONFIG).filter(key => key !== 'EVENT_RISK_CLEARED_DATE'));
        const unknownKeys = Object.keys(input).filter(key => !allowed.has(key));
        if (unknownKeys.length) throw new Error(`Unknown Iron Condor setting(s): ${unknownKeys.join(', ')}`);
        if (this.state.activeRun && !['CLOSED', 'FAILED'].includes(this.state.activeRun.status)) {
            throw new Error('Risk settings cannot be changed while an Iron Condor position is active or unresolved');
        }
        const changes = Object.fromEntries(Object.entries(input));
        const config = { ...this.state.config, ...changes } as EngineState['config'];
        if (input.EVENT_RISK_CLEARED === true) config.EVENT_RISK_CLEARED_DATE = istDateKey(Date.now());
        if (input.EVENT_RISK_CLEARED === false) config.EVENT_RISK_CLEARED_DATE = '';
        validateConfig(config);
        this.state.config = config;
        await db.saveNiftyIronCondorConfig(this.state.enabled, config);
        this.touch();
        return this.getState();
    }

    async enable(): Promise<EngineState> {
        if (this.state.config.MODE === 'LIVE') {
            throw new Error('Live automated entry is not enabled; use the explicit live-entry action after all readiness checks.');
        }
        this.state.enabled = true;
        this.state.status = this.state.activeRun ? this.state.activeRun.status : 'READY';
        await db.saveNiftyIronCondorConfig(true, this.state.config);
        this.touch();
        return this.getState();
    }

    async disable(): Promise<EngineState> {
        this.state.enabled = false;
        if (!this.state.activeRun) this.state.status = 'DISABLED';
        await db.saveNiftyIronCondorConfig(false, this.state.config);
        this.touch();
        return this.getState();
    }

    async analyze(): Promise<EngineState> {
        if (this.busy) throw new Error('Iron Condor engine is processing a request; retry shortly');
        this.busy = true;
        this.state.lastError = null;
        try {
            const analysis = await this.buildAnalysis();
            this.state.analysis = analysis;
            this.state.expiry = analysis.legs[0]?.expiry || this.state.expiry;
            this.state.status = analysis.eligible ? 'ANALYSIS_READY' : 'ENTRY_SKIPPED';
            await this.log(analysis.eligible ? 'info' : 'warning',
                analysis.eligible ? 'Fresh Iron Condor analysis passed configured risk filters' : `Entry skipped: ${analysis.rejectionReasons.join('; ')}`);
            this.touch();
            return this.getState();
        } catch (error) {
            this.state.lastError = error instanceof Error ? error.message : String(error);
            this.state.status = 'DATA_UNRELIABLE';
            await this.log('error', `Iron Condor analysis failed: ${this.state.lastError}`);
            this.touch();
            throw error;
        } finally {
            this.busy = false;
        }
    }

    async enterPaper(): Promise<EngineState> {
        if (this.state.config.MODE !== 'PAPER') throw new Error('Paper entry is unavailable while execution mode is LIVE');
        if (this.state.activeRun && ['ACTIVE', 'ENTERING', 'EXIT_EVALUATION', 'EXITING', 'RECONCILIATION_REQUIRED'].includes(this.state.activeRun.status)) {
            throw new Error('An active Iron Condor run already exists; duplicate entry prevented');
        }
        const analyzed = await this.analyze();
        const analysis = analyzed.analysis;
        if (!analysis?.eligible || !analysis.risk) {
            throw new Error(analysis?.rejectionReasons.join('; ') || 'No qualifying Iron Condor analysis is available');
        }
        const expiry = getExpiryDate(analysis.legs[0].expiry);
        const prior = await db.getNiftyIronCondorRun(expiry);
        if (prior) throw new Error(`An Iron Condor run already exists for expiry ${expiry}`);

        const now = new Date().toISOString();
        const run: IronCondorRun = {
            mode: 'PAPER',
            expiry,
            entrySpot: this.state.spot || 0,
            entryVix: this.state.vix || 0,
            entryIv: analysis.legs.reduce((sum, leg) => sum + leg.iv, 0) / analysis.legs.length,
            vixIvSensitivity: analysis.vixIvSensitivity,
            entryGreeks: analysis.greeks!,
            legs: analysis.legs,
            risk: analysis.risk,
            realizedPnl: 0,
            unrealizedPnl: 0,
            currentPnl: 0,
            currentIv: analysis.legs.reduce((sum, leg) => sum + leg.iv, 0) / analysis.legs.length,
            currentVix: this.state.vix || 0,
            currentGreeks: analysis.greeks!,
            closeoutDebit: 0,
            profitTarget: analysis.risk.credit * this.state.config.profitTargetFraction,
            stopLoss: Math.min(
                analysis.risk.credit * this.state.config.stopLossCreditMultiple,
                analysis.risk.maxLoss
            ),
            warnings: [],
            status: 'ACTIVE',
            createdAt: now,
            updatedAt: now,
            message: 'Paper position. No broker orders were submitted.',
            orders: []
        };
        const inserted = await db.createNiftyIronCondorRun(expiry, 'ACTIVE', run);
        if (!inserted) throw new Error(`A strategy run already claimed expiry ${expiry}; duplicate entry prevented`);
        this.state.activeRun = run;
        this.state.status = 'ACTIVE';
        this.startMonitoring();
        await this.log('info', `Paper Iron Condor recorded for ${expiry}; theoretical maximum loss ₹${run.risk.maxLoss.toFixed(2)}`);
        this.touch();
        return this.getState();
    }

    async enterLive(confirmationToken: string): Promise<EngineState> {
        if (!LIVE_TRADING_ENABLED || !LIVE_CONFIRMATION_TOKEN || this.state.config.MODE !== 'LIVE') {
            throw new Error('Live execution requires MODE=LIVE and ENABLE_NIFTY_IRON_CONDOR_LIVE=true; it is never enabled automatically.');
        }
        const suppliedToken = Buffer.from(confirmationToken || '');
        const configuredToken = Buffer.from(LIVE_CONFIRMATION_TOKEN);
        if (suppliedToken.length !== configuredToken.length || !timingSafeEqual(suppliedToken, configuredToken)) {
            throw new Error('Live confirmation failed; no order was submitted.');
        }
        if (this.state.activeRun && ['ACTIVE', 'ENTERING', 'EXIT_EVALUATION', 'EXITING', 'RECONCILIATION_REQUIRED'].includes(this.state.activeRun.status)) {
            throw new Error('An active or unresolved Iron Condor run exists; duplicate live entry is blocked');
        }
        const analyzed = await this.analyze();
        const analysis = analyzed.analysis;
        if (!analysis?.eligible || !analysis.risk || analysis.legs.length !== 4) {
            throw new Error(analysis?.rejectionReasons.join('; ') || 'Fresh four-leg risk analysis is required before live entry');
        }
        const expiry = getExpiryDate(analysis.legs[0].expiry);
        const prior = await db.getNiftyIronCondorRun(expiry);
        if (prior) throw new Error(`An Iron Condor run already exists for expiry ${expiry}`);

        const now = new Date().toISOString();
        const averageIv = analysis.legs.reduce((sum, leg) => sum + leg.iv, 0) / analysis.legs.length;
        const run: IronCondorRun = {
            mode: 'LIVE',
            expiry,
            entrySpot: this.state.spot || 0,
            entryVix: this.state.vix || 0,
            entryIv: averageIv,
            vixIvSensitivity: analysis.vixIvSensitivity,
            entryGreeks: analysis.greeks!,
            currentGreeks: analysis.greeks!,
            legs: analysis.legs,
            risk: analysis.risk,
            realizedPnl: 0,
            unrealizedPnl: 0,
            currentPnl: 0,
            currentIv: averageIv,
            currentVix: this.state.vix || 0,
            closeoutDebit: 0,
            profitTarget: analysis.risk.credit * this.state.config.profitTargetFraction,
            stopLoss: Math.min(
                analysis.risk.credit * this.state.config.stopLossCreditMultiple,
                analysis.risk.maxLoss
            ),
            warnings: [],
            orders: [],
            status: 'ENTERING',
            createdAt: now,
            updatedAt: now,
            message: 'Live entry explicitly requested; long protective wings are submitted before short legs.'
        };
        const inserted = await db.createNiftyIronCondorRun(expiry, 'ENTERING', run);
        if (!inserted) throw new Error(`A strategy run already claimed expiry ${expiry}; duplicate entry prevented`);
        this.state.activeRun = run;
        this.state.status = run.status;
        this.startMonitoring();
        this.touch();

        const tagPrefix = `IC${Date.now().toString(36)}`;
        const persistOrders = async (orders: ExecutionOrder[]) => {
            run.orders = orders;
            run.legs = this.reconcileRunLegQuantities(run.legs, orders);
            run.updatedAt = new Date().toISOString();
            this.state.activeRun = run;
            await db.updateNiftyIronCondorRun(expiry, run.status, run);
            this.touch();
        };
        try {
            const result = await executeIronCondorLiveEntry(
                run.legs,
                shoonya,
                persistOrders,
                {
                    tagPrefix,
                    maxAcceptableLoss: this.state.config.maxLoss,
                    transactionCosts: this.state.config.transactionCostEstimate
                }
            );
            run.legs = run.legs.map((leg, index) => ({
                ...leg,
                quantity: result.fills[index],
                entryPrice: result.averagePrices[index],
                ltp: result.averagePrices[index]
            }));
            run.risk = calculateIronCondorRisk(run.legs, this.state.config.transactionCostEstimate);
            run.entryGreeks = calculatePositionGreeks(run.legs);
            run.currentGreeks = run.entryGreeks;
            run.status = 'ACTIVE';
            run.updatedAt = new Date().toISOString();
            await db.updateNiftyIronCondorRun(expiry, run.status, run);
            this.state.activeRun = run;
            this.state.status = run.status;
            await this.log('info', `Live Iron Condor entry confirmed by OrderBook, TradeBook and PositionBook for ${expiry}`);
            this.touch();
            return this.getState();
        } catch (error) {
            run.status = error instanceof IronCondorExecutionError && error.unresolved
                ? 'RECONCILIATION_REQUIRED'
                : 'FAILED';
            run.message = error instanceof Error ? error.message : String(error);
                run.legs = this.reconcileRunLegQuantities(run.legs, run.orders);
            run.updatedAt = new Date().toISOString();
            this.state.activeRun = run.status === 'RECONCILIATION_REQUIRED' ? run : null;
            this.state.status = run.status;
            if (run.status === 'RECONCILIATION_REQUIRED') this.startMonitoring();
            else this.stopMonitoring();
            await db.updateNiftyIronCondorRun(expiry, run.status, run);
            await this.log('error', `Live entry ${run.status.toLowerCase()}: ${run.message}`);
            this.touch();
            throw error;
        }
    }

    async exit(): Promise<EngineState> {
        let run = this.state.activeRun;
        if (!run) throw new Error('No active Iron Condor position is available to exit');
        if (this.busy) throw new Error('Iron Condor engine is processing; retry the exit shortly');
        if (run.mode === 'PAPER') {
            await this.refreshPosition();
            run = this.state.activeRun;
            if (!run || run.status === 'CLOSED') return this.getState();
        }
        if (!['ACTIVE', 'EXIT_EVALUATION', 'EXITING', 'RECONCILIATION_REQUIRED'].includes(run.status)) {
            throw new Error(`Position with status ${run.status} cannot be exited through the normal workflow`);
        }
        this.busy = true;
        try {
            if (run.mode === 'LIVE') await this.exitLiveRun(run);
            else {
                run.realizedPnl = run.currentPnl;
                run.unrealizedPnl = 0;
                run.legs = run.legs.map(leg => ({ ...leg, quantity: 0 }));
                run.status = 'CLOSED';
                run.completedAt = new Date().toISOString();
                run.updatedAt = run.completedAt;
                await db.updateNiftyIronCondorRun(run.expiry, run.status, run);
                this.state.status = run.status;
                this.stopMonitoring();
                this.touch();
            }
            return this.getState();
        } finally {
            this.busy = false;
        }
    }

    async simulate(scenario: StressScenario) {
        const activeRun = this.state.activeRun;
        const run = activeRun && !['CLOSED', 'FAILED'].includes(activeRun.status) ? activeRun : null;
        const legs = run?.legs || this.state.analysis?.legs;
        if (!legs?.length) throw new Error('Analyze or open an Iron Condor position before stress testing');
        const allowed: StressScenario[] = ['NIFTY_UP_200', 'NIFTY_DOWN_200', 'VIX_UP_3', 'ONE_TRADING_DAY'];
        if (!allowed.includes(scenario)) throw new Error('Unsupported stress scenario');
        const expiry = run?.expiry || getExpiryDate(legs[0].expiry);
        const years = expiryYears(`${expiry}T10:00:00.000Z`, Date.now());
        return simulateIronCondorStress(
            legs,
            this.state.spot || run?.entrySpot || 0,
            years,
            this.state.config.riskFreeRate,
            scenario,
            run?.currentIv || legs.reduce((sum, leg) => sum + leg.iv, 0) / legs.length,
            this.state.config.transactionCostEstimate,
            run?.vixIvSensitivity || this.state.analysis?.vixIvSensitivity || this.state.config.vixToIvSensitivity
        );
    }

    async refreshPosition(): Promise<EngineState> {
        const run = this.state.activeRun;
        if (!run || !['ACTIVE', 'EXIT_EVALUATION', 'EXITING', 'RECONCILIATION_REQUIRED'].includes(run.status)) {
            throw new Error('No active Iron Condor position is available for refresh');
        }
        if (this.busy) throw new Error('Iron Condor engine is processing a request; retry shortly');
        this.busy = true;
        try {
            const [spotQuote, vixQuote] = await Promise.all([
                shoonya.getQuotes('NSE', '26000') as Promise<any>,
                shoonya.getQuotes('NSE', '26017') as Promise<any>
            ]);
            const spot = Number(spotQuote?.lp);
            const vix = Number(vixQuote?.lp);
            if (spotQuote?.stat !== 'Ok' || !isPositive(spot) || vixQuote?.stat !== 'Ok' || !isPositive(vix)) {
                throw new Error('Spot or India VIX feed is missing or invalid; position Greeks are unreliable');
            }
            if (run.mode === 'LIVE') {
                const brokerPositions = await shoonya.getPositionsStrict();
                for (const leg of run.legs) {
                    const position = brokerPositions.find(row => String(row.tsym || '') === leg.symbol);
                    const actual = position ? Number(position.netqty) : 0;
                    const expected = leg.quantity * (leg.side === 'BUY' ? 1 : -1);
                    if (!Number.isFinite(actual) || actual !== expected) {
                        throw new Error(`Shoonya PositionBook does not reconcile ${leg.symbol}; automatic actions are suspended`);
                    }
                }
            }
            const now = Date.now();
            const currentLegs: IronCondorLeg[] = [];
            for (const leg of run.legs) {
                const quote: any = await shoonya.getQuotes('NFO', leg.token);
                const price = Number(quote?.lp);
                if (quote?.stat !== 'Ok' || !isPositive(price)) throw new Error(`Fresh LTP is missing for ${leg.symbol}`);
                const bid = isPositive(Number(quote?.bp1)) ? Number(quote.bp1) : undefined;
                const ask = isPositive(Number(quote?.sp1)) ? Number(quote.sp1) : undefined;
                const referencePrice = bid && ask && ask >= bid ? (bid + ask) / 2 : price;
                const years = expiryYears(`${run.expiry}T10:00:00.000Z`, now);
                const iv = impliedVolatility(referencePrice, spot, leg.strike, years, this.state.config.riskFreeRate, leg.type);
                const modelPrice = blackScholesPrice(spot, leg.strike, years, this.state.config.riskFreeRate, iv, leg.type);
                const response = await shoonya.getOptionGreek({
                    exch: 'NFO',
                    tsym: leg.symbol,
                    exd: toGreekApiExpiry(leg.expiry),
                    strprc: leg.strike,
                    sptprc: spot,
                    cnt: 10,
                    ltp: 0,
                    int_rate: this.state.config.riskFreeRate,
                    volatility: iv,
                    optt: leg.type
                });
                validateGreekFreshness(response.request_time, Date.now(), this.state.config.maxGreekAgeMs);
                const greeks = validateGreekResponse(
                    response,
                    leg.type,
                    referencePrice,
                    modelPrice,
                    this.state.config.priceValidationTolerance,
                    bid,
                    ask
                );
                currentLegs.push({
                    ...leg,
                    ltp: price,
                    bid,
                    ask,
                    iv,
                    ...greeks,
                    receivedAt: now,
                    quoteReceivedAt: now,
                    greekReceivedAt: Date.now()
                });
            }
            const currentGreeks = calculatePositionGreeks(currentLegs);
            const currentIv = currentLegs.reduce((sum, leg) => sum + leg.iv, 0) / currentLegs.length;
            const closePrices = currentLegs.map(leg => leg.side === 'BUY' ? (leg.bid || leg.ltp) : (leg.ask || leg.ltp));
            const grossPnl = calculatePositionPnl(currentLegs, closePrices);
            const currentPnl = grossPnl - this.state.config.transactionCostEstimate;
            const closeoutDebit = currentLegs.reduce((sum, leg) => {
                const closePrice = leg.side === 'SELL' ? (leg.ask || leg.ltp) : (leg.bid || leg.ltp);
                return sum + (leg.side === 'SELL' ? 1 : -1) * closePrice * leg.quantity;
            }, 0);
            const warnings = getPositionRiskWarnings(
                currentLegs,
                run.entryGreeks,
                this.state.config,
                (currentIv - run.entryIv) * 100
            );
            const shortCall = currentLegs.find(leg => leg.type === 'CE' && leg.side === 'SELL');
            const shortPut = currentLegs.find(leg => leg.type === 'PE' && leg.side === 'SELL');
            if (shortCall && spot >= shortCall.strike) warnings.push('NIFTY has tested or broken the short CE strike');
            if (shortPut && spot <= shortPut.strike) warnings.push('NIFTY has tested or broken the short PE strike');
            if (spot >= run.risk.callBreakeven || spot <= run.risk.putBreakeven) {
                warnings.push('Underlying moved beyond the iron-condor breakeven; breakout exit evaluation required');
            }
            const stopLoss = Math.min(run.risk.credit * this.state.config.stopLossCreditMultiple, run.risk.maxLoss);
            if (currentPnl >= run.risk.credit * this.state.config.profitTargetFraction) warnings.push('Profit target reached; evaluate exit');
            if (currentPnl <= -stopLoss) warnings.push('Configured stop-loss reached; evaluate exit');
            const expiryText = formatNseDate(new Date(`${run.expiry}T00:00:00.000Z`));
            const lastSafeExitDate = calculateEntryDate(expiryText, [], 2);
            const expiryExitDue = istDateKey(now) >= lastSafeExitDate;
            if (expiryExitDue) warnings.push('Two-trading-day expiry exit threshold reached');

            run.legs = currentLegs;
            run.currentGreeks = currentGreeks;
            run.currentIv = currentIv;
            run.currentVix = vix;
            run.closeoutDebit = closeoutDebit;
            run.unrealizedPnl = currentPnl;
            run.currentPnl = currentPnl + run.realizedPnl;
            run.warnings = warnings;
            run.updatedAt = new Date().toISOString();
            const immediateExitEvaluation = warnings.some(warning =>
                warning.includes('stop-loss reached')
                || warning.includes('Profit target reached')
                || warning.includes('short CE strike')
                || warning.includes('short PE strike')
                || warning.includes('beyond the iron-condor breakeven')
                || warning.includes('Delta reached exit-evaluation level')
                || warning.includes('IV increase reached exit-evaluation level')
                || warning.includes('Two-trading-day expiry exit threshold')
            );
            if (immediateExitEvaluation) {
                run.status = 'EXIT_EVALUATION';
                this.state.status = run.status;
            }
            if (expiryExitDue) run.status = 'EXIT_EVALUATION';
            this.state.spot = spot;
            this.state.vix = vix;
            this.state.activeRun = run;
            this.state.lastError = null;
            this.state.status = run.status;
            await db.updateNiftyIronCondorRun(run.expiry, run.status, run);
            this.touch();
            if (run.mode === 'LIVE' && run.status === 'EXIT_EVALUATION') {
                await this.exitLiveRun(run);
                return this.getState();
            }
            if (run.mode === 'PAPER' && run.status === 'EXIT_EVALUATION') {
                run.realizedPnl = run.currentPnl;
                run.unrealizedPnl = 0;
                run.legs = run.legs.map(leg => ({ ...leg, quantity: 0 }));
                run.status = 'CLOSED';
                run.completedAt = new Date().toISOString();
                run.updatedAt = run.completedAt;
                run.message = 'Paper position closed by configured target, stop-loss, or expiry rule.';
                this.state.status = run.status;
                await db.updateNiftyIronCondorRun(run.expiry, run.status, run);
                await this.log('info', `Paper Iron Condor closed at configured exit threshold; realized P&L ₹${run.realizedPnl.toFixed(2)}`);
                this.stopMonitoring();
                this.touch();
            }
            return this.getState();
        } catch (error) {
            this.state.lastError = error instanceof Error ? error.message : String(error);
            this.state.status = 'DATA_UNRELIABLE';
            await this.log('error', `Position refresh failed: ${this.state.lastError}`);
            this.touch();
            throw error;
        } finally {
            this.busy = false;
        }
    }

    private async buildAnalysis(): Promise<NonNullable<EngineState['analysis']>> {
        const config = this.state.config;
        const now = Date.now();
        const configuredExpiries = await db.getManualExpiries();
        const expiry = selectCurrentWeeklyExpiry(
            configuredExpiries,
            istDateKey(now),
            istMinutes(new Date(now))
        );
        if (!expiry) throw new Error('No unexpired NIFTY weekly expiry is configured in manual_expiry_settings');
        const expiryKey = getExpiryDate(expiry);

        const [spotQuote, vixQuote] = await Promise.all([
            shoonya.getQuotes('NSE', '26000') as Promise<any>,
            shoonya.getQuotes('NSE', '26017') as Promise<any>
        ]);
        const spot = Number(spotQuote?.lp);
        const vix = Number(vixQuote?.lp);
        if (spotQuote?.stat !== 'Ok' || !isPositive(spot)) throw new Error('Live NIFTY spot quote is missing or invalid');
        if (vixQuote?.stat !== 'Ok' || !isPositive(vix)) throw new Error('Live India VIX quote is missing or invalid');
        const candles = await shoonya.getTimePriceSeries(
            'NSE',
            '26000',
            istMarketOpenEpochSeconds(now),
            String(Math.floor(now / 1000)),
            '5'
        );
        const candleHighs = candles.map((row: any) => Number(row.inth ?? row.h)).filter(isPositive);
        const candleLows = candles.map((row: any) => Number(row.intl ?? row.l)).filter(isPositive);
        if (candleHighs.length === 0 || candleLows.length === 0) {
            throw new Error('NIFTY intraday candles are unavailable; range-bound entry filter cannot be evaluated');
        }
        const intradayRangePercent = (Math.max(...candleHighs) - Math.min(...candleLows)) / spot * 100;

        const masterContracts: IronCondorContract[] = [];
        const searchErrors: string[] = [];
        for (const searchText of ['NIFTY CE', 'NIFTY']) {
            try {
                const results = await shoonya.searchScrip('NFO', searchText) as IronCondorContract[];
                if (Array.isArray(results)) masterContracts.push(...results);
            } catch (error) {
                searchErrors.push(error instanceof Error ? error.message : String(error));
            }
        }
        const uniqueContracts = Array.from(new Map(masterContracts
            .filter(contract => contract.token && contract.tsym)
            .map(contract => [String(contract.token), contract])).values());
        const anchorContract = uniqueContracts
            .filter(contract => contractMatchesExpiry(contract, expiryKey)
                && (!contract.exch || contract.exch === 'NFO')
                && getContractOptionType(contract) !== null
                && isPositive(getContractStrike(contract))
                && Boolean(contract.token && contract.tsym))
            .sort((a, b) => Math.abs(getContractStrike(a) - spot) - Math.abs(getContractStrike(b) - spot))[0];
        const masterSeedStrike = anchorContract
            ? getContractStrike(anchorContract)
            : uniqueContracts
                .map(getContractStrike)
                .filter(isPositive)
                .sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot))[0];
        const anchorStrike = masterSeedStrike
            || Math.round(spot / NIFTY_OPTION_STRIKE_INTERVAL) * NIFTY_OPTION_STRIKE_INTERVAL;
        const anchorSymbol = anchorContract?.tsym || `NIFTY${brokerExpiry(expiry)}C${anchorStrike}`;
        if (!anchorContract) {
            await db.addNiftyIronCondorLog(
                expiryKey,
                'warning',
                `Shoonya SearchScrip did not return a ${expiry} option seed; using ${masterSeedStrike ? 'a strike from another listed NIFTY option' : `the ${NIFTY_OPTION_STRIKE_INTERVAL}-point NIFTY strike step`} only to seed GetOptionChain${searchErrors.length ? `: ${searchErrors.join('; ')}` : ''}`
            );
        }
        const chain = await shoonya.getOptionChain('NFO', anchorSymbol, anchorStrike, 15) as IronCondorContract[];
        if (!Array.isArray(chain) || chain.length === 0) throw new Error('Shoonya returned an empty NIFTY option chain');
        const years = expiryYears(`${expiryKey}T10:00:00.000Z`, now);
        const modelCandidates: Array<{ contract: IronCondorContract; candidate: OptionCandidate }> = [];
        const otmContracts = chain.filter(contract => {
            const strike = getContractStrike(contract);
            const type = getContractOptionType(contract);
            if ((contract.exch && contract.exch !== 'NFO') || !contract.token || !contract.tsym
                || (type !== 'CE' && type !== 'PE') || !isPositive(strike)) return false;
            if (type === 'CE' ? strike <= spot : strike >= spot) return false;
            return contractMatchesExpiry(contract, expiryKey);
        });
        for (let offset = 0; offset < otmContracts.length; offset += 10) {
            const batch = otmContracts.slice(offset, offset + 10);
            const quotes = await Promise.all(batch.map(contract => shoonya.getQuotes('NFO', String(contract.token)) as Promise<any>));
            const quoteReceivedAt = Date.now();
            for (let index = 0; index < batch.length; index += 1) {
                const contract = batch[index];
                const quote = quotes[index];
                const strike = getContractStrike(contract);
                const type = getContractOptionType(contract);
                if (!type) continue;
                const ltp = Number(quote?.lp);
                const lotSize = Number(contract.ls);
                if (quote?.stat !== 'Ok' || !isPositive(ltp) || !Number.isInteger(lotSize) || lotSize <= 0) continue;
                const bid = isPositive(Number(quote?.bp1)) ? Number(quote.bp1) : undefined;
                const ask = isPositive(Number(quote?.sp1)) ? Number(quote.sp1) : undefined;
                const referencePrice = bid && ask && ask >= bid ? (bid + ask) / 2 : ltp;
                const iv = impliedVolatility(referencePrice, spot, strike, years, config.riskFreeRate, type);
                const modelGreeks = blackScholesGreeks(spot, strike, years, config.riskFreeRate, iv, type);
                modelCandidates.push({
                    contract,
                    candidate: {
                        symbol: contract.tsym!,
                        token: contract.token!,
                        expiry,
                        strike,
                        type,
                        lotSize,
                        ltp,
                        bid,
                        ask,
                        iv,
                        ...modelGreeks,
                        receivedAt: quoteReceivedAt,
                        quoteReceivedAt
                    }
                });
            }
            if (offset + 10 < otmContracts.length) await new Promise(resolve => setTimeout(resolve, 1_000));
        }
        if (modelCandidates.length === 0) throw new Error('No valid same-expiry contracts with current option-chain prices were returned');

        const shortlisted = new Map<string, { contract: IronCondorContract; candidate: OptionCandidate }>();
        for (const type of ['CE', 'PE'] as const) {
            const sideContracts = modelCandidates.filter(item => item.candidate.type === type);
            const groups = [
                sideContracts.filter(item => Math.abs(item.candidate.delta) >= config.shortDeltaMin
                    && Math.abs(item.candidate.delta) <= config.shortDeltaMax)
                    .sort((a, b) => Math.abs(Math.abs(a.candidate.delta) - config.shortDeltaTarget) - Math.abs(Math.abs(b.candidate.delta) - config.shortDeltaTarget)).slice(0, 4),
                sideContracts.filter(item => Math.abs(Math.abs(item.candidate.delta) - config.wingDeltaTarget) <= config.wingDeltaTolerance)
                    .sort((a, b) => Math.abs(Math.abs(a.candidate.delta) - config.wingDeltaTarget) - Math.abs(Math.abs(b.candidate.delta) - config.wingDeltaTarget)).slice(0, 4)
            ];
            for (const group of groups) for (const item of group) shortlisted.set(item.candidate.token, item);
        }

        const freshCandidates: OptionCandidate[] = [];
        for (const { contract, candidate } of shortlisted.values()) {
            let ltp = candidate.ltp;
            let bid = candidate.bid;
            let ask = candidate.ask;
            let quoteReceivedAt = candidate.quoteReceivedAt || candidate.receivedAt;
            if (Date.now() - quoteReceivedAt > config.maxQuoteAgeMs) {
                const quote: any = await shoonya.getQuotes('NFO', candidate.token);
                quoteReceivedAt = Date.now();
                ltp = Number(quote?.lp);
                bid = isPositive(Number(quote?.bp1)) ? Number(quote.bp1) : undefined;
                ask = isPositive(Number(quote?.sp1)) ? Number(quote.sp1) : undefined;
                if (quote?.stat !== 'Ok' || !isPositive(ltp)) {
                    throw new Error(`Fresh quote is missing for selected contract ${candidate.symbol}`);
                }
            }
            const referencePrice = bid && ask && ask >= bid ? (bid + ask) / 2 : ltp;
            const iv = impliedVolatility(
                referencePrice,
                spot,
                candidate.strike,
                years,
                config.riskFreeRate,
                candidate.type
            );
            const modelPrice = blackScholesPrice(spot, candidate.strike, years, config.riskFreeRate, iv, candidate.type);
            const greekResponse = await shoonya.getOptionGreek({
                exch: 'NFO',
                tsym: candidate.symbol,
                exd: toGreekApiExpiry(expiry),
                strprc: candidate.strike,
                sptprc: spot,
                cnt: 10,
                ltp: 0,
                int_rate: config.riskFreeRate,
                volatility: iv,
                optt: candidate.type
            });
            const greekReceivedAt = Date.now();
            validateGreekFreshness(greekResponse.request_time, greekReceivedAt, config.maxGreekAgeMs);
            const greeks = validateGreekResponse(
                greekResponse,
                candidate.type,
                referencePrice,
                modelPrice,
                config.priceValidationTolerance,
                bid,
                ask
            );
            const lotSize = Number(candidate.lotSize || contract.ls);
            if (!Number.isInteger(lotSize) || lotSize <= 0) {
                throw new Error(`Invalid current contract lot size for ${candidate.symbol}`);
            }
            freshCandidates.push({
                ...candidate,
                ltp,
                bid: isPositive(bid) ? bid : undefined,
                ask: isPositive(ask) ? ask : undefined,
                lotSize,
                iv,
                ...greeks,
                receivedAt: greekReceivedAt,
                quoteReceivedAt,
                greekReceivedAt
            });
        }

        const vixRegime = getVixRegime(vix, config);
        const rejectionReasons: string[] = [];
        if (vixRegime === 'EXTREME') rejectionReasons.push('India VIX is in the configured extreme-volatility regime');
        if (intradayRangePercent > config.MAX_INTRADAY_RANGE_PERCENT) {
            rejectionReasons.push(`NIFTY intraday range ${intradayRangePercent.toFixed(2)}% exceeds configured ${config.MAX_INTRADAY_RANGE_PERCENT.toFixed(2)}%`);
        }
        if (!config.EVENT_RISK_CLEARED || config.EVENT_RISK_CLEARED_DATE !== istDateKey(now)) {
            rejectionReasons.push('Entry blocked until scheduled-event risk is explicitly reviewed and cleared for today');
        }
        let legs: IronCondorLeg[] = [];
        let risk: ReturnType<typeof calculateIronCondorRisk> | null = null;
        let greeks: ReturnType<typeof calculatePositionGreeks> | null = null;
        let ivPercentile: number | null = null;
        let vixIvSensitivity = config.vixToIvSensitivity;
        try {
            legs = selectIronCondorLegs(freshCandidates, config, Date.now()) as IronCondorLeg[];
            risk = calculateIronCondorRisk(legs, config.transactionCostEstimate);
            greeks = calculatePositionGreeks(legs);
            if (risk.credit <= 0) rejectionReasons.push('Selected four-leg position does not produce positive net credit');
            if (risk.maxLoss > config.maxLoss) rejectionReasons.push(`Maximum theoretical loss ₹${risk.maxLoss.toFixed(2)} exceeds limit ₹${config.maxLoss.toFixed(2)}`);
            const currentIv = legs.reduce((sum, leg) => sum + leg.iv, 0) / legs.length;
            const history = await db.getNiftyIronCondorMarketHistory(60);
            const historicalIvs = history.map(row => Number(row.implied_volatility)).filter(value => Number.isFinite(value) && value > 0);
            const pairedHistory = history.map(row => ({
                iv: Number(row.implied_volatility),
                vix: Number(row.india_vix)
            })).filter(row => Number.isFinite(row.iv) && row.iv > 0 && Number.isFinite(row.vix) && row.vix > 0);
            if (historicalIvs.length >= config.MIN_IV_HISTORY_SAMPLES) {
                ivPercentile = historicalIvs.filter(value => value <= currentIv).length / historicalIvs.length * 100;
                if (ivPercentile < config.MIN_IV_PERCENTILE) {
                    rejectionReasons.push(`Current IV percentile ${ivPercentile.toFixed(1)} is below the configured ${config.MIN_IV_PERCENTILE}`);
                }
            } else {
                rejectionReasons.push(`Insufficient historical IV observations (${historicalIvs.length}/${config.MIN_IV_HISTORY_SAMPLES})`);
            }
            if (pairedHistory.length >= config.MIN_IV_HISTORY_SAMPLES) {
                const meanIv = pairedHistory.reduce((sum, row) => sum + row.iv, 0) / pairedHistory.length;
                const meanVix = pairedHistory.reduce((sum, row) => sum + row.vix, 0) / pairedHistory.length;
                const variance = pairedHistory.reduce((sum, row) => sum + (row.vix - meanVix) ** 2, 0);
                const covariance = pairedHistory.reduce((sum, row) => sum + (row.vix - meanVix) * (row.iv - meanIv), 0);
                const empiricalSensitivity = variance > 0 ? covariance / variance * 100 : 0;
                if (Number.isFinite(empiricalSensitivity) && empiricalSensitivity > 0 && empiricalSensitivity <= 5) {
                    vixIvSensitivity = empiricalSensitivity;
                }
            }
            await db.saveNiftyIronCondorMarketSample(istDateKey(now), currentIv, spot, vix);
        } catch (error) {
            rejectionReasons.push(error instanceof Error ? error.message : String(error));
        }
        const stress = legs.length === 4 && risk
            ? (['NIFTY_UP_200', 'NIFTY_DOWN_200', 'VIX_UP_3', 'ONE_TRADING_DAY'] as const).map(scenario =>
                simulateIronCondorStress(
                    legs,
                    spot,
                    years,
                    config.riskFreeRate,
                    scenario,
                    legs.reduce((sum, leg) => sum + leg.iv, 0) / legs.length,
                    config.transactionCostEstimate,
                    vixIvSensitivity
                ))
            : [];
        this.state.spot = spot;
        this.state.vix = vix;
        return {
            eligible: rejectionReasons.length === 0 && legs.length === 4 && Boolean(risk && risk.credit > 0 && risk.maxLoss <= config.maxLoss),
            rejectionReasons,
            vixRegime,
            ivPercentile,
            vixIvSensitivity,
            legs,
            risk,
            greeks,
            stress,
            estimatedCosts: config.transactionCostEstimate,
            analyzedAt: new Date().toISOString()
        };
    }

    private async log(level: string, message: string): Promise<void> {
        await db.addNiftyIronCondorLog(this.state.expiry ? getExpiryDate(this.state.expiry) : null, level, message);
    }

    private async exitLiveRun(run: IronCondorRun): Promise<void> {
        if (run.orders.some(order => ['INTENT', 'UNKNOWN', 'ACCEPTED', 'PARTIAL'].includes(order.status))) {
            throw new Error('A prior live order is unresolved; reconcile OrderBook, TradeBook and PositionBook before sending another order');
        }
        run.status = 'EXITING';
        this.state.status = run.status;
        await db.updateNiftyIronCondorRun(run.expiry, run.status, run);
        this.touch();
        const tagPrefix = `ICX${Date.now().toString(36)}`;
        const persistOrders = async (orders: ExecutionOrder[]) => {
            run.orders = orders;
            run.legs = this.reconcileRunLegQuantities(run.legs, orders);
            run.updatedAt = new Date().toISOString();
            this.state.activeRun = run;
            await db.updateNiftyIronCondorRun(run.expiry, run.status, run);
            this.touch();
        };
        try {
            const closingLegs = run.legs.map(leg => ({ ...leg }));
            run.orders = await closeIronCondorLivePosition(closingLegs, shoonya, persistOrders, {
                tagPrefix,
                existingOrders: run.orders
            });
            let realized = 0;
            closingLegs.forEach((leg, index) => {
                const suffix = `${tagPrefix}-${leg.side === 'SELL' ? 'XS' : 'XL'}-${index}`;
                const closingOrder = run.orders.find(order => order.tag === suffix);
                if (closingOrder && closingOrder.filledQuantity === leg.quantity) {
                    realized += (leg.side === 'BUY' ? 1 : -1)
                        * (closingOrder.averagePrice - leg.entryPrice)
                        * closingOrder.filledQuantity;
                }
            });
            run.realizedPnl = realized - this.state.config.transactionCostEstimate;
            run.unrealizedPnl = 0;
            run.currentPnl = run.realizedPnl;
            run.legs = run.legs.map(leg => ({ ...leg, quantity: 0 }));
            run.status = 'CLOSED';
            run.completedAt = new Date().toISOString();
            run.updatedAt = run.completedAt;
            run.message = 'All short quantities were closed before protective wings; broker PositionBook confirms flat positions.';
            this.state.status = run.status;
            await db.updateNiftyIronCondorRun(run.expiry, run.status, run);
            await this.log('info', `Live Iron Condor exit confirmed; realized P&L ₹${run.realizedPnl.toFixed(2)}`);
            this.stopMonitoring();
            this.touch();
        } catch (error) {
            run.status = 'EXITING';
            run.message = error instanceof Error ? error.message : String(error);
            run.updatedAt = new Date().toISOString();
            this.state.status = run.status;
            await db.updateNiftyIronCondorRun(run.expiry, run.status, run);
            await this.log('error', `Live exit requires reconciliation: ${run.message}`);
            this.touch();
            throw error;
        }
    }

    private reconcileRunLegQuantities(legs: IronCondorLeg[], orders: ExecutionOrder[]): IronCondorLeg[] {
        return legs.map((leg, index) => {
            const openingKind = leg.side === 'BUY' ? 'W' : 'S';
            const closingKinds = leg.side === 'BUY' ? ['FW', 'XL'] : ['FS', 'XS'];
            const opening = orders.find(order => order.tag.endsWith(`-${openingKind}-${index}`));
            const closedQuantity = orders
                .filter(order => closingKinds.some(kind => order.tag.endsWith(`-${kind}-${index}`)))
                .reduce((sum, order) => sum + order.filledQuantity, 0);
            return {
                ...leg,
                quantity: Math.max(0, (opening?.filledQuantity || 0) - closedQuantity),
                entryPrice: opening?.averagePrice || leg.entryPrice
            };
        });
    }

    private startMonitoring(): void {
        if (this.monitorTimer) return;
        this.monitorTimer = setInterval(() => {
            const run = this.state.activeRun;
            if (!run || !['ACTIVE', 'EXIT_EVALUATION', 'EXITING', 'RECONCILIATION_REQUIRED'].includes(run.status) || this.busy) return;
            void this.refreshPosition().catch(error => {
                console.error('[NIFTY Iron Condor] Position monitor failed:', error instanceof Error ? error.message : String(error));
            });
        }, 15_000);
    }

    private stopMonitoring(): void {
        if (this.monitorTimer) clearInterval(this.monitorTimer);
        this.monitorTimer = null;
    }

    private touch(): void {
        this.state.updatedAt = new Date().toISOString();
        this.emitState();
    }

    private emitState(): void {
        socketService.emit('nifty_iron_condor_state', this.getState());
    }
}

export const niftyIronCondorEngine = new IronCondorEngine();
