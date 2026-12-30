import { randomUUID } from 'node:crypto';
import { socketService } from './socket.service';
import { shoonya } from './shoonya.service';
import { db } from './supabase.service';
import { getCrudeMarginValues } from './crude.oil.breakout.margin';
import { summarizeTradeBookFills, type TradeBookFill } from './tradebook.reconcile';
import {
    calculateCrudeAtr,
    calculateCrudeLevels,
    calculateCrudeTrailingLevels,
    extendCrudeTargetAfterAtrStop,
    CRUDE_ATR_TARGET_EXTENSION_POINTS,
    calculateReferenceCandle,
    calculateReferencePreview,
    CRUDE_BREAKOUT_BUFFER,
    CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME,
    getCrudeBreakoutConfirmation,
    getCompletedCrudeFiveMinuteCandles,
    getContractExpiry,
    getCrudeBreakoutTriggerPrice,
    getIstDateKey,
    getIstMinutes,
    getBreakoutDirection,
    isSquareOffTime,
    isCrudeBreakoutEntryWindowOpen,
    selectCrudeContract,
    type BreakoutDirection,
    type CrudeCandle,
    type CrudeContract,
    type CrudeInstrument
} from './crude.oil.breakout.strategy';
import {
    getCrudeOptionExitReason,
    selectCrudeOptionSeedContract,
    selectCrudeOptionContract,
    type CrudeOptionContract,
    type CrudeOptionType
} from './crude.oil.options.strategy';
import { getErrorMessage } from '../utils/error-message';

type ExecutionMode = 'VIRTUAL' | 'LIVE';
type DayStatus = 'WAITING_FOR_REFERENCE' | 'READY' | 'ENTERING' | 'ACTIVE' | 'EXITING' | 'DISABLED'
    | 'COMPLETE' | 'NO_TRADE' | 'REJECTED' | 'SETUP_REQUIRED';
type BrokerOrderStatus = 'INTENT' | 'UNKNOWN' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED' | 'COMPLETE';

export interface CrudeOptionsBreakoutConfig {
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

interface OptionOrder {
    tag: string;
    orderId?: string;
    status: BrokerOrderStatus;
    cancelRequestedAt?: number;
    quantity: number;
    filledQuantity: number;
    averagePrice: number;
    price: number;
}

interface FutureLeg {
    token: string;
    symbol: string;
    expiry: string;
    lotSize: number;
}

interface OptionLeg {
    token: string;
    symbol: string;
    expiry: string;
    strike: number;
    type: CrudeOptionType;
    lotSize: number;
}

interface CrudeOptionsTrade {
    tradeId: string;
    mode: ExecutionMode;
    instrument: CrudeInstrument;
    direction: BreakoutDirection;
    optionType: CrudeOptionType;
    futureContract: FutureLeg;
    optionContract: OptionLeg;
    status: 'ENTERING' | 'ACTIVE' | 'EXITING' | 'COMPLETE' | 'REJECTED';
    triggerPrice: number;
    underlyingEntryPrice: number;
    underlyingPrice: number;
    underlyingStopLoss: number;
    initialUnderlyingStopLoss: number;
    underlyingTarget: number;
    underlyingHigh: number;
    underlyingLow: number;
    trailingActive: boolean;
    trailingActivatedAt: number;
    lastTrailingCandleEpoch: number;
    entryPrice: number;
    optionPrice: number;
    requestedQuantity: number;
    openedQuantity: number;
    exitedQuantity: number;
    openQuantity: number;
    realizedPnl: number;
    unrealizedPnl: number;
    entryTime: string;
    exitTime: string | null;
    exitReason: string;
    error: string | null;
    entryOrder: OptionOrder;
    exitOrder: OptionOrder | null;
}

interface CrudeOptionsDay {
    tradeDate: string;
    status: DayStatus;
    tradeInitiated: boolean;
    callTradeInitiated: boolean;
    putTradeInitiated: boolean;
    instrument: CrudeInstrument;
    futureContract: FutureLeg | null;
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
    currentPrice: number;
    previousPrice: number | null;
    lastPriceAt: string;
    activeTrade: CrudeOptionsTrade | null;
    trades: CrudeOptionsTrade[];
    breakoutStatus: string;
}

interface EngineState {
    enabled: boolean;
    status: string;
    config: CrudeOptionsBreakoutConfig;
    tradeDate: string;
    day: CrudeOptionsDay | null;
    lastError: string | null;
    updatedAt: string;
}

interface CrudeSession {
    isTradingDay: boolean;
    openTime: string;
    closeTime: string;
    squareOffTime: string;
}

const DEFAULT_CONFIG: CrudeOptionsBreakoutConfig = {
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

const ENGINE_INTERVAL_MS = 5_000;
const BROKER_SYNC_INTERVAL_MS = 10_000;
const CONTRACT_RETRY_INTERVAL_MS = 30_000;
const REFERENCE_RETRY_INTERVAL_MS = 30_000;
const TRAILING_REFRESH_INTERVAL_MS = 30_000;
const ENTRY_PRICE_OFFSET = 1;
const EXIT_PRICE_OFFSET = 1;
const STOP_LIMIT_OFFSET = 1;
const TRAILING_BREAKEVEN_OFFSET = 2;
const TRAILING_ATR_PERIOD = 14;
const TRAILING_ATR_MULTIPLIER = 2;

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
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(date);
    return !['Sat', 'Sun'].includes(weekday);
}

function isWorkingOrder(order: OptionOrder | null): boolean {
    return Boolean(order && ['INTENT', 'UNKNOWN', 'ACCEPTED'].includes(order.status));
}

function brokerOrderStatus(status: unknown): BrokerOrderStatus | null {
    const value = String(status || '').toUpperCase();
    if (value === 'COMPLETE' || value === 'COMPLETED') return 'COMPLETE';
    if (value.startsWith('REJ')) return 'REJECTED';
    if (['CANCELLED', 'CANCELED'].includes(value)) return 'CANCELLED';
    if (['OPEN', 'PENDING', 'TRIGGER_PENDING', 'PARTIAL', 'PARTIALLY_FILLED'].includes(value)) return 'ACCEPTED';
    return null;
}

function createEmptyDay(tradeDate: string, instrument: CrudeInstrument): CrudeOptionsDay {
    return {
        tradeDate,
        status: 'WAITING_FOR_REFERENCE',
        tradeInitiated: false,
        callTradeInitiated: false,
        putTradeInitiated: false,
        instrument,
        futureContract: null,
        reference: null,
        referencePreview: null,
        pendingBreakout: null,
        confirmationCandle: null,
        currentPrice: 0,
        previousPrice: null,
        lastPriceAt: '',
        activeTrade: null,
        trades: [],
        breakoutStatus: 'Waiting for the 17:00–18:00 IST reference candle'
    };
}

function restoreDay(
    data: CrudeOptionsDay,
    tradeDate: string,
    status: DayStatus,
    tradeInitiated: boolean,
    callTradeInitiated: boolean,
    putTradeInitiated: boolean
): CrudeOptionsDay {
    const activeTrade = data.activeTrade || null;
    const trades = Array.isArray(data.trades) ? [...data.trades] : [];
    if (activeTrade) {
        const activeTradeIndex = trades.findIndex(trade => trade.tradeId === activeTrade.tradeId);
        if (activeTradeIndex >= 0) trades[activeTradeIndex] = activeTrade;
        else trades.push(activeTrade);
    }

    return {
        ...data,
        tradeDate,
        status,
        tradeInitiated,
        callTradeInitiated,
        putTradeInitiated,
        futureContract: data.futureContract || null,
        reference: data.reference || null,
        referencePreview: data.referencePreview || null,
        pendingBreakout: data.pendingBreakout
            && (data.pendingBreakout.direction === 'BUY' || data.pendingBreakout.direction === 'SELL')
            && Number.isFinite(data.pendingBreakout.candleStartTime)
            && Number.isFinite(data.pendingBreakout.triggerPrice)
            ? data.pendingBreakout
            : null,
        confirmationCandle: data.confirmationCandle || null,
        previousPrice: Number.isFinite(data.previousPrice) ? data.previousPrice : null,
        activeTrade,
        trades
    };
}

class CrudeOilOptionsBreakoutEngine {
    private state: EngineState = {
        enabled: false,
        status: 'DISABLED',
        config: { ...DEFAULT_CONFIG },
        tradeDate: getIstDateKey(new Date()),
        day: null,
        lastError: null,
        updatedAt: new Date().toISOString()
    };
    private timer: NodeJS.Timeout | null = null;
    private isTicking = false;
    private isEntering = false;
    private listenerRegistered = false;
    private readonly subscribedTokens = new Set<string>();
    private lastBrokerSyncAt = 0;
    private lastTrailingRefreshAt = 0;
    private lastContractAttemptAt = 0;
    private lastReferenceAttemptAt = 0;
    private lastReferencePreviewAt = 0;
    private lastBreakoutConfirmationAttemptAt = 0;
    private isConfirmingBreakout = false;
    private lastErrorLogged = '';
    private readonly processingTrades = new Set<string>();

