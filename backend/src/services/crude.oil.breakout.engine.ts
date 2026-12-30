import { randomUUID } from 'node:crypto';
import { socketService } from './socket.service';
import { shoonya } from './shoonya.service';
import { db } from './supabase.service';
import { getCrudeMarginValues } from './crude.oil.breakout.margin';
import { summarizeTradeBookFills, type TradeBookFill } from './tradebook.reconcile';
import {
    calculateCrudeLevels,
    calculateCrudePnl,
    calculateCrudeAtr,
    calculateCrudeTrailingLevels,
    calculateEstimatedRisk,
    extendCrudeTargetAfterAtrStop,
    CRUDE_ATR_TARGET_EXTENSION_POINTS,
    CRUDE_BREAKOUT_BUFFER,
    CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME,
    calculateReferenceCandle,
    calculateReferencePreview,
    getCrudeBreakoutConfirmation,
    getCompletedCrudeFiveMinuteCandles,
    canInitiateCrudeTrade,
    classifyCrudeEntryFill,
    getBreakoutDirection,
    getCrudeBreakoutTriggerPrice,
    getContractExpiry,
    getIstDateKey,
    getIstMinutes,
    isSquareOffTime,
    isCrudeBreakoutEntryWindowOpen,
    offsetCrudeLimitPrice,
    roundCrudePriceToTick,
    selectCrudeContract,
    type BreakoutDirection,
    type CrudeCandle,
    type CrudeContract,
    type CrudeInstrument
} from './crude.oil.breakout.strategy';

type ExecutionMode = 'VIRTUAL' | 'LIVE';
type DayStatus = 'WAITING_FOR_REFERENCE' | 'READY' | 'ENTERING' | 'ACTIVE' | 'EXITING'
    | 'COMPLETE' | 'NO_TRADE' | 'REJECTED' | 'FAILED';

interface SessionOverride {
    isTradingDay: boolean;
    openTime: string;
    closeTime: string;
    squareOffTime?: string;
}

export interface CrudeBreakoutConfig {
    MODE: ExecutionMode;
    INSTRUMENT: CrudeInstrument;
    LOTS: number;
    ENTRY_START_TIME: string;
    REFERENCE_START_TIME: string;
    REFERENCE_END_TIME: string;
    TARGET_MULTIPLIER: number;
    MAX_TRADES_PER_DAY: number;
    SESSION_OPEN_TIME: string;
    SESSION_CLOSE_TIME: string;
    SQUARE_OFF_TIME: string;
    SESSION_OVERRIDES: Record<string, SessionOverride>;
    PAPER_AUTO_ARM_INITIALIZED: boolean;
}

interface CrudeOrder {
    tag: string;
    role?: 'ENTRY' | 'STOP_LOSS' | 'TARGET' | 'SQUARE_OFF';
    orderId?: string;
    status: 'INTENT' | 'UNKNOWN' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED' | 'COMPLETE';
    quantity: number;
    filledQuantity: number;
    averagePrice: number;
    price?: number;
    triggerPrice?: number;
    priceType?: 'LMT' | 'SL-LMT';
    cancelRequested?: boolean;
    cancelRequestedAt?: number;
    triggered?: boolean;
    lastModifyAt?: number;
}

interface CrudeLevelSnapshot {
    at: string;
    reason: string;
    stopLoss: number;
    target: number;
}

interface CrudeTradeRecord {
    tradeId: string;
    direction: BreakoutDirection;
    status: DayStatus;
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
    status: DayStatus;
    tradeInitiated: boolean;
    buyTradeInitiated: boolean;
    sellTradeInitiated: boolean;
    currentTradeId: string | null;
    entryClaimToken: string | null;
    trades: CrudeTradeRecord[];
    mode: ExecutionMode;
    instrument: CrudeInstrument;
    contract: {
        token: string;
        symbol: string;
        expiry: string;
        lotSize: number;
    } | null;
    reference: { high: number; low: number; range: number } | null;
    referencePreview: { high: number; low: number; range: number; updatedAt: string } | null;
    pendingBreakout: { direction: BreakoutDirection; candleStartTime: number; triggerPrice: number } | null;
    confirmationCandle: {
        time: number;
        direction: BreakoutDirection;
        high: number;
        low: number;
        close: number;
        confirmed: boolean;
    } | null;
    direction: BreakoutDirection | null;
    breakoutStatus: string;
    triggerPrice: number;
    estimatedRisk: number;
    requiredMargin: number;
    availableMargin: number;
    marginError: string | null;
    requestedQuantity: number;
    openedQuantity: number;
    exitedQuantity: number;
    openQuantity: number;
    entryPrice: number;
    stopLoss: number;
    target: number;
    initialStopLoss: number;
    initialTarget: number;
    entryTime: string;
    trailingActive: boolean;
    trailingActivatedAt: number;
    trailingHigh: number;
    trailingLow: number;
    lastTrailingCandleEpoch: number;
    protectiveOrdersNeedUpdate: boolean;
    levelHistory: CrudeLevelSnapshot[];
    currentPrice: number;
    lastPriceAt: string;
    priceSource: 'WEBSOCKET' | 'REST' | null;
    entryOrder: CrudeOrder | null;
    exitOrders: CrudeOrder[];
    liveOrderIds: string[];
    bracketOrderIds?: string[];
    exitRequested: boolean;
    exitOrderId: string | null;
    exitPrice: number;
    exitReason: string;
    realizedPnl: number;
    unrealizedPnl: number;
    createdAt: string;
    completedAt: string | null;
    error: string | null;
}

interface CrudeEngineState {
    enabled: boolean;
    status: string;
    config: CrudeBreakoutConfig;
    tradeDate: string;
    day: CrudeDay | null;
    lastError: string | null;
    updatedAt: string;
}

const DEFAULT_CONFIG: CrudeBreakoutConfig = {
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
    SESSION_OVERRIDES: {},
    PAPER_AUTO_ARM_INITIALIZED: true
};

const ENGINE_INTERVAL_MS = 5000;
const MAX_ENTRY_PRICE_AGE_MS = 30_000;
const BROKER_SYNC_INTERVAL_MS = 10_000;
const CONTRACT_RETRY_INTERVAL_MS = 30_000;
const REFERENCE_PREVIEW_INTERVAL_MS = 30_000;
const REFERENCE_RETRY_INTERVAL_MS = 30_000;
const CRUDE_TRAILING_REFRESH_INTERVAL_MS = 30_000;
const CRUDE_TRAILING_BREAKEVEN_OFFSET = 2;
const CRUDE_TRAILING_ATR_PERIOD = 14;
const CRUDE_TRAILING_ATR_MULTIPLIER = 2;
const CRUDE_ENTRY_PRICE_OFFSET = 1;
const CRUDE_STOP_LIMIT_OFFSET = 1;

function isPositiveNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function timeToMinutes(value: string): number {
    const [hour, minute] = value.split(':').map(Number);
    return hour * 60 + minute;
}

function timeToEpochSeconds(dateKey: string, time: string): string {
    const [year, month, day] = dateKey.split('-').map(Number);
    const [hour, minute] = time.split(':').map(Number);
    return String(Math.floor(Date.UTC(year, month - 1, day, hour - 5, minute - 30) / 1000));
}

function isTradingWeekday(date: Date): boolean {
    const weekday = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short'
    }).format(date);
    return !['Sat', 'Sun'].includes(weekday);
}

function getSignedPositionQuantity(row: any): number {
    const value = Number(row?.netqty ?? row?.net_qty ?? row?.netQuantity);
    return Number.isFinite(value) ? value : 0;
}

function isRejectedOrderStatus(value: unknown): boolean {
    return ['REJECTED', 'CANCELLED', 'CANCELED'].includes(String(value || '').toUpperCase());
}

function getCrudeBrokerOrderStatus(value: unknown): CrudeOrder['status'] | null {
    const status = String(value || '').toUpperCase();
    if (['COMPLETE', 'COMPLETED'].includes(status)) return 'COMPLETE';
    if (status.startsWith('REJ')) return 'REJECTED';
    if (status.startsWith('CANCEL')) return 'CANCELLED';
    if (['OPEN', 'PENDING', 'TRIGGER_PENDING', 'PARTIAL', 'PARTIALLY_FILLED', 'NEW', 'REPLACED'].includes(status)) {
        return 'ACCEPTED';
    }
    return null;
}

function isCrudeOrderWorking(order: CrudeOrder): boolean {
    return order.status === 'INTENT' || order.status === 'UNKNOWN' || order.status === 'ACCEPTED';
}

function createEmptyDay(date: string, config: CrudeBreakoutConfig): CrudeDay {
    return {
        tradeDate: date,
        status: 'WAITING_FOR_REFERENCE',
        tradeInitiated: false,
        buyTradeInitiated: false,
        sellTradeInitiated: false,
        currentTradeId: null,
        entryClaimToken: null,
        trades: [],
        mode: config.MODE,
        instrument: config.INSTRUMENT,
        contract: null,
        reference: null,
        referencePreview: null,
        pendingBreakout: null,
        confirmationCandle: null,
        direction: null,
        breakoutStatus: 'Waiting for 17:00–18:00 IST reference candle',
        triggerPrice: 0,
        estimatedRisk: 0,
        requiredMargin: 0,
        availableMargin: 0,
        marginError: null,
        requestedQuantity: 0,
        openedQuantity: 0,
        exitedQuantity: 0,
        openQuantity: 0,
        entryPrice: 0,
        stopLoss: 0,
        target: 0,
        initialStopLoss: 0,
        initialTarget: 0,
        entryTime: '',
        trailingActive: false,
        trailingActivatedAt: 0,
        trailingHigh: 0,
        trailingLow: 0,
        lastTrailingCandleEpoch: 0,
        protectiveOrdersNeedUpdate: false,
        levelHistory: [],
        currentPrice: 0,
        lastPriceAt: '',
        priceSource: null,
        entryOrder: null,
        exitOrders: [],
        liveOrderIds: [],
        exitRequested: false,
        exitOrderId: null,
        exitPrice: 0,
        exitReason: '',
        realizedPnl: 0,
        unrealizedPnl: 0,
        createdAt: new Date().toISOString(),
        completedAt: null,
        error: null
    };
}

function restoreCrudeDay(
    data: CrudeDay,
    tradeDate: string,
    status: DayStatus,
    tradeInitiated: boolean,
    buyTradeInitiated: boolean,
    sellTradeInitiated: boolean
): CrudeDay {
    const initialStopLoss = isPositiveNumber(data.initialStopLoss) ? data.initialStopLoss : data.stopLoss || 0;
    const initialTarget = isPositiveNumber(data.initialTarget) ? data.initialTarget : data.target || 0;
    const entryTime = data.entryTime || (data.entryPrice > 0 ? new Date().toISOString() : '');
    const levelHistory = Array.isArray(data.levelHistory) ? data.levelHistory : [];
    if (levelHistory.length === 0 && initialStopLoss > 0 && initialTarget > 0) {
        levelHistory.push({
            at: entryTime || data.createdAt || new Date().toISOString(),
            reason: 'Initial levels (restored)',
            stopLoss: initialStopLoss,
            target: initialTarget
        });
    }

    const trades = Array.isArray(data.trades) ? data.trades : [];
    const legacyDirection = data.direction;
    const legacyTradeDirectionUnknown = tradeInitiated && !legacyDirection && trades.length === 0;
    const restoredBuyInitiated = buyTradeInitiated
        || data.buyTradeInitiated === true
        || legacyDirection === 'BUY'
        || trades.some(trade => trade.direction === 'BUY')
        || legacyTradeDirectionUnknown;
    const restoredSellInitiated = sellTradeInitiated
        || data.sellTradeInitiated === true
        || legacyDirection === 'SELL'
        || trades.some(trade => trade.direction === 'SELL')
        || legacyTradeDirectionUnknown;

    return {
        ...data,
        tradeDate,
        status,
        tradeInitiated,
        buyTradeInitiated: restoredBuyInitiated,
        sellTradeInitiated: restoredSellInitiated,
        pendingBreakout: data.pendingBreakout
            && (data.pendingBreakout.direction === 'BUY' || data.pendingBreakout.direction === 'SELL')
            && Number.isFinite(data.pendingBreakout.candleStartTime)
            && Number.isFinite(data.pendingBreakout.triggerPrice)
            ? data.pendingBreakout
            : null,
        confirmationCandle: data.confirmationCandle || null,
        currentTradeId: data.currentTradeId || (
            tradeInitiated && ['ENTERING', 'ACTIVE', 'EXITING'].includes(status) && legacyDirection
                ? `${tradeDate}-${legacyDirection}`
                : null
        ),
        entryClaimToken: data.entryClaimToken || null,
        trades,
        marginError: data.marginError || null,
        initialStopLoss,
        initialTarget,
        entryTime,
        trailingActive: data.trailingActive === true,
        trailingActivatedAt: Number.isFinite(data.trailingActivatedAt) ? data.trailingActivatedAt : 0,
        trailingHigh: isPositiveNumber(data.trailingHigh) ? data.trailingHigh : data.entryPrice || 0,
        trailingLow: isPositiveNumber(data.trailingLow) ? data.trailingLow : data.entryPrice || 0,
        lastTrailingCandleEpoch: Number.isFinite(data.lastTrailingCandleEpoch) ? data.lastTrailingCandleEpoch : 0,
        protectiveOrdersNeedUpdate: data.protectiveOrdersNeedUpdate === true,
        levelHistory,
        exitOrders: Array.isArray(data.exitOrders) ? data.exitOrders : [],
        liveOrderIds: Array.isArray(data.liveOrderIds)
            ? data.liveOrderIds
            : Array.isArray(data.bracketOrderIds) ? data.bracketOrderIds : []
    };
}