    async resume(): Promise<void> {
        try {
            const saved = await db.getCrudeOptionsBreakoutConfig();
            if (saved) {
                this.state.config = this.validateConfig({
                    ...DEFAULT_CONFIG,
                    ...(saved.config as Partial<CrudeOptionsBreakoutConfig>)
                });
                this.state.enabled = saved.enabled;
            }
            const active = await db.getActiveCrudeOptionsBreakoutDay();
            if (active) {
                this.state.day = restoreDay(
                    active.data as CrudeOptionsDay,
                    active.trade_date,
                    active.status as DayStatus,
                    active.trade_initiated,
                    active.call_trade_initiated,
                    active.put_trade_initiated
                );
                this.state.status = active.status;
                this.subscribeDayContracts(this.state.day);
            } else {
                this.state.status = this.state.enabled ? 'ARMED' : 'DISABLED';
            }
            this.startMarketDataListener();
            this.timer = setInterval(() => {
                void this.tick().catch(error => this.handleError('Engine cycle failed', error));
            }, ENGINE_INTERVAL_MS);
            this.timer.unref();
            await this.tick();
        } catch (error) {
            const message = getErrorMessage(error);
            this.state.enabled = false;
            this.state.status = 'SETUP_REQUIRED';
            this.state.lastError = message;
            this.emitState();
            console.error('[Crude Options] Startup failed; apply the strategy database migration before enabling it:', error);
        }
    }

    getState(): EngineState {
        return JSON.parse(JSON.stringify(this.state)) as EngineState;
    }

    async getLogs() {
        return db.getCrudeOptionsBreakoutLogs();
    }

    async getHistory() {
        return db.getCrudeOptionsBreakoutDays(100);
    }

    async updateConfig(input: Partial<CrudeOptionsBreakoutConfig>): Promise<EngineState> {
        if (this.state.day && (this.state.day.reference
            || ['ENTERING', 'ACTIVE', 'EXITING'].includes(this.state.day.status))) {
            throw new Error('Crude Options settings are locked after the reference candle is set or a trade is active');
        }
        if (input.MODE === 'LIVE' && !shoonya.isLoggedIn()) {
            throw new Error('Shoonya is not connected. Log in before switching Crude Options to LIVE mode.');
        }
        this.state.config = this.validateConfig({ ...this.state.config, ...input });
        await db.saveCrudeOptionsBreakoutConfig(this.state.enabled, this.state.config);
        this.state.lastError = null;
        await this.log(null, 'info', `Settings saved: ${JSON.stringify(this.state.config)}`);
        this.emitState();
        return this.getState();
    }

    async enable(): Promise<EngineState> {
        if (!shoonya.isLoggedIn()) {
            throw new Error('Shoonya is not connected. Log in to retrieve MCX market data before starting Crude Options.');
        }
        await db.saveCrudeOptionsBreakoutConfig(true, this.state.config);
        this.state.enabled = true;
        this.state.lastError = null;
        if (!this.state.day || !['ENTERING', 'ACTIVE', 'EXITING'].includes(this.state.day.status)) {
            this.state.status = 'ARMED';
        }
        this.startMarketDataListener();
        await shoonya.ensureMarketWebSocket();
        await this.log(null, 'info', this.state.config.MODE === 'VIRTUAL'
            ? 'Crude Options started in VIRTUAL mode; no broker orders will be submitted'
            : 'Crude Options armed in LIVE mode; options orders may be submitted after checks pass');
        this.emitState();
        void this.tick();
        return this.getState();
    }

    async disable(): Promise<EngineState> {
        await db.saveCrudeOptionsBreakoutConfig(false, this.state.config);
        this.state.enabled = false;
        await shoonya.ensureMarketWebSocket();
        if (!this.state.day || !['ENTERING', 'ACTIVE', 'EXITING'].includes(this.state.day.status)) {
            this.state.status = 'DISABLED';
        }
        await this.log(this.state.day?.tradeDate || null, 'warning',
            'New Crude Options entries disabled; open positions remain under underlying stop/target and square-off monitoring');
        this.emitState();
        return this.getState();
    }

    async manualExit(): Promise<EngineState> {
        const trade = this.state.day?.activeTrade;
        if (!trade || trade.openQuantity <= 0) throw new Error('There is no open Crude Options position to exit');
        if (this.isTicking || this.isEntering) throw new Error('Crude Options is processing; retry the exit shortly');
        trade.exitReason = 'MANUAL_EXIT';
        await this.requestExit(trade);
        return this.getState();
    }

    private validateConfig(config: CrudeOptionsBreakoutConfig): CrudeOptionsBreakoutConfig {
        if (config.MODE !== 'VIRTUAL' && config.MODE !== 'LIVE') throw new Error('MODE must be VIRTUAL or LIVE');
        if (!['CRUDEOIL', 'CRUDEOILM'].includes(config.INSTRUMENT)) {
            throw new Error('INSTRUMENT must be CRUDEOIL or CRUDEOILM');
        }
        if (!Number.isInteger(config.LOTS) || config.LOTS < 1) throw new Error('LOTS must be a positive whole number');
        if (!Number.isFinite(config.TARGET_MULTIPLIER) || config.TARGET_MULTIPLIER <= 0) {
            throw new Error('TARGET_MULTIPLIER must be a positive finite number');
        }
        for (const [name, time] of Object.entries({
            ENTRY_START_TIME: config.ENTRY_START_TIME,
            SESSION_OPEN_TIME: config.SESSION_OPEN_TIME,
            SESSION_CLOSE_TIME: config.SESSION_CLOSE_TIME,
            SQUARE_OFF_TIME: config.SQUARE_OFF_TIME
        })) {
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error(`${name} must use HH:MM format`);
        }
        if (config.ENTRY_START_TIME < '18:00') throw new Error('ENTRY_START_TIME cannot precede the 18:00 reference candle close');
        if (config.ENTRY_START_TIME >= CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME) {
            throw new Error(`ENTRY_START_TIME must be before ${CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME} IST`);
        }
        if (timeToMinutes(config.SESSION_OPEN_TIME) >= 17 * 60
            || timeToMinutes(config.SESSION_CLOSE_TIME) < timeToMinutes(config.SQUARE_OFF_TIME)
            || timeToMinutes(config.SQUARE_OFF_TIME) < timeToMinutes(config.ENTRY_START_TIME)) {
            throw new Error('Session, entry and square-off times are inconsistent');
        }
        if (!config.SESSION_OVERRIDES || typeof config.SESSION_OVERRIDES !== 'object'
            || Array.isArray(config.SESSION_OVERRIDES)) {
            throw new Error('SESSION_OVERRIDES must be an object keyed by YYYY-MM-DD');
        }
        for (const [date, session] of Object.entries(config.SESSION_OVERRIDES)) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof session.isTradingDay !== 'boolean'
                || !/^([01]\d|2[0-3]):[0-5]\d$/.test(session.openTime)
                || !/^([01]\d|2[0-3]):[0-5]\d$/.test(session.closeTime)
                || (session.squareOffTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(session.squareOffTime))) {
                throw new Error(`Invalid MCX session override for ${date}`);
            }
        }
        return { ...config };
    }

    private getSession(date: string): CrudeSession {
        const override = this.state.config.SESSION_OVERRIDES[date];
        return {
            isTradingDay: override?.isTradingDay ?? isTradingWeekday(new Date(`${date}T12:00:00+05:30`)),
            openTime: override?.openTime || this.state.config.SESSION_OPEN_TIME,
            closeTime: override?.closeTime || this.state.config.SESSION_CLOSE_TIME,
            squareOffTime: override?.squareOffTime || this.state.config.SQUARE_OFF_TIME
        };
    }

    private async tick(): Promise<void> {
        if (this.isTicking) return;
        this.isTicking = true;
        try {
            const tradeDate = this.state.day?.activeTrade
                ? this.state.day.tradeDate
                : getIstDateKey(new Date());
            this.state.tradeDate = tradeDate;
            await this.ensureDay(tradeDate);
            const day = this.state.day!;
            if (!shoonya.isLoggedIn()) {
                this.state.status = this.state.enabled ? 'WAITING_FOR_SESSION' : 'DISABLED';
                this.state.lastError = this.state.enabled
                    ? 'Shoonya session is unavailable; log in to resume Crude Options market data'
                    : null;
                return;
            }
            if (this.state.lastError === 'Shoonya session is unavailable; log in to resume Crude Options market data') {
                this.state.lastError = null;
            }
            const session = this.getSession(tradeDate);
            if (!session.isTradingDay) {
                if (day.status !== 'NO_TRADE') await this.persistDay('NO_TRADE');
                this.state.status = this.state.enabled ? 'NO_TRADE' : 'DISABLED';
                return;
            }
            if (!await this.ensureFutureContract(day)) return;
            const nowMinutes = getIstMinutes(new Date());
            if (day.activeTrade) {
                if (getIstDateKey(new Date()) !== day.tradeDate) {
                    day.activeTrade.exitReason ||= 'OVERNIGHT_RECOVERY';
                }
                try {
                    const futureQuote: any = await shoonya.getQuotes('MCX', day.activeTrade.futureContract.token);
                    const futurePrice = Number(futureQuote?.lp);
                    if (futureQuote?.stat !== 'Ok' || !isPositiveNumber(futurePrice)) {
                        throw new Error('Fresh crude futures quote unavailable while managing the open option');
                    }
                    this.updateUnderlyingPrice(day, futurePrice, 'REST');
                } catch (error) {
                    this.state.lastError = getErrorMessage(error);
                }
                try {
                    const optionQuote: any = await shoonya.getQuotes('MCX', day.activeTrade.optionContract.token);
                    const optionPrice = Number(optionQuote?.lp);
                    if (optionQuote?.stat !== 'Ok' || !isPositiveNumber(optionPrice)) {
                        throw new Error('Fresh MCX option quote unavailable while managing the open position');
                    }
                    day.activeTrade.optionPrice = optionPrice;
                } catch (error) {
                    this.state.lastError = getErrorMessage(error);
                }
                await this.processTrade(day, day.activeTrade);
                return;
            }
            if (!day.reference && nowMinutes >= 17 * 60 && nowMinutes < 18 * 60) {
                day.breakoutStatus = 'Building 17:00–18:00 IST reference; market price feed active';
                await this.refreshReferencePreview(day);
            } else if (!day.reference && nowMinutes >= 18 * 60 && nowMinutes < 18 * 60 + 1) {
                day.breakoutStatus = 'Confirming the completed 17:00–18:00 IST candle';
            }
            if (!day.reference && nowMinutes >= 18 * 60 + 1
                && Date.now() - this.lastReferenceAttemptAt >= REFERENCE_RETRY_INTERVAL_MS) {
                this.lastReferenceAttemptAt = Date.now();
                await this.prepareReference(day);
            }
            if (!this.state.enabled) {
                this.state.status = 'DISABLED';
                return;
            }
            if (!day.reference) {
                day.status = 'WAITING_FOR_REFERENCE';
                this.state.status = day.status;
                return;
            }
            if (['NO_TRADE', 'COMPLETE'].includes(day.status)) {
                this.state.status = day.status;
                return;
            }
            if (isSquareOffTime(nowMinutes, session.squareOffTime)) {
                day.pendingBreakout = null;
                day.status = day.tradeInitiated ? 'COMPLETE' : 'NO_TRADE';
                day.breakoutStatus = 'Square-off reached; no further entry is available';
                this.state.status = day.status;
                await this.persistDay(day.status);
                return;
            }
            if (nowMinutes >= timeToMinutes(CRUDE_BREAKOUT_ENTRY_CUTOFF_TIME)) {
                day.pendingBreakout = null;
                day.status = day.tradeInitiated ? 'COMPLETE' : 'NO_TRADE';
                day.breakoutStatus = day.tradeInitiated
                    ? 'Entry cutoff 21:00 IST; open positions remain managed until square-off'
                    : 'No confirmed breakout before the 21:00 IST entry cutoff';
                this.state.status = day.status;
                await this.persistDay(day.status);
                return;
            }
            if (nowMinutes < timeToMinutes(this.state.config.ENTRY_START_TIME)) return;
            const quote: any = await shoonya.getQuotes('MCX', day.futureContract!.token);
            const price = Number(quote?.lp);
            if (quote?.stat !== 'Ok' || !isPositiveNumber(price)) {
                throw new Error(`Fresh Shoonya crude futures quote unavailable for ${day.futureContract!.symbol}`);
            }
            this.updateUnderlyingPrice(day, price, 'REST');
            await this.confirmPendingBreakout(day);
        } catch (error) {
            const message = getErrorMessage(error);
            this.state.lastError = message;
            if (message !== this.lastErrorLogged) {
                this.lastErrorLogged = message;
                await this.log(this.state.day?.tradeDate || null, 'error', message);
            }
            console.error('[Crude Options] Engine cycle failed:', error);
        } finally {
            this.state.updatedAt = new Date().toISOString();
            this.emitState();
            this.isTicking = false;
        }
    }

    private async ensureDay(tradeDate: string): Promise<void> {
        if (this.state.day?.tradeDate === tradeDate) return;
        const existing = await db.getCrudeOptionsBreakoutDay(tradeDate);
        if (existing) {
            this.state.day = restoreDay(
                existing.data as CrudeOptionsDay,
                existing.trade_date,
                existing.status as DayStatus,
                existing.trade_initiated,
                existing.call_trade_initiated,
                existing.put_trade_initiated
            );
        } else {
            const initial = createEmptyDay(tradeDate, this.state.config.INSTRUMENT);
            const created = await db.createCrudeOptionsBreakoutDay(tradeDate, initial.status, initial);
            if (created) this.state.day = initial;
            else {
                const raced = await db.getCrudeOptionsBreakoutDay(tradeDate);
                if (!raced) throw new Error(`Could not load Crude Options day ${tradeDate}`);
                this.state.day = restoreDay(
                    raced.data as CrudeOptionsDay,
                    raced.trade_date,
                    raced.status as DayStatus,
                    raced.trade_initiated,
                    raced.call_trade_initiated,
                    raced.put_trade_initiated
                );
            }
        }
        this.subscribeDayContracts(this.state.day!);
        this.emitState();
    }

    private async ensureFutureContract(day: CrudeOptionsDay): Promise<boolean> {
        if (day.futureContract && day.instrument === this.state.config.INSTRUMENT) {
            this.subscribeDayContracts(day);
            return true;
        }
        if (Date.now() - this.lastContractAttemptAt < CONTRACT_RETRY_INTERVAL_MS) return false;
        this.lastContractAttemptAt = Date.now();
        const searchResults = await shoonya.searchScrip('MCX', `${this.state.config.INSTRUMENT} FUT`);
        let contracts = Array.isArray(searchResults) ? searchResults as CrudeContract[] : [];
        if (contracts.length === 0) {
            const fallbackResults = await shoonya.searchScrip('MCX', this.state.config.INSTRUMENT);
            contracts = Array.isArray(fallbackResults) ? fallbackResults as CrudeContract[] : [];
        }
        const selected = selectCrudeContract(contracts, this.state.config.INSTRUMENT, day.tradeDate);
        const token = String(selected.token);
        const quote: any = await shoonya.getQuotes('MCX', token);
        const expiry = getContractExpiry(selected);
        if (quote?.stat !== 'Ok' || !isPositiveNumber(Number(quote?.lp)) || !expiry) {
            throw new Error(`Shoonya could not verify active ${this.state.config.INSTRUMENT} future ${selected.tsym}`);
        }
        day.futureContract = {
            token,
            symbol: String(selected.tsym),
            expiry,
            lotSize: Number(quote.ls || selected.ls) || 0
        };
        if (!Number.isInteger(day.futureContract.lotSize) || day.futureContract.lotSize <= 0) {
            throw new Error(`Shoonya returned an invalid lot size for ${selected.tsym}`);
        }
        day.instrument = this.state.config.INSTRUMENT;
        day.currentPrice = Number(quote.lp);
        day.previousPrice = day.currentPrice;
        day.lastPriceAt = new Date().toISOString();
        this.subscribeDayContracts(day);
        await this.persistDay(day.status);
        await this.log(day.tradeDate, 'info', `Monitoring ${selected.tsym}; linked options will use the same futures month`);
        return true;
    }

    private async prepareReference(day: CrudeOptionsDay): Promise<void> {
        if (!day.futureContract) return;
        const start = timeToEpochSeconds(day.tradeDate, '17:00');
        const end = timeToEpochSeconds(day.tradeDate, '18:00');
        const candles = await shoonya.getTimePriceSeries(
            'MCX',
            day.futureContract.token,
            start,
            end,
            '60'
        ) as CrudeCandle[];
        let reference: { high: number; low: number; range: number };
        try {
            reference = calculateReferenceCandle(candles, day.tradeDate);
        } catch (error) {
            if (!(error instanceof Error) || !error.message.includes('reference candle is unavailable')) {
                throw error;
            }
            const minuteCandles = await shoonya.getTimePriceSeries(
                'MCX',
                day.futureContract.token,
                start,
                String(Math.floor(Date.now() / 1000)),
                '1'
            ) as CrudeCandle[];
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
        day.breakoutStatus = 'Monitoring crude futures for a high/low breakout';
        this.state.status = day.status;
        await this.persistDay(day.status);
        await this.log(day.tradeDate,
            'info',
            `Underlying reference set from ${day.futureContract.symbol}: high ${reference.high}, low ${reference.low}, range ${reference.range}`);
    }

    private async refreshReferencePreview(day: CrudeOptionsDay): Promise<void> {
        if (!day.futureContract || Date.now() - this.lastReferencePreviewAt < 30_000) return;
        this.lastReferencePreviewAt = Date.now();
        const candles = await shoonya.getTimePriceSeries(
            'MCX',
            day.futureContract.token,
            timeToEpochSeconds(day.tradeDate, '17:00'),
            String(Math.floor(Date.now() / 1000)),
            '1'
        ) as CrudeCandle[];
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
    }

    private updateUnderlyingPrice(day: CrudeOptionsDay, price: number, source: 'REST' | 'WEBSOCKET'): void {
        const previous = day.previousPrice;
        day.currentPrice = price;
        day.previousPrice = price;
        day.lastPriceAt = new Date().toISOString();
        const trade = day.activeTrade;
        const nowMinutes = getIstMinutes(new Date());
        if (trade) {
            trade.underlyingPrice = price;
            trade.underlyingHigh = Math.max(trade.underlyingHigh, price);
            trade.underlyingLow = Math.min(trade.underlyingLow, price);
            const reason = getCrudeOptionExitReason(
                trade.direction,
                price,
                trade.underlyingStopLoss,
                trade.underlyingTarget
            );
            if (reason && trade.status === 'ACTIVE') {
                trade.exitReason = reason;
                void this.requestExit(trade).catch(error => this.handleError('Underlying-triggered option exit failed', error));
            }
        } else if (this.state.enabled && day.reference && day.status === 'READY'
            && isCrudeBreakoutEntryWindowOpen(
                nowMinutes,
                timeToMinutes(this.state.config.ENTRY_START_TIME)
            )
            && !isSquareOffTime(
                nowMinutes,
                this.getSession(day.tradeDate).squareOffTime || this.state.config.SQUARE_OFF_TIME
            )) {
            const direction = getBreakoutDirection(
                previous,
                price,
                day.reference.high,
                day.reference.low,
                CRUDE_BREAKOUT_BUFFER
            );
            if (direction) {
                const sideUsed = direction === 'BUY' ? day.callTradeInitiated : day.putTradeInitiated;
                if (!sideUsed && !day.pendingBreakout && !this.isConfirmingBreakout) {
                    const triggerPrice = getCrudeBreakoutTriggerPrice(
                        direction,
                        day.reference.high,
                        day.reference.low,
                        CRUDE_BREAKOUT_BUFFER
                    );
                    day.pendingBreakout = {
                        direction,
                        candleStartTime: Math.floor(Date.now() / 300_000) * 300_000,
                        triggerPrice
                    };
                    day.breakoutStatus = `${direction === 'BUY' ? 'CALL' : 'PUT'} breakout crossed; waiting for the 5-minute candle to close`;
                    void this.persistDay('READY')
                        .catch(error => this.handleError('Could not persist pending Crude Options breakout', error));
                } else if (sideUsed && !day.pendingBreakout) {
                    day.breakoutStatus = `${direction === 'BUY' ? 'CALL' : 'PUT'} direction already used today`;
                }
            }
        }
        socketService.emit('crude_options_breakout_price', {
            tradeDate: day.tradeDate,
            token: day.futureContract?.token,
            underlyingPrice: price,
            source,
            trade
        });
        this.emitState();
    }

    private async confirmPendingBreakout(day: CrudeOptionsDay): Promise<void> {
        const pending = day.pendingBreakout;
        const now = Date.now();
        if (!pending || !day.futureContract || !day.reference || day.status !== 'READY'
            || day.activeTrade || now < pending.candleStartTime + 300_000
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
                day.futureContract.token,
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

            day.breakoutStatus = `${pending.direction === 'BUY' ? 'CALL' : 'PUT'} breakout confirmed by 5-minute candle close`;
            await this.persistDay('READY');
            await this.enterOption(day, pending.direction, confirmation.candle.close);
        } finally {
            this.isConfirmingBreakout = false;
        }
    }

    private async enterOption(day: CrudeOptionsDay, direction: BreakoutDirection, underlyingEntryPrice: number): Promise<void> {
        if (this.isEntering || !day.reference || !day.futureContract || day.activeTrade
            || !isCrudeBreakoutEntryWindowOpen(
                getIstMinutes(new Date()),
                timeToMinutes(this.state.config.ENTRY_START_TIME)
            )) return;
        this.isEntering = true;
        let claimSucceeded = false;
        let trade: CrudeOptionsTrade | null = null;
        try {
            const optionType: CrudeOptionType = direction === 'BUY' ? 'CE' : 'PE';
            const optionSearchResults = await shoonya.searchScrip('MCX', this.state.config.INSTRUMENT);
            const optionContracts = Array.isArray(optionSearchResults)
                ? optionSearchResults as CrudeOptionContract[]
                : [];
            const seedContract = selectCrudeOptionSeedContract(
                optionContracts,
                this.state.config.INSTRUMENT,
                day.futureContract.expiry,
                day.tradeDate,
                optionType
            );
            const chainResults = await shoonya.getOptionChain(
                'MCX',
                String(seedContract.tsym),
                Math.round(underlyingEntryPrice / 50) * 50,
                10
            );
            const contracts = Array.isArray(chainResults) ? chainResults as CrudeOptionContract[] : [];
            if (contracts.length === 0) {
                throw new Error(`Shoonya returned an empty MCX option chain for ${day.futureContract.symbol}`);
            }
            const selected: CrudeOptionContract = selectCrudeOptionContract(
                contracts,
                this.state.config.INSTRUMENT,
                day.futureContract.expiry,
                day.tradeDate,
                optionType,
                underlyingEntryPrice,
                day.futureContract.symbol
            );
            const token = String(selected.token);
            const quote: any = await shoonya.getQuotes('MCX', token);
            const optionPrice = Number(quote?.lp);
            const lotSize = Number(quote?.ls || selected.ls);
            if (quote?.stat !== 'Ok' || !isPositiveNumber(optionPrice)) {
                throw new Error(`Fresh price unavailable for selected ${optionType} ${selected.tsym}`);
            }
            if (!Number.isInteger(lotSize) || lotSize <= 0) {
                throw new Error(`Shoonya returned an invalid lot size for ${selected.tsym}`);
            }
            const levels = calculateCrudeLevels(
                direction,
                underlyingEntryPrice,
                day.reference,
                this.state.config.TARGET_MULTIPLIER
            );
            if (!isCrudeBreakoutEntryWindowOpen(
                getIstMinutes(new Date()),
                timeToMinutes(this.state.config.ENTRY_START_TIME)
            )) {
                day.breakoutStatus = 'Entry cutoff passed before the option order could be submitted';
                await this.persistDay(day.status);
                return;
            }
            const tradeId = `${day.tradeDate}-${optionType}-${randomUUID().slice(0, 8)}`;
            const quantity = lotSize * this.state.config.LOTS;
            trade = {
                tradeId,
                mode: this.state.config.MODE,
                instrument: this.state.config.INSTRUMENT,
                direction,
                optionType,
                futureContract: { ...day.futureContract },
                optionContract: {
                    token,
                    symbol: String(selected.tsym),
                    expiry: getContractExpiry(selected) || day.futureContract.expiry,
                    strike: Number(selected.strprc),
                    type: optionType,
                    lotSize
                },
                status: 'ENTERING',
                triggerPrice: underlyingEntryPrice,
                underlyingEntryPrice,
                underlyingPrice: underlyingEntryPrice,
                underlyingStopLoss: levels.stopLoss,
                initialUnderlyingStopLoss: levels.stopLoss,
                underlyingTarget: levels.target,
                underlyingHigh: underlyingEntryPrice,
                underlyingLow: underlyingEntryPrice,
                trailingActive: false,
                trailingActivatedAt: 0,
                lastTrailingCandleEpoch: 0,
                entryPrice: 0,
                optionPrice,
                requestedQuantity: quantity,
                openedQuantity: 0,
                exitedQuantity: 0,
                openQuantity: 0,
                realizedPnl: 0,
                unrealizedPnl: 0,
                entryTime: '',
                exitTime: null,
                exitReason: '',
                error: null,
                entryOrder: {
                    tag: `CO${day.tradeDate.replace(/-/g, '')}${optionType}`,
                    status: 'INTENT',
                    quantity,
                    filledQuantity: 0,
                    averagePrice: 0,
                    price: optionPrice
                },
                exitOrder: null
            };
            const used = optionType === 'CE' ? day.callTradeInitiated : day.putTradeInitiated;
            if (used || day.activeTrade) return;
            day.activeTrade = trade;
            day.trades.push(trade);
            day.tradeInitiated = true;
            day.callTradeInitiated ||= optionType === 'CE';
            day.putTradeInitiated ||= optionType === 'PE';
            day.status = 'ENTERING';
            const claim = await db.claimCrudeOptionsBreakoutTrade(day.tradeDate, optionType, day);
            if (!claim) {
                const current = await db.getCrudeOptionsBreakoutDay(day.tradeDate);
                if (current) {
                    this.state.day = restoreDay(
                        current.data as CrudeOptionsDay,
                        current.trade_date,
                        current.status as DayStatus,
                        current.trade_initiated,
                        current.call_trade_initiated,
                        current.put_trade_initiated
                    );
                }
                throw new Error(`Another engine instance already claimed the Crude Options ${optionType} trade`);
            }
            claimSucceeded = true;
            this.state.status = 'ENTERING';
            this.subscribeOption(token);
            await this.log(day.tradeDate,
                'info',
                `${optionType} breakout at 5-minute close ${underlyingEntryPrice}; selected ${trade.optionContract.symbol}, SL ${levels.stopLoss}, target ${levels.target}`);

            if (trade.mode === 'VIRTUAL') {
                await this.activateVirtualTrade(day, trade, optionPrice, quantity);
                return;
            }
            await this.prepareLiveEntry(trade);
        } catch (error) {
            if (!claimSucceeded && trade && this.state.day === day && day.activeTrade?.tradeId === trade.tradeId) {
                this.state.lastError = `Crude Options ${trade.optionType} entry claim is uncertain; no order will be submitted until the persisted day is reconciled`;
            }
            if (claimSucceeded
                && trade
                && this.state.day === day
                && day.activeTrade?.tradeId === trade.tradeId
                && trade.entryOrder.status === 'INTENT') {
                trade.status = 'REJECTED';
                trade.error = getErrorMessage(error);
                day.status = day.callTradeInitiated && day.putTradeInitiated ? 'COMPLETE' : 'READY';
                day.activeTrade = null;
                await this.persistDay(day.status);
            }
            throw error;
        } finally {
            this.isEntering = false;
        }
    }

    private async prepareLiveEntry(trade: CrudeOptionsTrade): Promise<void> {
        if (!shoonya.isLoggedIn()) throw new Error('Shoonya disconnected; live Crude Options entry was blocked');
        const positions = await shoonya.getPositionsStrict();
        const existing = positions.find(row =>
            String(row.exch || '').toUpperCase() === 'MCX'
            && String(row.token || row.tk || '') === trade.optionContract.token
            && Number(row.netqty || row.net_qty || 0) !== 0
        );
        if (existing) throw new Error(`Existing MCX position found for ${trade.optionContract.symbol}; entry blocked to avoid mixing positions`);
        const quote = await shoonya.getMarketableLimitPrice('MCX', trade.optionContract.token, 'B', ENTRY_PRICE_OFFSET);
        const order: any = {
            exch: 'MCX',
            tsym: trade.optionContract.symbol,
            qty: String(trade.requestedQuantity),
            prc: quote.price.toFixed(2),
            prd: 'I',
            trantype: 'B',
            prctyp: 'LMT'
        };
        const [marginResponse, limitsResponse]: any[] = await Promise.all([
            shoonya.getBasketMargin(order),
            shoonya.getLimits()
        ]);
        if (marginResponse?.stat !== 'Ok' || limitsResponse?.stat !== 'Ok') {
            throw new Error(`Shoonya could not confirm Crude Options margin: ${marginResponse?.emsg || limitsResponse?.emsg || 'incomplete response'}`);
        }
        const margin = getCrudeMarginValues(order, marginResponse, limitsResponse);
        if (margin.available < margin.required) {
            throw new Error(`Insufficient margin: required ₹${margin.required.toFixed(2)}, available ₹${margin.available.toFixed(2)}`);
        }
        trade.entryOrder.price = quote.price;
        trade.optionPrice = quote.ltp;
        if (!isCrudeBreakoutEntryWindowOpen(
            getIstMinutes(new Date()),
            timeToMinutes(this.state.config.ENTRY_START_TIME)
        )) {
            throw new Error('Crude Options entry cutoff passed before the broker order could be submitted');
        }
        await this.persistDay('ENTERING');
        await this.submitOrder(trade, trade.entryOrder, 'B');
    }

    private async processTrade(day: CrudeOptionsDay, trade: CrudeOptionsTrade): Promise<void> {
        if (this.processingTrades.has(trade.tradeId)) return;
        this.processingTrades.add(trade.tradeId);
        try {
            if (trade.mode === 'VIRTUAL' && trade.status === 'ENTERING' && !this.isEntering) {
                await this.activateVirtualTrade(
                    day,
                    trade,
                    trade.entryPrice > 0 ? trade.entryPrice : trade.optionPrice,
                    trade.requestedQuantity
                );
                return;
            }
            if (trade.mode === 'LIVE') await this.reconcileLiveTrade(day, trade);
            if (day.activeTrade !== trade) return;
            if (trade.status === 'COMPLETE' || trade.status === 'REJECTED') {
                await this.finalizeTrade(day, trade);
                return;
            }

            if (trade.status === 'ACTIVE' && trade.openQuantity > 0) {
                const nowMinutes = getIstMinutes(new Date());
                const session = this.getSession(day.tradeDate);
                if (!trade.exitReason && isSquareOffTime(nowMinutes, session.squareOffTime)) {
                    trade.exitReason = 'INTRADAY_SQUARE_OFF';
                }
                if (!trade.exitReason) await this.updateTrailingStop(day, trade);
                const reason = getCrudeOptionExitReason(
                    trade.direction,
                    trade.underlyingPrice,
                    trade.underlyingStopLoss,
                    trade.underlyingTarget
                );
                if (reason) trade.exitReason = reason;
                if (trade.exitReason) await this.requestExit(trade);
            }
            if (trade.status === 'EXITING') {
                if (trade.mode === 'VIRTUAL') await this.closeVirtualTrade(day, trade);
                else await this.submitLiveExit(trade);
            }
            trade.unrealizedPnl = trade.openQuantity > 0
                ? (trade.optionPrice - trade.entryPrice) * trade.openQuantity
                : 0;
            await this.persistDay(day.status);
        } finally {
            this.processingTrades.delete(trade.tradeId);
        }
    }

    private async activateVirtualTrade(
        day: CrudeOptionsDay,
        trade: CrudeOptionsTrade,
        entryPrice: number,
        quantity: number
    ): Promise<void> {
        if (!Number.isFinite(entryPrice) || entryPrice <= 0
            || !Number.isInteger(quantity) || quantity <= 0) {
            throw new Error('Cannot recover the virtual Crude Options entry: its premium or quantity is invalid');
        }

        trade.entryPrice = entryPrice;
        trade.openedQuantity = quantity;
        trade.openQuantity = quantity;
        trade.entryTime ||= new Date().toISOString();
        trade.status = 'ACTIVE';
        trade.entryOrder.status = 'COMPLETE';
        trade.entryOrder.filledQuantity = quantity;
        trade.entryOrder.averagePrice = entryPrice;
        day.status = 'ACTIVE';
        this.state.status = 'ACTIVE';
        if (this.state.lastError?.includes('Another engine instance already claimed the Crude Options')) {
            this.state.lastError = null;
        }
        await this.persistDay('ACTIVE');
    }

    private async requestExit(trade: CrudeOptionsTrade): Promise<void> {
        if (trade.status === 'EXITING' || trade.openQuantity <= 0) return;
        trade.status = 'EXITING';
        const day = this.state.day!;
        day.status = 'EXITING';
        this.state.status = 'EXITING';
        await this.persistDay('EXITING');
        await this.log(day.tradeDate, 'warning', `Crude Options exit requested: ${trade.exitReason}`);
    }

    private async closeVirtualTrade(day: CrudeOptionsDay, trade: CrudeOptionsTrade): Promise<void> {
        const quote: any = await shoonya.getQuotes('MCX', trade.optionContract.token);
        const price = Number(quote?.lp);
        if (quote?.stat !== 'Ok' || !isPositiveNumber(price)) {
            throw new Error(`Fresh option price unavailable to close ${trade.optionContract.symbol}`);
        }
        trade.optionPrice = price;
        trade.exitedQuantity = trade.openedQuantity;
        trade.openQuantity = 0;
        trade.realizedPnl = (price - trade.entryPrice) * trade.exitedQuantity;
        trade.unrealizedPnl = 0;
        trade.exitTime = new Date().toISOString();
        trade.status = 'COMPLETE';
        await this.finalizeTrade(day, trade);
    }

    private async submitLiveExit(trade: CrudeOptionsTrade): Promise<void> {
        if (isWorkingOrder(trade.exitOrder) || trade.openQuantity <= 0) return;
        if (isWorkingOrder(trade.entryOrder) && trade.entryOrder.orderId) {
            if (trade.entryOrder.cancelRequestedAt
                && Date.now() - trade.entryOrder.cancelRequestedAt < BROKER_SYNC_INTERVAL_MS) return;
            await shoonya.cancelOrder(trade.entryOrder.orderId);
            trade.entryOrder.cancelRequestedAt = Date.now();
            this.lastBrokerSyncAt = 0;
            await this.log(this.state.day?.tradeDate || null, 'warning',
                `Cancellation requested for unfilled Crude Options entry remainder (${trade.entryOrder.orderId})`);
            await this.persistDay('EXITING');
            return;
        }
        if (isWorkingOrder(trade.entryOrder)) return;
        const quote = await shoonya.getMarketableLimitPrice('MCX', trade.optionContract.token, 'S', EXIT_PRICE_OFFSET);
        trade.optionPrice = quote.ltp;
        const order: OptionOrder = {
            tag: `${trade.entryOrder.tag}X`,
            status: 'INTENT',
            quantity: trade.openQuantity,
            filledQuantity: 0,
            averagePrice: 0,
            price: quote.price
        };
        trade.exitOrder = order;
        await this.persistDay('EXITING');
        await this.submitOrder(trade, order, 'S');
    }

    private async submitOrder(trade: CrudeOptionsTrade, order: OptionOrder, side: 'B' | 'S'): Promise<void> {
        order.status = 'UNKNOWN';
        await this.persistDay(trade.status);
        let response: any;
        try {
            response = await shoonya.placeOrder({
                exchange: 'MCX',
                tradingsymbol: trade.optionContract.symbol,
                quantity: String(order.quantity),
                discloseqty: '0',
                price: order.price.toFixed(2),
                product_type: 'I',
                buy_or_sell: side,
                price_type: 'LMT',
                retention: 'DAY',
                remarks: order.tag
            });
        } catch (error) {
            this.state.lastError = `Order acknowledgement unknown for ${order.tag}; reconciliation is required before retry: ${getErrorMessage(error)}`;
            await this.persistDay(trade.status);
            await this.log(trade.tradeId.slice(0, 10), 'error', this.state.lastError);
            return;
        }
        if (response?.stat !== 'Ok') {
            order.status = 'REJECTED';
            await this.persistDay(trade.status);
            throw new Error(`Shoonya rejected Crude Options order ${order.tag}: ${response?.emsg || 'no reason supplied'}`);
        }
        if (!response.norenordno) {
            this.state.lastError = `Shoonya accepted ${order.tag} without an order ID; resubmission is blocked pending reconciliation`;
            await this.persistDay(trade.status);
            await this.log(this.state.day?.tradeDate || null, 'error', this.state.lastError);
            return;
        }
        order.orderId = String(response.norenordno);
        order.status = 'ACCEPTED';
        await this.persistDay(trade.status);
        await this.log(this.state.day?.tradeDate || null, 'info',
            `Crude Options ${side === 'B' ? 'entry' : 'exit'} order accepted (${order.orderId}), ${order.quantity} at ₹${order.price.toFixed(2)}`);
    }

    private async reconcileLiveTrade(day: CrudeOptionsDay, trade: CrudeOptionsTrade): Promise<void> {
        if (Date.now() - this.lastBrokerSyncAt < BROKER_SYNC_INTERVAL_MS) return;
        this.lastBrokerSyncAt = Date.now();
        if (!shoonya.isLoggedIn()) {
            this.state.lastError = 'Shoonya disconnected; Crude Options live-order reconciliation is paused';
            return;
        }
        const orderbook = await shoonya.getOrderBookStrict();
        const orders = [trade.entryOrder, ...(trade.exitOrder ? [trade.exitOrder] : [])];
        const knownIds = new Set(orders.map(order => order.orderId).filter(Boolean));
        const tradebook = await shoonya.getTradeBook() as TradeBookFill[];
        const fillsByOrder = new Map<string, TradeBookFill[]>();
        for (const fill of tradebook) {
            const id = String(fill.norenordno || '');
            if (!knownIds.has(id)) continue;
            const fills = fillsByOrder.get(id) || [];
            fills.push(fill);
            fillsByOrder.set(id, fills);
        }
        for (const order of orders) this.syncOrder(order, orderbook, fillsByOrder);

        const entryRow = orderbook.find(row =>
            (trade.entryOrder.orderId && String(row.norenordno || '') === trade.entryOrder.orderId)
            || String(row.remarks || '') === trade.entryOrder.tag
        );
        if (!trade.entryOrder.orderId && entryRow?.norenordno) trade.entryOrder.orderId = String(entryRow.norenordno);
        if (trade.entryOrder.filledQuantity > 0) {
            trade.openedQuantity = trade.entryOrder.filledQuantity;
            trade.entryPrice = trade.entryOrder.averagePrice;
            trade.entryTime ||= new Date().toISOString();
            if (trade.status === 'ENTERING') {
                trade.status = 'ACTIVE';
                day.status = 'ACTIVE';
                this.state.status = 'ACTIVE';
            }
        }
        if (trade.exitOrder?.filledQuantity) {
            trade.exitedQuantity = trade.exitOrder.filledQuantity;
            if (trade.exitedQuantity > trade.openedQuantity) {
                throw new Error(`Crude Options exit fills exceed entry fills for ${trade.optionContract.symbol}`);
            }
            trade.openQuantity = trade.openedQuantity - trade.exitedQuantity;
            if (trade.exitOrder.averagePrice > 0) {
                trade.realizedPnl = (trade.exitOrder.averagePrice - trade.entryPrice) * trade.exitedQuantity;
            }
        } else {
            trade.openQuantity = Math.max(0, trade.openedQuantity - trade.exitedQuantity);
        }
        trade.unrealizedPnl = trade.openQuantity > 0
            ? (trade.optionPrice - trade.entryPrice) * trade.openQuantity
            : 0;

        if (trade.entryOrder.status === 'REJECTED' || trade.entryOrder.status === 'CANCELLED') {
            if (trade.openedQuantity === 0) {
                trade.status = 'REJECTED';
                trade.error = `Shoonya entry order ${trade.entryOrder.status.toLowerCase()}`;
                trade.exitTime = new Date().toISOString();
                await this.finalizeTrade(day, trade);
                return;
            }
        }
        if (trade.exitOrder?.status === 'REJECTED' || trade.exitOrder?.status === 'CANCELLED') {
            trade.exitOrder = null;
        }
        if (trade.status === 'EXITING' && trade.openQuantity === 0 && trade.openedQuantity > 0) {
            trade.exitTime = new Date().toISOString();
            trade.status = 'COMPLETE';
            await this.finalizeTrade(day, trade);
        }
    }

    private syncOrder(
        order: OptionOrder,
        orderbook: any[],
        fillsByOrder: Map<string, TradeBookFill[]>
    ): void {
        const row = order.orderId
            ? orderbook.find(item => String(item.norenordno || '') === order.orderId)
            : orderbook.find(item => String(item.remarks || '') === order.tag);
        if (!row) return;
        if (!order.orderId && row.norenordno) order.orderId = String(row.norenordno);
        const status = brokerOrderStatus(row.status);
        if (status) order.status = status;
        const fills = order.orderId ? summarizeTradeBookFills(fillsByOrder.get(order.orderId) || []) : null;
        order.filledQuantity = Math.min(
            order.quantity,
            Math.max(fills?.quantity || 0, Number(row.fillshares) || 0)
        );
        order.averagePrice = fills?.averagePrice || Number(row.avgprc) || order.averagePrice;
    }

    private async updateTrailingStop(day: CrudeOptionsDay, trade: CrudeOptionsTrade): Promise<void> {
        const now = Date.now();
        if (now - this.lastTrailingRefreshAt < TRAILING_REFRESH_INTERVAL_MS
            || trade.status !== 'ACTIVE' || trade.openQuantity <= 0 || !trade.entryTime) return;
        this.lastTrailingRefreshAt = now;
        if (trade.mode === 'LIVE' && !trade.trailingActive) {
            const quote = await shoonya.getMarketableLimitPrice('MCX', trade.futureContract.token, 'S', 0);
            if (!isPositiveNumber(quote.tickSize) || !isPositiveNumber(quote.ltp)) {
                throw new Error('Shoonya returned an invalid Crude futures quote for breakeven protection');
            }
            const levels = calculateCrudeTrailingLevels(
                trade.direction,
                trade.underlyingEntryPrice,
                trade.initialUnderlyingStopLoss,
                trade.underlyingStopLoss,
                trade.underlyingTarget,
                Math.max(trade.underlyingHigh, quote.ltp),
                Math.min(trade.underlyingLow, quote.ltp),
                null,
                false,
                TRAILING_BREAKEVEN_OFFSET,
                TRAILING_ATR_MULTIPLIER
            );
            if (!levels.trailingActive) return;
            const roundedStop = Math.round(levels.stopLoss / quote.tickSize) * quote.tickSize;
            const favorableMove = trade.direction === 'BUY'
                ? roundedStop - trade.underlyingStopLoss
                : trade.underlyingStopLoss - roundedStop;
            if (favorableMove >= quote.tickSize / 2) {
                trade.underlyingStopLoss = roundedStop;
                trade.trailingActive = true;
                trade.trailingActivatedAt = now;
                await this.log(day.tradeDate, 'info',
                    `Crude Options underlying stop moved to breakeven at ${roundedStop}`);
            }
            return;
        }
        const sessionStart = this.getSession(day.tradeDate).openTime;
        const candles = await shoonya.getTimePriceSeries(
            'MCX',
            trade.futureContract.token,
            timeToEpochSeconds(day.tradeDate, sessionStart),
            String(Math.floor(now / 1000)),
            '5'
        ) as CrudeCandle[];
        const bars = getCompletedCrudeFiveMinuteCandles(candles, day.tradeDate, now);
        const entryTime = Date.parse(trade.entryTime);
        if (!Number.isFinite(entryTime)) throw new Error('Could not parse Crude Options entry time for trailing');
        const firstFullBar = Math.ceil(entryTime / 300_000) * 300_000;
        const newBars = bars.filter(bar =>
            bar.time >= firstFullBar && bar.time > trade.lastTrailingCandleEpoch
        );
        if (!newBars.length) return;
        const quote = await shoonya.getMarketableLimitPrice('MCX', trade.futureContract.token, 'S', 0);
        const tickSize = quote.tickSize;
        if (!isPositiveNumber(tickSize)) throw new Error('Shoonya returned an invalid Crude futures tick size');
        const indexByTime = new Map(bars.map((bar, index) => [bar.time, index]));
        for (const bar of newBars) {
            const index = indexByTime.get(bar.time);
            if (index === undefined) continue;
            trade.underlyingHigh = Math.max(trade.underlyingHigh, bar.high);
            trade.underlyingLow = Math.min(trade.underlyingLow, bar.low);
            const atrValue = calculateCrudeAtr(bars, index, TRAILING_ATR_PERIOD);
            const previousTrailingActive = trade.trailingActive;
            const atrForStop = previousTrailingActive
                && bar.time + 300_000 > trade.trailingActivatedAt
                ? atrValue
                : null;
            const levels = calculateCrudeTrailingLevels(
                trade.direction,
                trade.underlyingEntryPrice,
                trade.initialUnderlyingStopLoss,
                trade.underlyingStopLoss,
                trade.underlyingTarget,
                trade.underlyingHigh,
                trade.underlyingLow,
                atrForStop,
                trade.trailingActive,
                TRAILING_BREAKEVEN_OFFSET,
                TRAILING_ATR_MULTIPLIER
            );
            trade.trailingActive = levels.trailingActive;
            if (!previousTrailingActive && levels.trailingActive) {
                trade.trailingActivatedAt = bar.time + 300_000;
            }
            const roundedStop = Math.round(levels.stopLoss / tickSize) * tickSize;
            const favorableMove = trade.direction === 'BUY'
                ? roundedStop - trade.underlyingStopLoss
                : trade.underlyingStopLoss - roundedStop;
            if (favorableMove >= tickSize / 2) {
                trade.underlyingStopLoss = roundedStop;
                if (atrForStop !== null && atrForStop > 0) {
                    trade.underlyingTarget = extendCrudeTargetAfterAtrStop(
                        trade.direction,
                        trade.underlyingTarget
                    );
                }
                const reason = atrForStop !== null && atrForStop > 0
                    ? `2× ATR; target extended ${CRUDE_ATR_TARGET_EXTENSION_POINTS} points to ${trade.underlyingTarget}`
                    : 'reached +1R';
                await this.log(day.tradeDate, 'info',
                    `Crude Options underlying stop trailed to ${roundedStop} (${reason})`);
            }
            trade.lastTrailingCandleEpoch = bar.time;
        }
    }

    private async finalizeTrade(day: CrudeOptionsDay, trade: CrudeOptionsTrade): Promise<void> {
        if (trade.status === 'COMPLETE') {
            await db.saveCrudeOptionsBreakoutTradeAnalytics({
                tradeId: trade.tradeId,
                mode: trade.mode,
                instrument: trade.instrument,
                symbol: trade.optionContract.symbol,
                direction: trade.optionType === 'CE' ? 'BUY_CE' : 'BUY_PE',
                entryPrice: trade.entryPrice,
                exitPrice: trade.exitOrder?.averagePrice || trade.optionPrice,
                quantity: trade.exitedQuantity,
                pnl: trade.realizedPnl,
                entryTime: trade.entryTime,
                exitTime: trade.exitTime || new Date().toISOString(),
                exitReason: trade.exitReason
            });
        }
        day.activeTrade = null;
        day.status = day.callTradeInitiated && day.putTradeInitiated ? 'COMPLETE' : 'READY';
        day.breakoutStatus = day.status === 'READY'
            ? 'Trade closed; waiting for the unused opposite breakout'
            : 'Both directions have been used for the day';
        this.state.status = day.status;
        await this.persistDay(day.status);
        this.emitState();
    }

    private async persistDay(status: DayStatus): Promise<void> {
        const day = this.state.day;
        if (!day) return;
        day.status = status;
        day.tradeInitiated = day.callTradeInitiated || day.putTradeInitiated;
        this.state.status = status;
        this.state.updatedAt = new Date().toISOString();
        await db.updateCrudeOptionsBreakoutDay(day.tradeDate, status, day.tradeInitiated, day);
        this.emitState();
    }

    private subscribeDayContracts(day: CrudeOptionsDay): void {
        if (day.futureContract) this.subscribeToken(day.futureContract.token);
        if (day.activeTrade) this.subscribeOption(day.activeTrade.optionContract.token);
    }

    private subscribeOption(token: string): void {
        this.subscribeToken(token);
    }

    private subscribeToken(token: string): void {
        const formatted = `MCX|${token}`;
        if (this.subscribedTokens.has(formatted)) return;
        this.startMarketDataListener();
        this.subscribedTokens.add(formatted);
        shoonya.subscribe([formatted]);
    }

    private startMarketDataListener(): void {
        if (this.listenerRegistered) return;
        this.listenerRegistered = true;
        void shoonya.startWebSocket(tick => {
            const exchange = String(tick?.e || tick?.exch || '').toUpperCase();
            const token = String(tick?.tk || '');
            const price = Number(tick?.lp);
            const day = this.state.day;
            if (exchange !== 'MCX' || !day || !isPositiveNumber(price)) return;
            if (token === day.futureContract?.token) {
                this.updateUnderlyingPrice(day, price, 'WEBSOCKET');
                if (day.activeTrade) void this.processTrade(day, day.activeTrade)
                    .catch(error => this.handleError('Option management failed', error));
                return;
            }
            const trade = day.activeTrade;
            if (trade && token === trade.optionContract.token) {
                trade.optionPrice = price;
                trade.unrealizedPnl = (price - trade.entryPrice) * trade.openQuantity;
                socketService.emit('crude_options_breakout_price', {
                    tradeDate: day.tradeDate,
                    token,
                    optionPrice: price,
                    realizedPnl: trade.realizedPnl,
                    unrealizedPnl: trade.unrealizedPnl
                });
                this.emitState();
            }
        }, order => {
            const trade = this.state.day?.activeTrade;
            if (!trade) return;
            if ([trade.entryOrder, trade.exitOrder].some(item =>
                item && (item.orderId === String(order?.norenordno || '') || item.tag === String(order?.remarks || ''))
            )) {
                this.lastBrokerSyncAt = 0;
                void this.tick().catch(error => this.handleError('Broker order update processing failed', error));
            }
        }).catch(error => this.handleError('Shoonya WebSocket startup failed', error));
    }

    private async log(tradeDate: string | null, level: string, message: string): Promise<void> {
        try {
            await db.addCrudeOptionsBreakoutLog(tradeDate, level, message);
        } catch (error) {
            console.error('[Crude Options] Failed to save strategy log:', error);
        }
        socketService.emit('crude_options_breakout_log', {
            tradeDate,
            level,
            message,
            createdAt: new Date().toISOString()
        });
    }

    private handleError(context: string, error: unknown): void {
        const message = `${context}: ${getErrorMessage(error)}`;
        this.state.lastError = message;
        console.error(`[Crude Options] ${message}`);
        void this.log(this.state.day?.tradeDate || null, 'error', message);
        this.emitState();
    }

    private emitState(): void {
        this.state.updatedAt = new Date().toISOString();
        socketService.emit('crude_options_breakout_state', this.getState());
    }
}

export const crudeOilOptionsBreakoutEngine = new CrudeOilOptionsBreakoutEngine();