class CrudeOilBreakoutEngine {
    private state: CrudeEngineState = {
        enabled: true,
        status: 'ARMED',
        config: { ...DEFAULT_CONFIG },
        tradeDate: getIstDateKey(new Date()),
        day: null,
        lastError: null,
        updatedAt: new Date().toISOString()
    };
    private timer: NodeJS.Timeout | null = null;
    private isTicking = false;
    private isEntering = false;
    private isProcessingExit = false;
    private marketDataListenerRegistered = false;
    private subscribedTokens = new Set<string>();
    private lastBreakoutPrice: number | null = null;
    private lastBreakoutConfirmationAttemptAt = 0;
    private isConfirmingBreakout = false;
    private lastBrokerSyncAt = 0;
    private lastContractAttemptAt = 0;
    private lastReferencePreviewAt = 0;
    private lastReferenceAttemptAt = 0;
    private lastTrailingRefreshAt = 0;
    private lastBreakevenAttemptAt = 0;
    private lastPersistAt = 0;
    private lastLoggedError = '';
    private loggedEvents = new Set<string>();

    constructor() {
        shoonya.setExtendedMarketSessionProvider(() => this.shouldKeepExtendedMarketSession());
    }

    async resume(): Promise<void> {
        try {
            const saved = await db.getCrudeBreakoutConfig();
            if (saved) {
                const savedConfig = (saved.config || {}) as Partial<CrudeBreakoutConfig>;
                this.state.config = this.validateConfig({
                    ...DEFAULT_CONFIG,
                    ...savedConfig
                });
                this.state.enabled = saved.enabled;
                if (!savedConfig.PAPER_AUTO_ARM_INITIALIZED) {
                    if (!saved.enabled && this.state.config.MODE === 'VIRTUAL') {
                        this.state.enabled = true;
                    }
                    this.state.config.PAPER_AUTO_ARM_INITIALIZED = true;
                    await db.saveCrudeBreakoutConfig(this.state.enabled, this.state.config);
                }
            }

            const active = await db.getActiveCrudeBreakoutDay();
            if (active) {
                const activeData = active.data as CrudeDay;
                this.state.day = restoreCrudeDay(
                    activeData,
                    active.trade_date,
                    active.status as DayStatus,
                    active.trade_initiated,
                    active.buy_trade_initiated,
                    active.sell_trade_initiated
                );
                this.state.status = active.status;
                this.lastBreakoutPrice = null;
                if (this.state.day.contract) this.subscribeContract(this.state.day.contract.token);
            } else {
                this.state.status = this.state.enabled ? 'ARMED' : 'DISABLED';
            }

            this.startMarketDataListener();
            this.timer = setInterval(() => {
                void this.tick().catch(error => this.handleBackgroundError('Engine cycle failed', error));
            }, ENGINE_INTERVAL_MS);
            this.timer.unref();
            await this.tick();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.state.enabled = false;
            this.state.status = 'SETUP_REQUIRED';
            this.state.lastError = message;
            this.emitState();
            console.error('[Crude Breakout] Startup failed; apply the strategy database migration before enabling it:', error);
        }
    }

    getState(): CrudeEngineState {
        return JSON.parse(JSON.stringify(this.state)) as CrudeEngineState;
    }

    async refreshMargin(): Promise<CrudeEngineState> {
        if (this.state.day?.contract) {
            await this.refreshCrudeMargin(this.state.day);
            this.emitState();
        }
        return this.getState();
    }

    async getLogs() {
        return db.getCrudeBreakoutLogs();
    }

    async getHistory() {
        const rows = await db.getCrudeBreakoutDays(100);
        return rows
            .filter((row: any) => row.trade_initiated || row.data?.reference)
            .flatMap((row: any) => {
                const trades = Array.isArray(row.data?.trades) ? row.data.trades : [];
                if (trades.length === 0) return [row];
                return trades.map((trade: CrudeTradeRecord) => ({
                    ...row,
                    status: trade.status,
                    trade_initiated: true,
                    data: { ...row.data, ...trade, tradeInitiated: true }
                }));
            });
    }

    async updateConfig(input: Partial<CrudeBreakoutConfig>): Promise<CrudeEngineState> {
        if (this.state.day && (
            ['ENTERING', 'ACTIVE', 'EXITING'].includes(this.state.day.status)
            || Boolean(this.state.day.reference)
        )) {
            throw new Error('Configuration cannot be changed after today’s reference candle is locked or a Crude trade is being managed');
        }
        if (input.MODE === 'LIVE' && !shoonya.isLoggedIn()) {
            throw new Error('Shoonya is not connected. Log in before switching to LIVE trading.');
        }

        const config = this.validateConfig({ ...this.state.config, ...input });
        await db.saveCrudeBreakoutConfig(this.state.enabled, config);
        if (config.INSTRUMENT !== this.state.config.INSTRUMENT) this.lastContractAttemptAt = 0;
        this.state.config = config;
        this.state.lastError = null;
        await this.log(null, 'info', `Configuration saved: ${JSON.stringify(config)}`);
        this.emitState();
        return this.getState();
    }

    async enable(): Promise<CrudeEngineState> {
        if (!shoonya.isLoggedIn()) {
            throw new Error('Shoonya is not connected. Log in to retrieve MCX market data before starting this strategy.');
        }
        await db.saveCrudeBreakoutConfig(true, this.state.config);
        this.state.enabled = true;
        this.state.lastError = null;
        this.lastBreakoutPrice = null;
        if (!this.state.day || !['ENTERING', 'ACTIVE', 'EXITING'].includes(this.state.day.status)) {
            this.state.status = 'ARMED';
        }
        this.startMarketDataListener();
        await shoonya.ensureMarketWebSocket();
        await this.log(null, 'info', this.state.config.MODE === 'VIRTUAL'
            ? 'CRUDE_OIL_5PM_BREAKOUT enabled in paper mode; no broker orders will be submitted'
            : 'CRUDE_OIL_5PM_BREAKOUT enabled in LIVE mode; Shoonya LMT orders may be submitted after all checks pass');
        this.emitState();
        void this.tick();
        return this.getState();
    }

    async disable(): Promise<CrudeEngineState> {
        await db.saveCrudeBreakoutConfig(false, this.state.config);
        this.state.enabled = false;
        this.lastBreakoutPrice = null;
        await shoonya.ensureMarketWebSocket();
        if (!this.state.day || !['ENTERING', 'ACTIVE', 'EXITING'].includes(this.state.day.status)) {
            this.state.status = 'DISABLED';
        }
        await this.log(this.state.day?.tradeDate || null, 'warning', 'New entries disabled; open positions remain under stop/target and square-off management');
        this.emitState();
        return this.getState();
    }

    async manualExit(): Promise<CrudeEngineState> {
        const day = this.state.day;
        if (!day || !day.tradeInitiated || day.openQuantity <= 0) {
            throw new Error('There is no open Crude position to exit');
        }
        if (this.isTicking || this.isEntering) {
            throw new Error('The Crude engine is processing an order; retry the exit shortly');
        }
        await this.requestExit(day, 'MANUAL_EXIT');
        return this.getState();
    }

    private validateConfig(config: CrudeBreakoutConfig): CrudeBreakoutConfig {
        if (config.MODE !== 'VIRTUAL' && config.MODE !== 'LIVE') throw new Error('MODE must be VIRTUAL or LIVE');
        if (!['CRUDEOIL', 'CRUDEOILM'].includes(config.INSTRUMENT)) {
            throw new Error('INSTRUMENT must be CRUDEOIL or CRUDEOILM');
        }
        if (!Number.isInteger(config.LOTS) || config.LOTS < 1) throw new Error('LOTS must be a positive whole number');
        if (![1, 2].includes(config.MAX_TRADES_PER_DAY)) {
            throw new Error('MAX_TRADES_PER_DAY must be 2 for one BUY and one SELL trade');
        }
        if (!Number.isFinite(config.TARGET_MULTIPLIER) || config.TARGET_MULTIPLIER <= 0) {
            throw new Error('Target multiplier must be a positive finite number');
        }
        for (const [name, time] of Object.entries({
            ENTRY_START_TIME: config.ENTRY_START_TIME,
            REFERENCE_START_TIME: config.REFERENCE_START_TIME,
            REFERENCE_END_TIME: config.REFERENCE_END_TIME,
            SESSION_OPEN_TIME: config.SESSION_OPEN_TIME,
            SESSION_CLOSE_TIME: config.SESSION_CLOSE_TIME,
            SQUARE_OFF_TIME: config.SQUARE_OFF_TIME
        })) {
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error(`${name} must use 24-hour HH:MM format`);
        }
        if (config.REFERENCE_START_TIME !== '17:00' || config.REFERENCE_END_TIME !== '18:00') {
            throw new Error('The reference candle must remain fixed at 17:00–18:00 IST');
        }
        if (config.ENTRY_START_TIME < config.REFERENCE_END_TIME) {
            throw new Error('ENTRY_START_TIME cannot precede the confirmed reference candle close');
        }
        if (config.ENTRY_START_TIME >= CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME) {
            throw new Error(`ENTRY_START_TIME must be before ${CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME} IST`);
        }
        if (timeToMinutes(config.SESSION_OPEN_TIME) >= timeToMinutes(config.REFERENCE_START_TIME)
            || timeToMinutes(config.SESSION_CLOSE_TIME) < timeToMinutes(config.SQUARE_OFF_TIME)
            || timeToMinutes(config.SQUARE_OFF_TIME) < timeToMinutes(config.ENTRY_START_TIME)) {
            throw new Error('Session open, square-off, and session close times are inconsistent');
        }
        if (!config.SESSION_OVERRIDES || typeof config.SESSION_OVERRIDES !== 'object'
            || Array.isArray(config.SESSION_OVERRIDES)) {
            throw new Error('SESSION_OVERRIDES must be an object keyed by YYYY-MM-DD');
        }
        for (const [date, session] of Object.entries(config.SESSION_OVERRIDES)) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof session.isTradingDay !== 'boolean') {
                throw new Error(`Invalid MCX session override for ${date}`);
            }
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(session.openTime)
                || !/^([01]\d|2[0-3]):[0-5]\d$/.test(session.closeTime)) {
                throw new Error(`MCX session override ${date} requires valid openTime and closeTime values`);
            }
            if (session.squareOffTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(session.squareOffTime)) {
                throw new Error(`MCX session override ${date} has an invalid squareOffTime`);
            }
            const squareOff = session.squareOffTime || config.SQUARE_OFF_TIME;
            if (session.isTradingDay
                && (timeToMinutes(session.openTime) >= timeToMinutes(config.REFERENCE_START_TIME)
                    || timeToMinutes(squareOff) < timeToMinutes(config.ENTRY_START_TIME)
                    || timeToMinutes(squareOff) > timeToMinutes(session.closeTime))) {
                throw new Error(`MCX session override ${date} does not leave a valid 17:00 candle and square-off window`);
            }
        }
        const normalizedConfig = { ...config } as CrudeBreakoutConfig & {
            MAX_RISK_INR?: number;
            STOP_LOSS_MULTIPLIER?: number;
        };
        delete normalizedConfig.MAX_RISK_INR;
        delete normalizedConfig.STOP_LOSS_MULTIPLIER;
        normalizedConfig.MAX_TRADES_PER_DAY = 2;
        return normalizedConfig;
    }

    private getSession(date: string): SessionOverride & { isTradingDay: boolean } {
        const override = this.state.config.SESSION_OVERRIDES[date];
        if (override) return override;
        return {
            isTradingDay: isTradingWeekday(new Date(`${date}T12:00:00+05:30`)),
            openTime: this.state.config.SESSION_OPEN_TIME,
            closeTime: this.state.config.SESSION_CLOSE_TIME,
            squareOffTime: this.state.config.SQUARE_OFF_TIME
        };
    }

    private shouldKeepExtendedMarketSession(): boolean {
        const now = new Date();
        const date = getIstDateKey(now);
        const session = this.getSession(date);
        const minutes = getIstMinutes(now);
        return session.isTradingDay
            && minutes >= timeToMinutes(session.openTime)
            && minutes < timeToMinutes(session.closeTime);
    }

    private startMarketDataListener(): void {
        if (this.marketDataListenerRegistered) return;
        this.marketDataListenerRegistered = true;
        void shoonya.startWebSocket(tick => {
            void this.handleMarketTick(tick).catch(error => {
                const message = error instanceof Error ? error.message : String(error);
                this.state.lastError = message;
                console.error('[Crude Breakout] Tick processing failed:', error);
                void this.log(this.state.day?.tradeDate || null, 'error', `Tick processing failed: ${message}`);
                this.emitState();
            });
        }, order => this.handleBrokerOrderUpdate(order)).catch(error => {
            const message = error instanceof Error ? error.message : String(error);
            this.state.lastError = `Shoonya WebSocket failed: ${message}`;
            console.error('[Crude Breakout] WebSocket startup failed:', error);
            void this.log(this.state.day?.tradeDate || null, 'error', this.state.lastError);
            this.emitState();
        });
    }

    private handleBrokerOrderUpdate(order: any): void {
        const day = this.state.day;
        if (!day?.entryOrder) return;
        const orderId = String(order?.norenordno || '');
        const remarks = String(order?.remarks || '');
        const tracked = [day.entryOrder, ...(day.exitOrders || [])]
            .some(item => (orderId && item.orderId === orderId) || (remarks && item.tag === remarks));
        if (!tracked) return;
        this.lastBrokerSyncAt = 0;
        void this.tick();
    }

    private subscribeContract(token: string): void {
        const formatted = `MCX|${token}`;
        if (this.subscribedTokens.has(formatted)) return;
        this.startMarketDataListener();
        this.subscribedTokens.add(formatted);
        shoonya.subscribe([formatted]);
        void this.log(this.state.day?.tradeDate || null, 'info', `Subscribed to Shoonya MCX price feed for token ${token}`);
    }

    private async handleMarketTick(tick: any): Promise<void> {
        const exchange = String(tick?.e || tick?.exch || '').toUpperCase();
        const token = String(tick?.tk || '');
        const ltp = Number(tick?.lp);
        const day = this.state.day;
        if (!day?.contract || token !== day.contract.token || (exchange && exchange !== 'MCX') || !isPositiveNumber(ltp)) {
            return;
        }

        day.currentPrice = ltp;
        day.lastPriceAt = new Date().toISOString();
        day.priceSource = 'WEBSOCKET';
        const now = new Date();
        const nowMinutes = getIstMinutes(now);
        if (day.tradeDate === getIstDateKey(now)
            && nowMinutes >= 17 * 60 && nowMinutes < 18 * 60) {
            const preview = day.referencePreview;
            const high = Math.max(preview?.high || 0, ltp);
            const low = preview ? Math.min(preview.low, ltp) : ltp;
            day.referencePreview = {
                high,
                low,
                range: high - low,
                updatedAt: day.lastPriceAt
            };
        }
        this.state.updatedAt = day.lastPriceAt;

        if (day.status === 'ACTIVE' && day.openQuantity > 0) {
            const exitReason = this.getExitLevelReason(day, ltp);
            if (day.mode === 'VIRTUAL' && exitReason) {
                void this.requestExit(day, exitReason)
                    .catch(error => this.handleBackgroundError('Virtual exit failed', error));
            } else if (!exitReason) {
                const activated = await this.activateCrudeBreakeven(day, ltp);
                if (day.mode === 'LIVE' && (activated || day.protectiveOrdersNeedUpdate)) {
                    void this.tick();
                }
                if (day.mode === 'VIRTUAL') this.updatePnl(day);
            }
        } else if (this.state.enabled && day.reference
            && day.status === 'READY'
            && isCrudeBreakoutEntryWindowOpen(
                nowMinutes,
                timeToMinutes(this.state.config.ENTRY_START_TIME)
            )
            && !isSquareOffTime(
                nowMinutes,
                this.getSession(day.tradeDate).squareOffTime || this.state.config.SQUARE_OFF_TIME
            )) {
            const previous = this.lastBreakoutPrice;
            this.lastBreakoutPrice = ltp;
            const direction = getBreakoutDirection(
                previous,
                ltp,
                day.reference.high,
                day.reference.low,
                CRUDE_BREAKOUT_BUFFER
            );
            if (direction && canInitiateCrudeTrade(
                direction,
                day.buyTradeInitiated,
                day.sellTradeInitiated,
                day.status
            ) && !day.pendingBreakout && !this.isConfirmingBreakout) {
                const triggerPrice = getCrudeBreakoutTriggerPrice(
                    direction,
                    day.reference.high,
                    day.reference.low,
                    CRUDE_BREAKOUT_BUFFER
                );
                day.pendingBreakout = {
                    direction,
                    candleStartTime: Math.floor(now.getTime() / 300_000) * 300_000,
                    triggerPrice
                };
                day.breakoutStatus = `${direction} breakout crossed; waiting for the 5-minute candle to close`;
                await this.persistDay('READY');
                this.emitState();
            } else if (direction) {
                if (!day.pendingBreakout) {
                    day.breakoutStatus = `${direction} trade already used today; waiting for the opposite breakout`;
                }
            } else if (!day.pendingBreakout && ltp <= day.reference.high && ltp >= day.reference.low) {
                day.breakoutStatus = 'Price is inside the reference range';
            }
        }

        if (Date.now() - this.lastPersistAt >= 15_000 && day.tradeInitiated) {
            this.lastPersistAt = Date.now();
            await this.persistDay(day.status);
        }
        socketService.emit('crude_breakout_price', {
            tradeDate: day.tradeDate,
            token,
            symbol: day.contract.symbol,
            ltp,
            updatedAt: day.lastPriceAt
        });
        this.emitState();
    }

    private async tick(): Promise<void> {
        if (this.isTicking) return;
        this.isTicking = true;
        try {
            if (shoonya.isLoggedIn()) await shoonya.ensureMarketWebSocket();
            const now = new Date();
            const tradeDate = getIstDateKey(now);
            const nowMinutes = getIstMinutes(now);
            this.state.tradeDate = tradeDate;

            if (!shoonya.isLoggedIn()) {
                this.state.status = this.state.enabled ? 'WAITING_FOR_SESSION' : 'DISABLED';
                this.state.lastError = this.state.enabled
                    ? 'Shoonya session is unavailable; log in to resume Crude strategy market data'
                    : null;
                return;
            }
            if (this.state.lastError === 'Shoonya session is unavailable; log in to resume Crude strategy market data') {
                this.state.lastError = null;
            }

            if (this.state.day && this.state.day.openQuantity > 0
                && this.state.day.tradeDate !== tradeDate
                && this.state.day.status !== 'EXITING') {
                await this.requestExit(this.state.day, 'OVERNIGHT_RECOVERY');
            }

            if (this.state.day && ['ENTERING', 'ACTIVE', 'EXITING'].includes(this.state.day.status)) {
                if (this.state.day.status === 'ENTERING'
                    && this.state.day.mode === 'VIRTUAL'
                    && !this.isEntering) {
                    await this.completeVirtualEntry(this.state.day);
                    return;
                }
                if (this.state.day.mode === 'LIVE') await this.reconcileLiveDay(this.state.day);
                if (this.state.day.status === 'ACTIVE') {
                    await this.refreshActivePrice(this.state.day);
                    if (this.state.day.status === 'ACTIVE') {
                        const exitReason = this.getExitLevelReason(this.state.day, this.state.day.currentPrice);
                        if (!exitReason) {
                            const activated = await this.activateCrudeBreakeven(
                                this.state.day,
                                this.state.day.currentPrice
                            );
                            if (this.state.day.mode === 'LIVE'
                                && (activated || this.state.day.protectiveOrdersNeedUpdate)) {
                                await this.ensureProtectiveOrders(this.state.day);
                            }
                        }
                    }
                    if (this.state.day.mode === 'VIRTUAL') {
                        await this.updateCrudeTrailing(this.state.day);
                        const exitReason = this.getExitLevelReason(this.state.day, this.state.day.currentPrice);
                        if (exitReason) await this.requestExit(this.state.day, exitReason);
                    }
                    await this.maybeSquareOff(this.state.day, nowMinutes);
                } else if (this.state.day.status === 'EXITING') {
                    await this.processExit(this.state.day);
                }
                return;
            }

            const session = this.getSession(tradeDate);
            if (!session.isTradingDay) {
                this.state.status = this.state.enabled ? 'NO_TRADE' : 'DISABLED';
                return;
            }
            await this.ensureDay(tradeDate);
            const day = this.state.day!;
            if (day.status === 'COMPLETE' && day.currentTradeId) {
                await this.finalizeCompletedTrade(day);
                return;
            }
            if (day.status === 'REJECTED' && day.currentTradeId) {
                await this.finishRejectedTrade(day);
                return;
            }
            await this.rearmOppositeTradeIfEligible(day, now, nowMinutes);
            if (!await this.ensureMarketContract(day)) return;
            if (nowMinutes >= 17 * 60 && nowMinutes < 18 * 60) {
                day.breakoutStatus = 'Building 17:00–18:00 IST reference; MCX price feed is active';
                await this.refreshReferencePreview(day);
            } else if (nowMinutes >= 18 * 60 && nowMinutes < 18 * 60 + 1 && !day.reference) {
                day.breakoutStatus = 'Confirming the completed 17:00–18:00 IST candle';
            }
            if (!this.state.enabled) {
                if (!day.reference && nowMinutes >= timeToMinutes(this.state.config.REFERENCE_END_TIME) + 1) {
                    await this.prepareReference(day);
                }
                this.state.status = 'DISABLED';
                return;
            }
            if (['NO_TRADE', 'REJECTED', 'FAILED', 'COMPLETE'].includes(day.status)) {
                this.state.status = day.status;
                return;
            }
            const squareOffTime = session.squareOffTime || this.state.config.SQUARE_OFF_TIME;
            if (isSquareOffTime(nowMinutes, squareOffTime)) {
                day.pendingBreakout = null;
                day.status = day.tradeInitiated ? 'COMPLETE' : 'NO_TRADE';
                day.breakoutStatus = day.tradeInitiated
                    ? 'Square-off reached; no further directional entry is available'
                    : 'No valid breakout before square-off';
                await this.persistDay(day.status);
                this.state.status = day.status;
                return;
            }
            if (nowMinutes >= timeToMinutes(CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME)) {
                day.pendingBreakout = null;
                day.status = day.tradeInitiated ? 'COMPLETE' : 'NO_TRADE';
                day.breakoutStatus = day.tradeInitiated
                    ? 'Entry cutoff 21:00 IST; open positions remain managed until square-off'
                    : 'No confirmed breakout before the 21:00 IST entry cutoff';
                await this.persistDay(day.status);
                this.state.status = day.status;
                return;
            }

            if (nowMinutes < timeToMinutes(this.state.config.REFERENCE_END_TIME) + 1) {
                this.state.status = 'WAITING_FOR_REFERENCE';
                return;
            }
            if (!day.reference) await this.prepareReference(day);
            if (!day.reference || day.status !== 'READY') return;
            if (!day.contract) return;
            await this.confirmPendingBreakout(day);
            if (day.status !== 'READY' || this.lastBreakoutPrice !== null) return;

            const quote: any = await shoonya.getQuotes('MCX', day.contract.token);
            const price = Number(quote?.lp);
            if (quote?.stat !== 'Ok' || !isPositiveNumber(price)) {
                throw new Error(`Fresh Shoonya quote unavailable for ${day.contract.symbol}`);
            }
            day.currentPrice = price;
            day.lastPriceAt = new Date().toISOString();
            day.priceSource = 'REST';
            this.lastBreakoutPrice = price;
            day.breakoutStatus = price > day.reference.high + CRUDE_BREAKOUT_BUFFER
                ? 'Above BUY trigger; entry eligible on live tick'
                : price < day.reference.low - CRUDE_BREAKOUT_BUFFER
                    ? 'Below SELL trigger; entry eligible on live tick'
                    : 'Monitoring for breakout';
            await this.persistDay('READY');
            this.state.status = 'WAITING_FOR_BREAKOUT';
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.state.lastError = message;
            if (message !== this.lastLoggedError) {
                this.lastLoggedError = message;
                await this.log(this.state.day?.tradeDate || null, 'error', message);
            }
            console.error('[Crude Breakout] Engine cycle failed:', error);
        } finally {
            this.state.updatedAt = new Date().toISOString();
            this.emitState();
            this.isTicking = false;
        }
    }

    private async confirmPendingBreakout(day: CrudeDay): Promise<void> {
        const pending = day.pendingBreakout;
        const now = Date.now();
        if (!pending || !day.contract || !day.reference || day.status !== 'READY'
            || now < pending.candleStartTime + 300_000
            || getIstMinutes(new Date(now)) >= timeToMinutes(CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME)
            || this.isConfirmingBreakout
            || now - this.lastBreakoutConfirmationAttemptAt < ENGINE_INTERVAL_MS) {
            return;
        }

        this.isConfirmingBreakout = true;
        this.lastBreakoutConfirmationAttemptAt = now;
        try {
            const candles = await shoonya.getTimePriceSeries(
                'MCX',
                day.contract.token,
                String(Math.floor(pending.candleStartTime / 1000)),
                String(Math.floor(now / 1000)),
                '5'
            ) as CrudeCandle[];
            const confirmation = getCrudeBreakoutConfirmation(
                candles,
                day.tradeDate,
                now,
                pending.candleStartTime,
                pending.direction,
                day.reference.high,
                day.reference.low
            );
            if (!confirmation) return;

            day.confirmationCandle = {
                ...confirmation.candle,
                direction: pending.direction,
                confirmed: confirmation.confirmed
            };
            day.pendingBreakout = null;
            if (!confirmation.confirmed) {
                day.breakoutStatus = `${pending.direction} breakout failed 5-minute close confirmation; waiting for a fresh cross`;
                await this.persistDay('READY');
                this.emitState();
                return;
            }

            if (getIstMinutes(new Date()) >= timeToMinutes(CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME)) {
                day.breakoutStatus = 'Breakout confirmed after the 21:00 IST entry cutoff; no entry was made';
                await this.persistDay('READY');
                this.emitState();
                return;
            }

            day.triggerPrice = pending.triggerPrice;
            day.breakoutStatus = `${pending.direction} breakout confirmed by 5-minute candle close`;
            await this.persistDay('READY');
            this.emitState();
            await this.initiateTrade(day, pending.direction, pending.triggerPrice);
        } finally {
            this.isConfirmingBreakout = false;
        }
    }

    private async ensureDay(tradeDate: string): Promise<void> {
        if (this.state.day?.tradeDate === tradeDate) return;
        const existing = await db.getCrudeBreakoutDay(tradeDate);
        if (existing) {
            const existingData = existing.data as CrudeDay;
            this.state.day = restoreCrudeDay(
                existingData,
                existing.trade_date,
                existing.status as DayStatus,
                existing.trade_initiated,
                existing.buy_trade_initiated,
                existing.sell_trade_initiated
            );
        } else {
            const initial = createEmptyDay(tradeDate, this.state.config);
            const created = await db.createCrudeBreakoutDay(tradeDate, initial.status, initial);
            if (created) {
                this.state.day = initial;
            } else {
                const raced = await db.getCrudeBreakoutDay(tradeDate);
                if (!raced) throw new Error(`Could not load Crude trading record for ${tradeDate}`);
                const racedData = raced.data as CrudeDay;
                this.state.day = restoreCrudeDay(
                    racedData,
                    raced.trade_date,
                    raced.status as DayStatus,
                    raced.trade_initiated,
                    raced.buy_trade_initiated,
                    raced.sell_trade_initiated
                );
            }
        }
        this.lastBreakoutPrice = null;
        if (this.state.day.contract) this.subscribeContract(this.state.day.contract.token);
        this.state.status = this.state.day.status;
        this.emitState();
    }

    private async rearmOppositeTradeIfEligible(day: CrudeDay, now: Date, nowMinutes: number): Promise<void> {
        const session = this.getSession(day.tradeDate);
        const squareOffTime = session.squareOffTime || this.state.config.SQUARE_OFF_TIME;
        const oneDirectionUsed = day.buyTradeInitiated !== day.sellTradeInitiated;
        if (day.status !== 'COMPLETE'
            || !day.tradeInitiated
            || !oneDirectionUsed
            || day.currentTradeId
            || day.openQuantity > 0
            || !day.reference
            || day.tradeDate !== getIstDateKey(now)
            || !isCrudeBreakoutEntryWindowOpen(
                nowMinutes,
                timeToMinutes(this.state.config.ENTRY_START_TIME)
            )
            || isSquareOffTime(nowMinutes, squareOffTime)) {
            return;
        }

        day.status = 'READY';
        day.breakoutStatus = 'Previous trade complete; waiting for a fresh opposite breakout';
        this.lastBreakoutPrice = isPositiveNumber(day.currentPrice) ? day.currentPrice : null;
        await this.persistDay('READY');
        await this.log(day.tradeDate, 'info',
            'Re-armed the unused Crude breakout direction after restoring a completed one-direction trade');
    }

    private async prepareReference(day: CrudeDay): Promise<void> {
        const now = Date.now();
        if (now - this.lastReferenceAttemptAt < REFERENCE_RETRY_INTERVAL_MS) return;
        this.lastReferenceAttemptAt = now;
        if (!await this.ensureMarketContract(day)) return;
        const contract = day.contract!;

        const start = timeToEpochSeconds(day.tradeDate, this.state.config.REFERENCE_START_TIME);
        const end = timeToEpochSeconds(day.tradeDate, this.state.config.REFERENCE_END_TIME);
        const candles = await shoonya.getTimePriceSeries('MCX', contract.token, start, end, '60');
        let reference: { high: number; low: number; range: number };
        try {
            reference = calculateReferenceCandle(candles, day.tradeDate);
        } catch (error) {
            if (!(error instanceof Error) || !error.message.includes('reference candle is unavailable')) {
                throw error;
            }

            const minuteCandles = await shoonya.getTimePriceSeries(
                'MCX',
                contract.token,
                start,
                String(Math.floor(Date.now() / 1000)),
                '1'
            );
            const preview = calculateReferencePreview(minuteCandles, day.tradeDate);
            if (!preview || preview.range <= 0) throw error;
            reference = preview;
        }
        if (this.state.lastError === `Confirmed 17:00–18:00 IST reference candle is unavailable for ${day.tradeDate}`) {
            this.state.lastError = null;
        }
        day.reference = reference;
        day.referencePreview = null;
        day.status = 'READY';
        day.breakoutStatus = 'Reference candle confirmed; waiting for market price';
        await this.persistDay('READY');
        await this.log(day.tradeDate, 'info',
            `Reference candle confirmed for ${contract.symbol}: high ${reference.high}, low ${reference.low}, range ${reference.range}`);
        this.state.status = 'WAITING_FOR_BREAKOUT';
        this.emitState();
    }

    private async ensureMarketContract(day: CrudeDay): Promise<boolean> {
        const current = day.contract
            && day.instrument === this.state.config.INSTRUMENT
            && day.contract.expiry > day.tradeDate;
        if (current) {
            this.subscribeContract(day.contract!.token);
            return true;
        }

        if (Date.now() - this.lastContractAttemptAt < CONTRACT_RETRY_INTERVAL_MS) return false;
        this.lastContractAttemptAt = Date.now();
        const resolved = await this.resolveContract(day.tradeDate);
        day.contract = resolved.contract;
        day.instrument = this.state.config.INSTRUMENT;
        day.currentPrice = resolved.ltp;
        day.lastPriceAt = new Date().toISOString();
        day.priceSource = 'REST';
        day.referencePreview = null;
        this.subscribeContract(resolved.contract.token);
        await this.persistDay(day.status);
        this.emitState();
        return true;
    }

    private async refreshReferencePreview(day: CrudeDay): Promise<void> {
        if (!day.contract || Date.now() - this.lastReferencePreviewAt < REFERENCE_PREVIEW_INTERVAL_MS) return;
        this.lastReferencePreviewAt = Date.now();
        try {
            const start = timeToEpochSeconds(day.tradeDate, this.state.config.REFERENCE_START_TIME);
            const candles = await shoonya.getTimePriceSeries(
                'MCX',
                day.contract.token,
                start,
                String(Math.floor(Date.now() / 1000)),
                '1'
            );
            const preview = calculateReferencePreview(candles, day.tradeDate);
            if (!preview) return;

            const current = day.referencePreview;
            const high = Math.max(preview.high, current?.high || 0);
            const low = current ? Math.min(preview.low, current.low) : preview.low;
            day.referencePreview = {
                high,
                low,
                range: high - low,
                updatedAt: new Date().toISOString()
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.state.lastError = `Could not refresh the provisional 17:00–18:00 candle range: ${message}`;
            await this.logOnce(
                `${day.tradeDate}-reference-preview`,
                day.tradeDate,
                'warning',
                this.state.lastError
            );
        }
    }

    private async resolveContract(tradeDate: string): Promise<{
        contract: NonNullable<CrudeDay['contract']>;
        ltp: number;
    }> {
        const instrument = this.state.config.INSTRUMENT;
        let results = await shoonya.searchScrip('MCX', instrument) as CrudeContract[];
        if (!Array.isArray(results) || results.length === 0) {
            results = await shoonya.searchScrip('MCX', `${instrument} FUT`) as CrudeContract[];
        }
        if (!Array.isArray(results)) throw new Error(`Shoonya returned an invalid MCX contract list for ${instrument}`);
        const selected = selectCrudeContract(results, instrument, tradeDate);
        const token = String(selected.token);
        const security: any = await shoonya.getSecurityInfo('MCX', token);
        const quote: any = await shoonya.getQuotes('MCX', token);
        const lotSize = Number(quote?.ls || (security as any)?.ls || selected.ls);
        const expiry = getContractExpiry(selected);
        if (security?.stat !== 'Ok' || quote?.stat !== 'Ok' || !isPositiveNumber(Number(quote?.lp))) {
            throw new Error(`Shoonya could not verify that ${selected.tsym} is currently tradable`);
        }
        if (!Number.isInteger(lotSize) || lotSize <= 0 || !expiry || expiry <= tradeDate) {
            throw new Error(`Shoonya returned invalid lot size or expiry details for ${selected.tsym}`);
        }
        if (quote?.tsym && String(quote.tsym) !== String(selected.tsym)) {
            throw new Error(`Shoonya quote does not match the selected ${instrument} contract`);
        }
        await this.log(tradeDate, 'info',
            `Selected active ${instrument} future ${selected.tsym}, expiry ${expiry}, lot size ${lotSize}`);
        return {
            contract: { token, symbol: String(selected.tsym), expiry, lotSize },
            ltp: Number(quote.lp)
        };
    }

    private async initiateTrade(day: CrudeDay, direction: BreakoutDirection, triggerPrice: number): Promise<void> {
        if (this.isEntering
            || !canInitiateCrudeTrade(
                direction,
                day.buyTradeInitiated,
                day.sellTradeInitiated,
                day.status
            )
            || !day.contract
            || !day.reference) return;
        this.isEntering = true;
        let claimed = false;
        let claimAttempted = false;
        const previousTradeInitiated = day.tradeInitiated;
        const previousBuyTradeInitiated = day.buyTradeInitiated;
        const previousSellTradeInitiated = day.sellTradeInitiated;
        try {
            const now = new Date();
            const session = this.getSession(day.tradeDate);
            if (getIstDateKey(now) !== day.tradeDate || !session.isTradingDay
                || !isCrudeBreakoutEntryWindowOpen(
                    getIstMinutes(now),
                    timeToMinutes(this.state.config.ENTRY_START_TIME)
                )
                || isSquareOffTime(getIstMinutes(now), session.squareOffTime || this.state.config.SQUARE_OFF_TIME)) {
                throw new Error('Breakout signal is outside the configured MCX entry window');
            }
            if (Date.now() - Date.parse(day.lastPriceAt) > MAX_ENTRY_PRICE_AGE_MS) {
                throw new Error('Market data is stale; the breakout entry was rejected');
            }

            const quantity = day.contract.lotSize * this.state.config.LOTS;
            const stopLoss = direction === 'BUY' ? day.reference.low : day.reference.high;
            const risk = calculateEstimatedRisk(
                Math.abs(triggerPrice - stopLoss),
                day.contract.lotSize,
                this.state.config.LOTS
            );

            day.mode = this.state.config.MODE;
            day.instrument = this.state.config.INSTRUMENT;
            day.direction = direction;
            day.currentTradeId = `${day.tradeDate}-${direction}`;
            day.entryClaimToken = randomUUID();
            day.triggerPrice = triggerPrice;
            day.requestedQuantity = quantity;
            day.estimatedRisk = risk;
            day.requiredMargin = 0;
            day.availableMargin = 0;
            day.marginError = null;
            day.openedQuantity = 0;
            day.exitedQuantity = 0;
            day.openQuantity = 0;
            day.entryPrice = 0;
            day.stopLoss = 0;
            day.target = 0;
            day.initialStopLoss = 0;
            day.initialTarget = 0;
            day.entryTime = '';
            day.trailingActive = false;
            day.trailingActivatedAt = 0;
            day.trailingHigh = 0;
            day.trailingLow = 0;
            day.lastTrailingCandleEpoch = 0;
            day.protectiveOrdersNeedUpdate = false;
            day.levelHistory = [];
            day.exitOrders = [];
            day.liveOrderIds = [];
            day.exitRequested = false;
            day.exitOrderId = null;
            day.exitPrice = 0;
            day.exitReason = '';
            day.realizedPnl = 0;
            day.unrealizedPnl = 0;
            day.completedAt = null;
            day.error = null;
            day.createdAt = now.toISOString();
            day.tradeInitiated = true;
            day.buyTradeInitiated = day.buyTradeInitiated || direction === 'BUY';
            day.sellTradeInitiated = day.sellTradeInitiated || direction === 'SELL';
            day.status = 'ENTERING';
            day.breakoutStatus = `${direction} breakout entry in progress`;
            day.entryOrder = {
                tag: `C5PM${day.tradeDate.replace(/-/g, '')}${direction === 'BUY' ? 'B' : 'S'}`,
                role: 'ENTRY',
                status: 'INTENT',
                quantity,
                filledQuantity: 0,
                averagePrice: 0
            };

            this.syncCurrentTrade(day);
            claimAttempted = true;
            let claim;
            try {
                claim = await db.claimCrudeBreakoutTrade(day.tradeDate, direction, 'ENTERING', day);
            } catch (claimError) {
                const current = await db.getCrudeBreakoutDay(day.tradeDate);
                if (current?.data?.entryClaimToken === day.entryClaimToken
                    && current.status === 'ENTERING') {
                    claim = current;
                } else if (current) {
                    this.state.day = restoreCrudeDay(
                        current.data as CrudeDay,
                        current.trade_date,
                        current.status as DayStatus,
                        current.trade_initiated,
                        current.buy_trade_initiated,
                        current.sell_trade_initiated
                    );
                    this.state.status = current.status;
                    this.state.lastError = claimError instanceof Error ? claimError.message : String(claimError);
                    return;
                } else {
                    throw claimError;
                }
            }
            if (!claim) {
                const current = await db.getCrudeBreakoutDay(day.tradeDate);
                if (current) {
                    this.state.day = restoreCrudeDay(
                        current.data as CrudeDay,
                        current.trade_date,
                        current.status as DayStatus,
                        current.trade_initiated,
                        current.buy_trade_initiated,
                        current.sell_trade_initiated
                    );
                }
                this.state.lastError = `The ${direction} Crude entry is already used or another position is active; no order was sent here.`;
                return;
            }
            claimed = true;
            this.state.status = 'ENTERING';
            this.state.day = day;
            await this.log(day.tradeDate, 'info',
                `${direction} breakout at ${triggerPrice}; estimated stop risk ₹${risk.toFixed(2)} for ${quantity} units`);

            if (day.mode === 'LIVE') {
                await this.checkLivePreconditions(day);
                if (!isCrudeBreakoutEntryWindowOpen(
                    getIstMinutes(new Date()),
                    timeToMinutes(this.state.config.ENTRY_START_TIME)
                )) {
                    throw new Error('Crude entry cutoff passed before the broker order could be submitted');
                }
                await this.submitLiveEntry(day);
            } else {
                if (!isCrudeBreakoutEntryWindowOpen(
                    getIstMinutes(new Date()),
                    timeToMinutes(this.state.config.ENTRY_START_TIME)
                )) {
                    throw new Error('Crude entry cutoff passed before the virtual entry could be recorded');
                }
                await this.completeVirtualEntry(day);
            }
            this.emitState();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            day.error = message;
            day.status = 'REJECTED';
            this.state.lastError = message;
            if (claimed) {
                const entryStatus = day.entryOrder?.status;
                const entryMayBeLive = entryStatus === 'UNKNOWN'
                    || entryStatus === 'ACCEPTED'
                    || entryStatus === 'COMPLETE'
                    || Boolean(day.entryOrder?.orderId)
                    || (day.entryOrder?.filledQuantity || 0) > 0;
                if (entryMayBeLive) {
                    day.status = day.openQuantity > 0 ? 'ACTIVE' : 'ENTERING';
                    await this.persistDay(day.status);
                } else {
                    await this.finishRejectedTrade(day);
                }
            } else if (claimAttempted) {
                day.status = 'ENTERING';
                day.error = message;
                this.state.lastError = `Crude entry claim is uncertain; no order was sent, and the shared day record was left untouched: ${message}`;
                await this.log(day.tradeDate, 'error', this.state.lastError);
            } else {
                day.currentTradeId = null;
                day.entryClaimToken = null;
                day.tradeInitiated = previousTradeInitiated;
                day.buyTradeInitiated = previousBuyTradeInitiated;
                day.sellTradeInitiated = previousSellTradeInitiated;
                day.status = 'READY';
                await this.persistDay('READY');
            }
            await this.log(day.tradeDate, 'error', `Crude ${direction} entry rejected: ${message}`);
        } finally {
            this.isEntering = false;
        }
    }

    private async completeVirtualEntry(day: CrudeDay): Promise<void> {
        const order = day.entryOrder;
        if (!day.contract || !day.reference || !day.direction || !order
            || !isPositiveNumber(day.triggerPrice) || !Number.isInteger(day.requestedQuantity)
            || day.requestedQuantity <= 0) {
            throw new Error('Cannot recover the virtual Crude entry: its contract, signal, price, or quantity is missing');
        }

        const price = isPositiveNumber(day.entryPrice) ? day.entryPrice : day.triggerPrice;
        day.entryPrice = price;
        day.openedQuantity = day.requestedQuantity;
        day.openQuantity = day.requestedQuantity;
        order.status = 'COMPLETE';
        order.filledQuantity = day.requestedQuantity;
        order.averagePrice = price;
        this.setLevels(day, price);
        day.status = 'ACTIVE';
        day.breakoutStatus = `${day.direction} virtual trade active`;
        day.error = null;
        this.state.day = day;
        this.state.status = 'ACTIVE';
        if (this.state.lastError?.includes('Crude entry is already used or another position is active')) {
            this.state.lastError = null;
        }
        await this.persistDay('ACTIVE');
        await this.refreshCrudeMargin(day);
        await this.log(day.tradeDate, 'info',
            `[VIRTUAL] ${day.direction} ${day.contract.symbol} ${day.requestedQuantity} units at ₹${price.toFixed(2)}; SL ₹${day.stopLoss.toFixed(2)}, target ₹${day.target.toFixed(2)}`);
    }

    private hasUnusedDirection(day: CrudeDay): boolean {
        return !day.buyTradeInitiated || !day.sellTradeInitiated;
    }

    private async finishRejectedTrade(day: CrudeDay): Promise<void> {
        if (!day.currentTradeId) {
            await this.persistDay(day.status);
            return;
        }

        await this.persistDay('REJECTED');
        day.currentTradeId = null;
        day.entryClaimToken = null;
        if (this.hasUnusedDirection(day)) {
            day.status = 'READY';
            day.breakoutStatus = 'Entry rejected; waiting for a fresh opposite breakout';
            this.lastBreakoutPrice = day.currentPrice;
        } else {
            day.status = 'REJECTED';
        }
        await this.persistDay(day.status);
    }

    private async finalizeCompletedTrade(day: CrudeDay): Promise<void> {
        if (!day.currentTradeId || !day.direction || !day.contract) {
            throw new Error('Cannot finalize Crude analytics without a trade id, direction, and contract');
        }
        if (!isPositiveNumber(day.entryPrice) || !isPositiveNumber(day.exitPrice)
            || day.exitedQuantity <= 0 || !day.entryTime) {
            throw new Error(`Crude ${day.direction} trade is missing its entry or exit fill details`);
        }

        const tradeId = day.currentTradeId;
        day.completedAt = day.completedAt || new Date().toISOString();
        await this.persistDay('COMPLETE');
        await db.saveCrudeBreakoutTradeAnalytics({
            tradeId,
            mode: day.mode,
            instrument: day.instrument,
            symbol: day.contract.symbol,
            direction: day.direction,
            entryPrice: day.entryPrice,
            exitPrice: day.exitPrice,
            quantity: day.exitedQuantity,
            pnl: day.realizedPnl,
            entryTime: day.entryTime,
            exitTime: day.completedAt,
            exitReason: day.exitReason || this.inferExitReason(day, day.exitPrice)
        });

        day.currentTradeId = null;
        day.entryClaimToken = null;
        if (this.hasUnusedDirection(day)) {
            day.status = 'READY';
            day.breakoutStatus = 'Trade complete; waiting for a fresh opposite breakout';
            this.lastBreakoutPrice = day.currentPrice;
        } else {
            day.status = 'COMPLETE';
        }
        try {
            await this.persistDay(day.status);
        } catch (error) {
            day.currentTradeId = tradeId;
            day.status = 'COMPLETE';
            throw error;
        }
        await this.refreshCrudeMargin(day);
    }

    private async checkLivePreconditions(day: CrudeDay): Promise<void> {
        if (!shoonya.isLoggedIn()) throw new Error('Shoonya disconnected; live entry was blocked');
        const contract = day.contract!;
        const positions = await shoonya.getPositionsStrict();
        const existing = positions.find(row =>
            String(row.exch || '').toUpperCase() === 'MCX'
            && String(row.token || row.tk || '') === contract.token
            && getSignedPositionQuantity(row) !== 0
        );
        if (existing) {
            throw new Error(`Existing MCX position found for ${contract.symbol}; live entry was blocked to avoid mixing positions`);
        }

        const order: any = {
            exch: 'MCX',
            tsym: contract.symbol,
            qty: String(day.requestedQuantity),
            prd: 'I',
            trantype: day.direction === 'BUY' ? 'B' : 'S',
            prctyp: 'LMT'
        };
        const limitQuote = await shoonya.getMarketableLimitPrice(
            'MCX',
            contract.token,
            day.direction === 'BUY' ? 'B' : 'S',
            CRUDE_ENTRY_PRICE_OFFSET
        );
        day.currentPrice = limitQuote.ltp;
        day.lastPriceAt = new Date().toISOString();
        day.priceSource = 'REST';
        day.entryOrder!.price = limitQuote.price;
        order.prc = limitQuote.price;
        const [marginResponse, limitsResponse]: any[] = await Promise.all([
            shoonya.getBasketMargin(order),
            shoonya.getLimits()
        ]);
        if (marginResponse?.stat !== 'Ok' || limitsResponse?.stat !== 'Ok') {
            throw new Error(`Shoonya could not confirm Crude margin: ${marginResponse?.emsg || limitsResponse?.emsg || 'incomplete response'}`);
        }
        const { required, available } = getCrudeMarginValues(order, marginResponse, limitsResponse);
        day.requiredMargin = required;
        day.availableMargin = available;
        await this.persistDay('ENTERING');
        await this.log(day.tradeDate, 'info',
            `Live margin check: required ₹${required.toFixed(2)}, available ₹${available.toFixed(2)}`);
        if (available < required) {
            throw new Error(`Insufficient margin: required ₹${required.toFixed(2)}, available ₹${available.toFixed(2)}`);
        }
    }

    private async refreshCrudeMargin(day: CrudeDay): Promise<void> {
        if (!day.contract) return;

        const setMarginError = async (message: string): Promise<void> => {
            const changed = day.marginError !== message;
            day.marginError = message;
            await this.logOnce(`${day.tradeDate}-margin-refresh`, day.tradeDate, 'warning', message);
            if (changed) await this.persistDay(day.status);
        };

        if (!isPositiveNumber(day.currentPrice)) {
            await setMarginError('Crude margin unavailable: no valid contract price is available');
            return;
        }

        const quantity = day.requestedQuantity || day.contract.lotSize * this.state.config.LOTS;
        const order = {
            exch: 'MCX',
            tsym: day.contract.symbol,
            qty: String(quantity),
            prc: day.currentPrice.toFixed(2),
            prd: 'I',
            trantype: day.direction === 'SELL' ? 'S' : 'B',
            prctyp: 'LMT'
        };

        let required: number;
        let available: number;
        try {
            const [marginResponse, limitsResponse]: any[] = await Promise.all([
                shoonya.getBasketMargin(order),
                shoonya.getLimits()
            ]);
            if (marginResponse?.stat !== 'Ok' || limitsResponse?.stat !== 'Ok') {
                throw new Error(marginResponse?.emsg || limitsResponse?.emsg || 'Shoonya returned an incomplete response');
            }
            ({ required, available } = getCrudeMarginValues(order, marginResponse, limitsResponse));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await setMarginError(`Crude margin unavailable: ${message}`);
            return;
        }

        const changed = day.requiredMargin !== required
            || day.availableMargin !== available
            || day.marginError !== null;
        day.requiredMargin = required;
        day.availableMargin = available;
        day.marginError = null;
        if (changed) {
            await this.persistDay(day.status);
            await this.log(day.tradeDate, 'info',
                `Margin updated: required ₹${required.toFixed(2)}, available ₹${available.toFixed(2)}`);
        }
    }

    private async submitLiveEntry(day: CrudeDay): Promise<void> {
        const order = day.entryOrder!;
        if (!isPositiveNumber(order.price)) {
            throw new Error('Cannot submit the Crude LMT entry without a fresh Shoonya-derived limit price');
        }
        await this.submitLiveOrder(day, order, day.direction === 'BUY' ? 'B' : 'S', 'LMT');
    }

    private async submitLiveOrder(
        day: CrudeDay,
        order: CrudeOrder,
        transactionType: 'B' | 'S',
        priceType: 'LMT' | 'SL-LMT'
    ): Promise<void> {
        if (!isPositiveNumber(order.price)) throw new Error(`Missing positive LMT price for ${order.tag}`);
        if (priceType === 'SL-LMT' && !isPositiveNumber(order.triggerPrice)) {
            throw new Error(`Missing positive stop trigger for ${order.tag}`);
        }
        order.priceType = priceType;
        order.status = 'UNKNOWN';
        await this.persistDay(day.status);
        let response: any;
        try {
            response = await shoonya.placeOrder({
                exchange: 'MCX',
                tradingsymbol: day.contract!.symbol,
                quantity: String(order.quantity),
                discloseqty: '0',
                price: order.price.toFixed(2),
                product_type: 'I',
                buy_or_sell: transactionType,
                price_type: priceType,
                trigger_price: priceType === 'SL-LMT' ? order.triggerPrice!.toFixed(2) : undefined,
                retention: 'DAY',
                remarks: order.tag
            });
        } catch (error) {
            this.state.lastError = `Order acknowledgement is unknown for ${order.tag}; it will be reconciled before any retry: ${error instanceof Error ? error.message : String(error)}`;
            await this.persistDay(day.status);
            await this.log(day.tradeDate, 'error', this.state.lastError);
            return;
        }
        if (response?.stat !== 'Ok') {
            order.status = 'REJECTED';
            await this.persistDay(day.status);
            throw new Error(`Shoonya rejected ${order.role || 'Crude'} order ${order.tag}: ${response?.emsg || 'no reason supplied'}`);
        }
        if (!response.norenordno) {
            this.state.lastError = `Shoonya accepted ${order.tag} without an order ID; broker reconciliation is required and resubmission is blocked`;
            await this.persistDay(day.status);
            await this.log(day.tradeDate, 'error', this.state.lastError);
            return;
        }
        order.orderId = String(response.norenordno);
        order.status = 'ACCEPTED';
        order.cancelRequested = false;
        order.cancelRequestedAt = undefined;
        if (!day.liveOrderIds.includes(order.orderId)) {
            day.liveOrderIds.push(order.orderId);
        }
        if (order.role === 'SQUARE_OFF') day.exitOrderId = order.orderId;
        await this.persistDay(day.status);
        await this.log(day.tradeDate, 'info',
            `${order.role || 'Crude'} ${priceType} order accepted (${order.tag}, ${order.orderId}), qty ${order.quantity} at ₹${order.price.toFixed(2)}`);
        if (order.role === 'ENTRY') await this.refreshCrudeMargin(day);
    }

    private syncLiveOrder(
        order: CrudeOrder,
        orderbook: any[],
        fillsByOrder: Map<string, TradeBookFill[]>
    ): any | undefined {
        const row = order.orderId
            ? orderbook.find(item => String(item.norenordno || '') === order.orderId)
            : orderbook.find(item => String(item.remarks || '') === order.tag);
        if (!row) return undefined;
        if (!order.orderId && row.norenordno) order.orderId = String(row.norenordno);
        const status = getCrudeBrokerOrderStatus(row.status);
        if (status) order.status = status;
        if (row.prctyp) {
            order.priceType = String(row.prctyp).toUpperCase() === 'SL-LMT' ? 'SL-LMT' : 'LMT';
        }
        if (order.role === 'STOP_LOSS'
            && String(row.status || '').toUpperCase() === 'OPEN'
            && order.priceType === 'SL-LMT') {
            order.triggered = true;
        }
        const summary = order.orderId
            ? summarizeTradeBookFills(fillsByOrder.get(order.orderId) || [])
            : { quantity: 0, averagePrice: 0 };
        order.filledQuantity = Math.min(order.quantity, Math.max(summary.quantity, Number(row.fillshares) || 0));
        order.averagePrice = summary.averagePrice || Number(row.avgprc) || order.averagePrice;
        if (isRejectedOrderStatus(row.status) && order.filledQuantity === 0) {
            order.status = String(row.status).toUpperCase().startsWith('REJ') ? 'REJECTED' : 'CANCELLED';
        }
        return row;
    }

    private async cancelLiveOrders(day: CrudeDay, orderbook: any[], orders: CrudeOrder[]): Promise<boolean> {
        let allTerminal = true;
        for (const order of orders) {
            if (!isCrudeOrderWorking(order)) continue;
            const row = order.orderId
                ? orderbook.find(item => String(item.norenordno || '') === order.orderId)
                : orderbook.find(item => String(item.remarks || '') === order.tag);
            if (!row) {
                allTerminal = false;
                continue;
            }
            const status = getCrudeBrokerOrderStatus(row.status);
            if (status) order.status = status;
            if (!isCrudeOrderWorking(order)) continue;
            if (!order.orderId) {
                allTerminal = false;
                continue;
            }
            if (order.cancelRequested
                && Date.now() - (order.cancelRequestedAt || 0) < BROKER_SYNC_INTERVAL_MS) {
                allTerminal = false;
                continue;
            }
            try {
                await shoonya.cancelOrder(order.orderId);
                order.cancelRequested = true;
                order.cancelRequestedAt = Date.now();
                allTerminal = false;
                await this.log(day.tradeDate, 'warning', `Cancellation requested for Crude order ${order.orderId}`);
            } catch (error) {
                allTerminal = false;
                const message = error instanceof Error ? error.message : String(error);
                this.state.lastError = `Could not confirm cancellation of Crude order ${order.orderId}: ${message}`;
                await this.logOnce(`${day.tradeDate}-cancel-${order.orderId}`, day.tradeDate, 'error', this.state.lastError);
            }
        }
        await this.persistDay(day.status);
        return allTerminal;
    }

    private async reconcileLiveDay(day: CrudeDay): Promise<void> {
        const now = Date.now();
        if (now - this.lastBrokerSyncAt < BROKER_SYNC_INTERVAL_MS) return;
        this.lastBrokerSyncAt = now;
        if (!shoonya.isLoggedIn()) {
            this.state.lastError = 'Shoonya disconnected; live order reconciliation is paused';
            return;
        }
        const entryOrder = day.entryOrder;
        if (!entryOrder) throw new Error('Live Crude trade has no persisted entry order intent');
        day.exitOrders = Array.isArray(day.exitOrders) ? day.exitOrders : [];
        const orderbook = await shoonya.getOrderBookStrict();
        const entryRow = this.syncLiveOrder(entryOrder, orderbook, new Map());
        if (!entryOrder.orderId) {
            this.state.lastError = 'Entry acknowledgement is unresolved; duplicate submission is blocked pending broker review';
            await this.logOnce(`${day.tradeDate}-entry-unknown`, day.tradeDate, 'error', this.state.lastError);
            await this.persistDay('ENTERING');
            return;
        }

        const relevantOrders = [entryOrder, ...day.exitOrders];
        const relevantIds = new Set(relevantOrders.map(order => order.orderId).filter(Boolean));
        const tradeBook = await shoonya.getTradeBook() as TradeBookFill[];
        const fillsByOrder = new Map<string, TradeBookFill[]>();
        for (const fill of tradeBook) {
            const id = String(fill.norenordno || '');
            if (!relevantIds.has(id)) continue;
            const fills = fillsByOrder.get(id) || [];
            fills.push(fill);
            fillsByOrder.set(id, fills);
        }

        for (const order of relevantOrders) this.syncLiveOrder(order, orderbook, fillsByOrder);
        day.liveOrderIds = Array.from(new Set(relevantOrders
            .map(order => order.orderId || '')
            .filter(Boolean)));
        day.openedQuantity = entryOrder.filledQuantity;
        if (day.openedQuantity > 0 && isPositiveNumber(entryOrder.averagePrice)) {
            this.setLevels(day, entryOrder.averagePrice);
        }

        let exitQuantity = 0;
        let pricedExitQuantity = 0;
        let exitValue = 0;
        for (const order of day.exitOrders) {
            if (order.filledQuantity <= 0) continue;
            exitQuantity += order.filledQuantity;
            if (!isPositiveNumber(order.averagePrice)) continue;
            pricedExitQuantity += order.filledQuantity;
            exitValue += order.filledQuantity * order.averagePrice;
        }
        if (exitQuantity > day.openedQuantity) {
            this.state.lastError = `Crude exit fills exceed the confirmed entry quantity for ${day.contract?.symbol}; additional automation is blocked`;
            await this.logOnce(`${day.tradeDate}-exit-overfill`, day.tradeDate, 'error', this.state.lastError);
            await this.persistDay(day.status);
            return;
        }
        const bookExitedQuantity = Math.min(day.openedQuantity, exitQuantity);
        day.exitPrice = bookExitedQuantity > 0 && pricedExitQuantity >= bookExitedQuantity
            ? exitValue / pricedExitQuantity
            : 0;

        const entryStatus = String(entryRow?.status || '').toUpperCase();
        const fillState = classifyCrudeEntryFill(entryOrder.quantity, entryOrder.filledQuantity, entryStatus);
        if (fillState === 'REJECTED' || (entryOrder.filledQuantity === 0 && isRejectedOrderStatus(entryStatus))) {
            day.error = `Shoonya entry order ${entryStatus.toLowerCase() || entryOrder.status.toLowerCase()}`;
            await this.finishRejectedTrade(day);
            await this.log(day.tradeDate, 'error', day.error);
            return;
        }

        if (day.openedQuantity > 0) {
            const positionRows = await shoonya.getPositionsStrict();
            const brokerPosition = positionRows.find(row =>
                String(row.exch || '').toUpperCase() === 'MCX'
                && String(row.token || row.tk || '') === day.contract?.token
                && String(row.prd || row.pcode || 'I').toUpperCase() === 'I'
            );
            if (!brokerPosition && bookExitedQuantity < day.openedQuantity) {
                this.state.lastError = `Shoonya has not reflected the ${day.contract?.symbol} fill in PositionBook yet; exit placement is waiting for reconciliation`;
                await this.logOnce(`${day.tradeDate}-position-pending`, day.tradeDate, 'warning', this.state.lastError);
                await this.persistDay(day.status);
                return;
            }
            const brokerQuantity = brokerPosition ? getSignedPositionQuantity(brokerPosition) : 0;
            const expectedSign = day.direction === 'BUY' ? 1 : -1;
            if (brokerQuantity !== 0 && Math.sign(brokerQuantity) !== expectedSign) {
                this.state.lastError = `Shoonya PositionBook direction differs from the ${day.contract?.symbol} strategy trade; automated exits are blocked`;
                await this.logOnce(`${day.tradeDate}-position-mismatch`, day.tradeDate, 'error', this.state.lastError);
                await this.persistDay(day.status);
                return;
            }
            if (Math.abs(brokerQuantity) > day.openedQuantity) {
                this.state.lastError = `Shoonya PositionBook quantity for ${day.contract?.symbol} exceeds the strategy fill; automated exits are blocked`;
                await this.logOnce(`${day.tradeDate}-position-quantity-mismatch`, day.tradeDate, 'error', this.state.lastError);
                await this.persistDay(day.status);
                return;
            }
            day.openQuantity = Math.abs(brokerQuantity);
            day.exitedQuantity = day.openedQuantity - day.openQuantity;
            if (day.exitedQuantity !== bookExitedQuantity) {
                day.exitPrice = 0;
                this.state.lastError = `Shoonya PositionBook and TradeBook quantities differ for ${day.contract?.symbol}; waiting before changing exit orders`;
                await this.logOnce(`${day.tradeDate}-exit-quantity-pending`, day.tradeDate, 'warning', this.state.lastError);
                await this.cancelLiveOrders(day, orderbook, [
                    ...(entryOrder.filledQuantity < entryOrder.quantity ? [entryOrder] : []),
                    ...day.exitOrders
                ]);
                await this.persistDay(day.status);
                return;
            }
            this.updatePnl(day);

            if (day.openQuantity === 0) {
                if (day.exitPrice > 0) {
                    const ordersToCancel = [
                        ...(entryOrder.filledQuantity < entryOrder.quantity ? [entryOrder] : []),
                        ...day.exitOrders
                    ];
                    const cancelled = await this.cancelLiveOrders(day, orderbook, ordersToCancel);
                    if (!cancelled) {
                        day.status = 'EXITING';
                        await this.persistDay('EXITING');
                        return;
                    }
                    day.completedAt = day.completedAt || new Date().toISOString();
                    day.exitReason ||= this.inferExitReason(day, day.exitPrice);
                    await this.finalizeCompletedTrade(day);
                    await this.log(day.tradeDate, 'info',
                        `Broker orders closed the position (${day.exitReason || this.inferExitReason(day, day.exitPrice)}) at ₹${day.exitPrice.toFixed(2)}; P&L ₹${day.realizedPnl.toFixed(2)}`);
                } else {
                    if (entryOrder.filledQuantity < entryOrder.quantity) {
                        await this.cancelLiveOrders(day, orderbook, [entryOrder]);
                    }
                    day.status = 'EXITING';
                    day.error = 'Broker shows the position flat; waiting for its actual exit fill price before finalizing history';
                    this.state.lastError = day.error;
                    await this.logOnce(`${day.tradeDate}-exit-price-pending`, day.tradeDate, 'warning', day.error);
                    await this.persistDay('EXITING');
                }
                return;
            }

            const stopTriggered = day.exitOrders.some(order =>
                order.role === 'STOP_LOSS' && order.triggered
            );
            if (stopTriggered && day.status !== 'EXITING') {
                day.status = 'EXITING';
                day.exitReason = 'STOP_LOSS';
                await this.persistDay('EXITING');
                return;
            }

            const hasExitFill = day.exitOrders.some(order => order.filledQuantity > 0);
            const workingExitOrders = day.exitOrders.filter(isCrudeOrderWorking);
            const workingEntryRemainder = entryOrder.filledQuantity < entryOrder.quantity
                && isCrudeOrderWorking(entryOrder);
            if (hasExitFill && (workingExitOrders.length > 0 || workingEntryRemainder)) {
                if (day.status !== 'EXITING') day.status = 'ACTIVE';
                const filledExit = day.exitOrders.find(order => order.filledQuantity > 0);
                if (!day.exitReason || !['MANUAL_EXIT', 'INTRADAY_SQUARE_OFF', 'OVERNIGHT_RECOVERY'].includes(day.exitReason)) {
                    day.exitReason = filledExit?.role === 'STOP_LOSS' ? 'STOP_LOSS'
                        : filledExit?.role === 'TARGET' ? 'TARGET'
                            : day.exitReason;
                }
                await this.cancelLiveOrders(day, orderbook, [
                    ...(workingEntryRemainder ? [entryOrder] : []),
                    ...day.exitOrders
                ]);
                return;
            }

            const nowMinutes = getIstMinutes(new Date());
            const session = this.getSession(getIstDateKey(new Date()));
            const squareOff = session.squareOffTime || this.state.config.SQUARE_OFF_TIME;
            if (isSquareOffTime(nowMinutes, squareOff) && day.status !== 'EXITING') {
                day.status = 'EXITING';
                day.exitReason = 'INTRADAY_SQUARE_OFF';
                await this.persistDay('EXITING');
                return;
            }

            if (day.status !== 'EXITING') {
                day.status = 'ACTIVE';
                if (entryOrder.filledQuantity === 0) await this.maybeRepriceEntry(day, entryRow);
                await this.updateCrudeTrailing(day);
                await this.ensureProtectiveOrders(day);
                if (day.status !== 'ACTIVE') return;
                await this.persistDay('ACTIVE');
            }
        } else if (day.status === 'ACTIVE') {
            this.state.lastError = `Shoonya has not confirmed an entry fill for ${day.contract?.symbol}`;
        } else if (day.status === 'ENTERING'
            && isSquareOffTime(getIstMinutes(new Date()), this.getSession(day.tradeDate).squareOffTime || this.state.config.SQUARE_OFF_TIME)) {
            if (isCrudeOrderWorking(entryOrder)) {
                const cancelled = await this.cancelLiveOrders(day, orderbook, [entryOrder]);
                if (!cancelled) return;
            }
            if (entryOrder.status === 'CANCELLED' || entryOrder.status === 'REJECTED') {
                day.error = 'Entry limit remained unfilled until square-off; no further trade will be attempted today';
                await this.finishRejectedTrade(day);
                await this.log(day.tradeDate, 'warning', day.error);
            }
        }
    }

    private async maybeRepriceEntry(day: CrudeDay, entryRow: any): Promise<void> {
        const order = day.entryOrder;
        if (!order?.orderId || !entryRow
            || !['OPEN', 'PENDING', 'NEW', 'REPLACED'].includes(String(entryRow.status || '').toUpperCase())
            || order.filledQuantity > 0
            || Date.now() - (order.lastModifyAt || 0) < BROKER_SYNC_INTERVAL_MS) return;
        const quote = await shoonya.getMarketableLimitPrice(
            'MCX',
            day.contract!.token,
            day.direction === 'BUY' ? 'B' : 'S',
            CRUDE_ENTRY_PRICE_OFFSET
        );
        const currentBrokerPrice = Number(entryRow.prc);
        if (Number.isFinite(currentBrokerPrice)
            && Math.abs(currentBrokerPrice - quote.price) < quote.tickSize / 2) return;
        await shoonya.modifyOrder({
            orderId: order.orderId,
            exchange: 'MCX',
            tradingSymbol: day.contract!.symbol,
            quantity: order.quantity,
            price: quote.price,
            priceType: 'LMT'
        });
        order.price = quote.price;
        order.lastModifyAt = Date.now();
        day.currentPrice = quote.ltp;
        day.lastPriceAt = new Date().toISOString();
        day.priceSource = 'REST';
        await this.persistDay(day.status);
        await this.log(day.tradeDate, 'info',
            `Modified pending Crude entry ${order.orderId} to ₹${quote.price.toFixed(2)} using fresh Shoonya LTP ₹${quote.ltp.toFixed(2)}`);
    }

    private async ensureProtectiveOrders(day: CrudeDay): Promise<void> {
        if (!day.contract || !day.direction || day.openQuantity <= 0) return;
        const exitSide: 'B' | 'S' = day.direction === 'BUY' ? 'S' : 'B';
        const quote = await shoonya.getMarketableLimitPrice('MCX', day.contract.token, exitSide, 0);
        const roles: Array<'STOP_LOSS' | 'TARGET'> = ['STOP_LOSS', 'TARGET'];
        let protectiveOrdersSynchronized = true;
        for (const role of roles) {
            const working = day.exitOrders.find(order =>
                order.role === role && isCrudeOrderWorking(order)
            );
            if (working) {
                const triggerPrice = role === 'STOP_LOSS'
                    ? roundCrudePriceToTick(day.stopLoss, quote.tickSize)
                    : undefined;
                const price = role === 'STOP_LOSS'
                    ? offsetCrudeLimitPrice(triggerPrice!, CRUDE_STOP_LIMIT_OFFSET, quote.tickSize, exitSide)
                    : roundCrudePriceToTick(day.target, quote.tickSize);
                const quantityChanged = working.quantity !== day.openQuantity;
                const triggerChanged = role === 'STOP_LOSS'
                    && Math.abs((working.triggerPrice || 0) - triggerPrice!) >= quote.tickSize / 2;
                const priceChanged = Math.abs((working.price || 0) - price) >= quote.tickSize / 2;
                if (quantityChanged || triggerChanged || priceChanged) {
                    if (!working.orderId || working.filledQuantity > 0) {
                        if (!working.orderId) {
                            this.state.lastError = `Cannot safely update ${role} order ${working.tag} before Shoonya confirms its order ID`;
                            await this.logOnce(`${day.tradeDate}-update-${working.tag}`, day.tradeDate, 'error', this.state.lastError);
                        }
                        protectiveOrdersSynchronized = false;
                        return;
                    }
                    const priceType = working.priceType || (role === 'STOP_LOSS' ? 'SL-LMT' : 'LMT');
                    await shoonya.modifyOrder({
                        orderId: working.orderId,
                        exchange: 'MCX',
                        tradingSymbol: day.contract.symbol,
                        quantity: day.openQuantity,
                        price,
                        priceType,
                        triggerPrice
                    });
                    working.quantity = day.openQuantity;
                    working.price = price;
                    working.triggerPrice = triggerPrice;
                    working.lastModifyAt = Date.now();
                    await this.persistDay(day.status);
                    const updateType = quantityChanged && !triggerChanged && !priceChanged ? 'Resized' : 'Trailed';
                    await this.log(day.tradeDate, 'info',
                        `${updateType} ${role} order ${working.orderId}: price ₹${price.toFixed(2)}${triggerPrice ? `, trigger ₹${triggerPrice.toFixed(2)}` : ''}`);
                }
                continue;
            }
            const attempts = day.exitOrders.filter(order => order.role === role).length;
            if (attempts >= 5) {
                this.state.lastError = `Could not establish a ${role} order after ${attempts} attempts for ${day.contract.symbol}`;
                await this.logOnce(`${day.tradeDate}-${role}-retry-limit`, day.tradeDate, 'error', this.state.lastError);
                protectiveOrdersSynchronized = false;
                continue;
            }
            const order: CrudeOrder = {
                tag: `${day.entryOrder!.tag}-${role === 'STOP_LOSS' ? 'SL' : 'TP'}${attempts + 1}`,
                role,
                status: 'INTENT',
                quantity: day.openQuantity,
                filledQuantity: 0,
                averagePrice: 0
            };
            if (role === 'STOP_LOSS') {
                order.triggerPrice = roundCrudePriceToTick(day.stopLoss, quote.tickSize);
                order.price = offsetCrudeLimitPrice(
                    order.triggerPrice,
                    CRUDE_STOP_LIMIT_OFFSET,
                    quote.tickSize,
                    exitSide
                );
            } else {
                order.price = roundCrudePriceToTick(day.target, quote.tickSize);
            }
            day.exitOrders.push(order);
            await this.persistDay(day.status);
            try {
                await this.submitLiveOrder(
                    day,
                    order,
                    exitSide,
                    role === 'STOP_LOSS' ? 'SL-LMT' : 'LMT'
                );
            } catch (error) {
                if (role !== 'STOP_LOSS') throw error;
                const message = error instanceof Error ? error.message : String(error);
                this.state.lastError = `Protective stop rejected; requesting automatic LMT close: ${message}`;
                await this.log(day.tradeDate, 'error', this.state.lastError);
                day.status = 'EXITING';
                day.exitReason = 'PROTECTIVE_ORDER_FAILURE';
                await this.persistDay('EXITING');
                await this.processExit(day);
                return;
            }
        }
        if (protectiveOrdersSynchronized) day.protectiveOrdersNeedUpdate = false;
    }

    private async refreshActivePrice(day: CrudeDay): Promise<void> {
        if (!day.contract || day.openQuantity <= 0) return;
        const now = Date.now();
        if (now - Date.parse(day.lastPriceAt || '') < 15_000) {
            this.updatePnl(day);
            return;
        }
        const quote: any = await shoonya.getQuotes('MCX', day.contract.token);
        const price = Number(quote?.lp);
        if (quote?.stat !== 'Ok' || !isPositiveNumber(price)) {
            this.state.lastError = `Fresh price unavailable for open Crude position ${day.contract.symbol}`;
            await this.logOnce(`${day.tradeDate}-stale-price`, day.tradeDate, 'warning', this.state.lastError);
            return;
        }
        day.currentPrice = price;
        day.lastPriceAt = new Date().toISOString();
        day.priceSource = 'REST';
        this.updatePnl(day);
        await this.persistDay(day.status);
    }

    private async maybeSquareOff(day: CrudeDay, nowMinutes: number): Promise<void> {
        const session = this.getSession(getIstDateKey(new Date()));
        const squareOff = session.squareOffTime || this.state.config.SQUARE_OFF_TIME;
        if (day.openQuantity > 0 && isSquareOffTime(nowMinutes, squareOff)) {
            await this.requestExit(day, 'INTRADAY_SQUARE_OFF');
        }
    }

    private async requestExit(day: CrudeDay, reason: string): Promise<void> {
        if (day.status === 'EXITING' || day.openQuantity <= 0) return;
        day.status = 'EXITING';
        day.exitReason = reason;
        this.state.status = 'EXITING';
        await this.persistDay('EXITING');
        await this.log(day.tradeDate, 'warning', `Exit requested: ${reason}`);
        await this.processExit(day);
    }

    private async processExit(day: CrudeDay): Promise<void> {
        if (this.isProcessingExit) return;
        this.isProcessingExit = true;
        try {
            await this.processExitOnce(day);
        } finally {
            this.isProcessingExit = false;
        }
    }

    private async processExitOnce(day: CrudeDay): Promise<void> {
        if (day.openQuantity <= 0) return;
        if (day.mode === 'VIRTUAL') {
            if (!day.contract || !shoonya.isLoggedIn()) {
                this.state.lastError = 'Shoonya is unavailable; virtual square-off is waiting for a fresh price';
                return;
            }
            const quote: any = await shoonya.getQuotes('MCX', day.contract.token);
            const price = Number(quote?.lp);
            if (quote?.stat !== 'Ok' || !isPositiveNumber(price)) {
                this.state.lastError = `Could not get a fresh price to close virtual Crude position ${day.contract.symbol}`;
                return;
            }
            day.currentPrice = price;
            day.lastPriceAt = new Date().toISOString();
            day.priceSource = 'REST';
            day.exitPrice = price;
            day.exitedQuantity = day.openedQuantity;
            day.openQuantity = 0;
            day.realizedPnl = calculateCrudePnl(day.direction!, day.entryPrice, price, day.exitedQuantity);
            day.unrealizedPnl = 0;
            day.completedAt = new Date().toISOString();
            await this.finalizeCompletedTrade(day);
            await this.log(day.tradeDate, 'info',
                `[VIRTUAL] Closed ${day.contract.symbol} at ₹${price.toFixed(2)} (${day.exitReason}); realized P&L ₹${day.realizedPnl.toFixed(2)}`);
            return;
        }

        if (!shoonya.isLoggedIn()) {
            this.state.lastError = 'Shoonya disconnected; live Crude orders remain broker-side and will be reconciled after reconnect';
            await this.logOnce(`${day.tradeDate}-exit-disconnected`, day.tradeDate, 'error', this.state.lastError);
            return;
        }
        const session = this.getSession(getIstDateKey(new Date()));
        const now = new Date();
        const nowMinutes = getIstMinutes(now);
        if (!session.isTradingDay
            || nowMinutes < timeToMinutes(session.openTime)
            || nowMinutes > timeToMinutes(session.closeTime)) {
            this.state.lastError = 'MCX is outside the configured trading session; the live exit remains pending for the next open session';
            await this.logOnce(`${day.tradeDate}-exit-outside-session`, day.tradeDate, 'error', this.state.lastError);
            return;
        }
        const orderbook = await shoonya.getOrderBookStrict();
        const protectiveOrders = day.exitOrders.filter(order => order.role === 'STOP_LOSS' || order.role === 'TARGET');
        const pendingEntry = day.entryOrder && day.entryOrder.filledQuantity < day.entryOrder.quantity
            ? [day.entryOrder]
            : [];
        if (!await this.cancelLiveOrders(day, orderbook, [...pendingEntry, ...protectiveOrders])) return;
        if (day.openQuantity <= 0) return;

        const squareOffOrders = day.exitOrders.filter(order => order.role === 'SQUARE_OFF');
        const latestSquareOff = squareOffOrders[squareOffOrders.length - 1];
        if (latestSquareOff && isCrudeOrderWorking(latestSquareOff)) {
            const row = latestSquareOff.orderId
                ? orderbook.find(item => String(item.norenordno || '') === latestSquareOff.orderId)
                : orderbook.find(item => String(item.remarks || '') === latestSquareOff.tag);
            if (!row || !latestSquareOff.orderId) {
                this.state.lastError = `Square-off order ${latestSquareOff.tag} is unresolved; resubmission is blocked`;
                await this.logOnce(`${day.tradeDate}-squareoff-unknown`, day.tradeDate, 'error', this.state.lastError);
                return;
            }
            const status = String(row.status || '').toUpperCase();
            if (['OPEN', 'PENDING', 'NEW', 'REPLACED'].includes(status)) {
                if (latestSquareOff.filledQuantity > 0) {
                    await this.cancelLiveOrders(day, orderbook, [latestSquareOff]);
                    return;
                }
                const side: 'B' | 'S' = day.direction === 'BUY' ? 'S' : 'B';
                const quote = await shoonya.getMarketableLimitPrice(
                    'MCX',
                    day.contract!.token,
                    side,
                    CRUDE_ENTRY_PRICE_OFFSET
                );
                const brokerPrice = Number(row.prc);
                if (!Number.isFinite(brokerPrice)
                    || Math.abs(brokerPrice - quote.price) >= quote.tickSize / 2
                    || latestSquareOff.quantity !== day.openQuantity) {
                    if (Date.now() - (latestSquareOff.lastModifyAt || 0) < BROKER_SYNC_INTERVAL_MS) return;
                    await shoonya.modifyOrder({
                        orderId: latestSquareOff.orderId,
                        exchange: 'MCX',
                        tradingSymbol: day.contract!.symbol,
                        quantity: day.openQuantity,
                        price: quote.price,
                        priceType: 'LMT'
                    });
                    latestSquareOff.price = quote.price;
                    latestSquareOff.quantity = day.openQuantity;
                    latestSquareOff.lastModifyAt = Date.now();
                    await this.persistDay('EXITING');
                    await this.log(day.tradeDate, 'info',
                        `Modified square-off LMT ${latestSquareOff.orderId} to ₹${quote.price.toFixed(2)} using fresh Shoonya LTP ₹${quote.ltp.toFixed(2)}`);
                }
                return;
            }
            if (status === 'COMPLETE' || status === 'COMPLETED') return;
            if (latestSquareOff.filledQuantity > 0) {
                const cancelled = await this.cancelLiveOrders(day, orderbook, [latestSquareOff]);
                if (!cancelled) return;
            }
        } else if (latestSquareOff && ['INTENT', 'UNKNOWN'].includes(latestSquareOff.status)
            && !latestSquareOff.orderId) {
            this.state.lastError = `Square-off acknowledgement for ${latestSquareOff.tag} is unresolved; duplicate placement is blocked`;
            return;
        }

        if (squareOffOrders.length >= 10) {
            this.state.lastError = 'Square-off limit order retry limit reached; broker position requires operator review';
            await this.logOnce(`${day.tradeDate}-squareoff-retry-limit`, day.tradeDate, 'error', this.state.lastError);
            return;
        }
        const side: 'B' | 'S' = day.direction === 'BUY' ? 'S' : 'B';
        const quote = await shoonya.getMarketableLimitPrice(
            'MCX',
            day.contract!.token,
            side,
            CRUDE_ENTRY_PRICE_OFFSET
        );
        const order: CrudeOrder = {
            tag: `${day.entryOrder!.tag}-X${squareOffOrders.length + 1}`,
            role: 'SQUARE_OFF',
            status: 'INTENT',
            quantity: day.openQuantity,
            filledQuantity: 0,
            averagePrice: 0,
            price: quote.price
        };
        day.exitOrders.push(order);
        day.exitRequested = true;
        await this.persistDay('EXITING');
        await this.submitLiveOrder(day, order, side, 'LMT');
    }

    private getExitLevelReason(day: CrudeDay, price: number): string | null {
        if (!day.direction) return null;
        if (day.direction === 'BUY') {
            if (price <= day.stopLoss) return 'STOP_LOSS';
            if (price >= day.target) return 'TARGET';
        } else {
            if (price >= day.stopLoss) return 'STOP_LOSS';
            if (price <= day.target) return 'TARGET';
        }
        return null;
    }

    private async activateCrudeBreakeven(day: CrudeDay, price: number): Promise<boolean> {
        if (day.status !== 'ACTIVE' || !day.contract || day.trailingActive || !day.direction || day.openQuantity <= 0
            || !isPositiveNumber(day.entryPrice) || !isPositiveNumber(day.initialStopLoss)
            || (day.entryOrder && day.entryOrder.filledQuantity < day.entryOrder.quantity)
            || !isPositiveNumber(price) || Date.now() - this.lastBreakevenAttemptAt < 5_000) {
            return false;
        }

        const highestSinceEntry = Math.max(day.trailingHigh || day.entryPrice, day.entryPrice, price);
        const lowestSinceEntry = Math.min(day.trailingLow || day.entryPrice, day.entryPrice, price);
        const levels = calculateCrudeTrailingLevels(
            day.direction,
            day.entryPrice,
            day.initialStopLoss,
            day.stopLoss,
            day.target,
            highestSinceEntry,
            lowestSinceEntry,
            null,
            false,
            CRUDE_TRAILING_BREAKEVEN_OFFSET,
            CRUDE_TRAILING_ATR_MULTIPLIER
        );
        if (!levels.trailingActive) return false;

        this.lastBreakevenAttemptAt = Date.now();
        const quote = await shoonya.getMarketableLimitPrice(
            'MCX',
            day.contract!.token,
            day.direction === 'BUY' ? 'S' : 'B',
            0
        );
        if (!isPositiveNumber(quote.tickSize)) {
            throw new Error('Shoonya returned an invalid tick size for Crude breakeven protection');
        }

        const stopLoss = roundCrudePriceToTick(levels.stopLoss, quote.tickSize);
        const favorableStopMove = day.direction === 'BUY'
            ? stopLoss - day.stopLoss
            : day.stopLoss - stopLoss;
        if (favorableStopMove < quote.tickSize / 2) return false;

        day.stopLoss = stopLoss;
        day.trailingActive = true;
        day.trailingActivatedAt = Date.now();
                if (day.mode === 'LIVE') day.protectiveOrdersNeedUpdate = true;
        const update: CrudeLevelSnapshot = {
            at: new Date(day.trailingActivatedAt).toISOString(),
            reason: 'Reached +1R; breakeven protection',
            stopLoss: day.stopLoss,
            target: day.target
        };
        day.levelHistory.push(update);
        await this.persistDay(day.status);
        await this.log(day.tradeDate, 'info',
            `Crude levels updated (${update.reason}): SL ₹${update.stopLoss.toFixed(2)}, target ₹${update.target.toFixed(2)}`);
        return true;
    }

    private async updateCrudeTrailing(day: CrudeDay): Promise<void> {
        const now = Date.now();
        if (day.status !== 'ACTIVE' || !day.contract || !day.direction || day.openQuantity <= 0
            || !isPositiveNumber(day.entryPrice) || !isPositiveNumber(day.initialStopLoss)
            || !day.entryTime || now - this.lastTrailingRefreshAt < CRUDE_TRAILING_REFRESH_INTERVAL_MS
            || (day.entryOrder && day.entryOrder.filledQuantity < day.entryOrder.quantity)) {
            return;
        }
        this.lastTrailingRefreshAt = now;

        const sessionStart = this.getSession(day.tradeDate).openTime;
        const candles = await shoonya.getTimePriceSeries(
            'MCX',
            day.contract.token,
            timeToEpochSeconds(day.tradeDate, sessionStart),
            String(Math.floor(now / 1000)),
            '5'
        ) as CrudeCandle[];
        const bars = getCompletedCrudeFiveMinuteCandles(candles, day.tradeDate, now);
        if (candles.length > 0 && bars.length === 0) {
            throw new Error('Shoonya returned no valid completed Crude 5-minute OHLC candles for trailing');
        }
        const entryTime = Date.parse(day.entryTime);
        if (!Number.isFinite(entryTime)) throw new Error('Crude trailing cannot parse the entry fill time');
        const firstFullBar = Math.ceil(entryTime / 300_000) * 300_000;
        const newBars = bars.filter(bar =>
            bar.time >= firstFullBar && bar.time > day.lastTrailingCandleEpoch
        );
        if (!newBars.length) return;

        const quote = await shoonya.getMarketableLimitPrice(
            'MCX',
            day.contract.token,
            day.direction === 'BUY' ? 'S' : 'B',
            0
        );
        if (!isPositiveNumber(quote.tickSize) || !isPositiveNumber(quote.ltp)) {
            throw new Error('Shoonya returned an invalid tick size or price for Crude trailing');
        }
        if (day.status !== 'ACTIVE' || day.openQuantity <= 0) return;
        day.currentPrice = quote.ltp;
        day.lastPriceAt = new Date().toISOString();
        day.priceSource = 'REST';

        const updates: CrudeLevelSnapshot[] = [];
        const indexByTime = new Map(bars.map((bar, index) => [bar.time, index]));
        day.trailingHigh = isPositiveNumber(day.trailingHigh) ? day.trailingHigh : day.entryPrice;
        day.trailingLow = isPositiveNumber(day.trailingLow) ? day.trailingLow : day.entryPrice;

        for (const bar of newBars) {
            const index = indexByTime.get(bar.time);
            if (index === undefined) continue;
            day.trailingHigh = Math.max(day.trailingHigh, bar.high);
            day.trailingLow = Math.min(day.trailingLow, bar.low);
            const atrValue = calculateCrudeAtr(bars, index, CRUDE_TRAILING_ATR_PERIOD);
            const atr = atrValue !== null && atrValue > 0 ? atrValue : null;
            const previousTrailingActive = day.trailingActive;
            const atrForStop = previousTrailingActive
                && bar.time + 5 * 60_000 > day.trailingActivatedAt
                ? atr
                : null;
            const levels = calculateCrudeTrailingLevels(
                day.direction,
                day.entryPrice,
                day.initialStopLoss,
                day.stopLoss,
                day.target,
                day.trailingHigh,
                day.trailingLow,
                atrForStop,
                day.trailingActive,
                CRUDE_TRAILING_BREAKEVEN_OFFSET,
                CRUDE_TRAILING_ATR_MULTIPLIER
            );
            day.trailingActive = levels.trailingActive;
            if (!previousTrailingActive && levels.trailingActive) {
                day.trailingActivatedAt = bar.time + 5 * 60_000;
            }

            const nextStopLoss = roundCrudePriceToTick(levels.stopLoss, quote.tickSize);
            const favorableStopMove = day.direction === 'BUY'
                ? nextStopLoss - day.stopLoss
                : day.stopLoss - nextStopLoss;
            if (favorableStopMove >= quote.tickSize / 2) {
                day.stopLoss = nextStopLoss;
                if (atrForStop !== null) {
                    day.target = extendCrudeTargetAfterAtrStop(day.direction, day.target);
                }
                if (day.mode === 'LIVE') day.protectiveOrdersNeedUpdate = true;
                const reason = atrForStop !== null
                    ? `2× ATR trailing update; target extended ${CRUDE_ATR_TARGET_EXTENSION_POINTS} points`
                    : 'Reached +1R; breakeven protection';
                const update = {
                    at: new Date(bar.time + 5 * 60_000).toISOString(),
                    reason,
                    stopLoss: day.stopLoss,
                    target: day.target
                };
                day.levelHistory.push(update);
                updates.push(update);
            }
            day.lastTrailingCandleEpoch = bar.time;
        }

        if (newBars.length) {
            await this.persistDay(day.status);
            for (const update of updates) {
                await this.log(day.tradeDate, 'info',
                    `Crude levels updated (${update.reason}): SL ₹${update.stopLoss.toFixed(2)}, target ₹${update.target.toFixed(2)}`);
            }
        }
    }

    private handleBackgroundError(context: string, error: unknown): void {
        const message = error instanceof Error ? error.message : String(error);
        this.state.lastError = `${context}: ${message}`;
        console.error(`[Crude Breakout] ${context}:`, error);
        void this.log(this.state.day?.tradeDate || null, 'error', this.state.lastError);
        this.emitState();
    }

    private setLevels(day: CrudeDay, entryPrice: number): void {
        const levels = calculateCrudeLevels(
            day.direction!,
            entryPrice,
            day.reference!,
            this.state.config.TARGET_MULTIPLIER
        );
        const hadLevels = isPositiveNumber(day.initialStopLoss) && isPositiveNumber(day.initialTarget);
        day.entryPrice = entryPrice;
        if (!day.entryTime) day.entryTime = new Date().toISOString();
        if (!day.levelHistory) day.levelHistory = [];
        if (!hadLevels) {
            day.initialStopLoss = levels.stopLoss;
            day.initialTarget = levels.target;
            day.stopLoss = levels.stopLoss;
            day.target = levels.target;
            day.trailingActive = false;
            day.trailingHigh = entryPrice;
            day.trailingLow = entryPrice;
            day.levelHistory.push({
                at: day.entryTime,
                reason: 'Initial levels',
                stopLoss: levels.stopLoss,
                target: levels.target
            });
        } else if (!day.trailingActive
            && (day.stopLoss !== levels.stopLoss || day.target !== levels.target)) {
            day.stopLoss = levels.stopLoss;
            day.target = levels.target;
            day.levelHistory.push({
                at: new Date().toISOString(),
                reason: 'Entry fill average updated',
                stopLoss: levels.stopLoss,
                target: levels.target
            });
        }
    }

    private updatePnl(day: CrudeDay): void {
        if (!day.direction || !day.entryPrice) return;
        day.realizedPnl = day.exitedQuantity > 0 && day.exitPrice > 0
            ? calculateCrudePnl(day.direction, day.entryPrice, day.exitPrice, day.exitedQuantity)
            : 0;
        day.unrealizedPnl = day.openQuantity > 0
            ? calculateCrudePnl(day.direction, day.entryPrice, day.currentPrice, day.openQuantity)
            : 0;
    }

    private inferExitReason(day: CrudeDay, price: number): string {
        if (day.direction === 'BUY') {
            if (price <= day.stopLoss) return 'STOP_LOSS';
            if (price >= day.target) return 'TARGET';
        } else {
            if (price >= day.stopLoss) return 'STOP_LOSS';
            if (price <= day.target) return 'TARGET';
        }
        return day.exitReason || 'BROKER_BRACKET_EXIT';
    }

    private syncCurrentTrade(day: CrudeDay): void {
        if (!day.currentTradeId || !day.direction) return;
        const trade: CrudeTradeRecord = {
            tradeId: day.currentTradeId,
            direction: day.direction,
            status: day.status,
            mode: day.mode,
            instrument: day.instrument,
            symbol: day.contract?.symbol || day.instrument,
            triggerPrice: day.triggerPrice,
            estimatedRisk: day.estimatedRisk,
            requestedQuantity: day.requestedQuantity,
            entryPrice: day.entryPrice,
            stopLoss: day.stopLoss,
            target: day.target,
            initialStopLoss: day.initialStopLoss,
            initialTarget: day.initialTarget,
            entryTime: day.entryTime,
            levelHistory: [...day.levelHistory],
            exitPrice: day.exitPrice,
            exitReason: day.exitReason,
            realizedPnl: day.realizedPnl,
            unrealizedPnl: day.unrealizedPnl,
            createdAt: day.createdAt,
            completedAt: day.completedAt,
            error: day.error
        };
        const existingIndex = day.trades.findIndex(item => item.tradeId === trade.tradeId);
        if (existingIndex === -1) {
            day.trades.push(trade);
        } else {
            day.trades[existingIndex] = trade;
        }
    }

    private async persistDay(status: DayStatus): Promise<void> {
        const day = this.state.day;
        if (!day) throw new Error('Cannot persist missing Crude day state');
        day.status = status;
        day.tradeInitiated = day.tradeInitiated || day.buyTradeInitiated || day.sellTradeInitiated;
        this.syncCurrentTrade(day);
        await db.updateCrudeBreakoutDay(day.tradeDate, status, day.tradeInitiated, day);
        this.state.status = status;
        this.state.updatedAt = new Date().toISOString();
        this.emitState();
    }

    private async logOnce(key: string, tradeDate: string | null, level: string, message: string): Promise<void> {
        if (this.loggedEvents.has(key)) return;
        this.loggedEvents.add(key);
        await this.log(tradeDate, level, message);
    }

    private async log(tradeDate: string | null, level: string, message: string): Promise<void> {
        try {
            await db.addCrudeBreakoutLog(tradeDate, level, message);
        } catch (error) {
            console.error('[Crude Breakout] Failed to persist log:', error);
        }
        socketService.emit('crude_breakout_log', {
            tradeDate,
            level,
            message,
            createdAt: new Date().toISOString()
        });
    }

    private emitState(): void {
        this.state.updatedAt = new Date().toISOString();
        socketService.emit('crude_breakout_state', this.getState());
    }
}

export const crudeOilBreakoutEngine = new CrudeOilBreakoutEngine();
