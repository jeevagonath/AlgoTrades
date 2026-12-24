import { db } from './supabase.service';
import { shoonya } from './shoonya.service';
import { nseService } from './nse.service';
import { socketService } from './socket.service';
import { summarizeTradeBookFills, type TradeBookFill } from './tradebook.reconcile';
import { calculatePortfolioPnl } from './nifty.weekly.charges';
import {
    calculateEntryDate,
    formatNseDate,
    isWithinNiftyEntryWindow,
    orderNiftyEntryLegs,
    parseNseDate,
    selectCurrentWeeklyExpiry,
    selectMonthlyFuture,
    selectNearestStrike,
    toDateKey,
    updateNiftyExitConfirmation,
    type NiftyExitConfirmation
} from './nifty.weekly.strategy';

type ExecutionMode = 'VIRTUAL' | 'LIVE';

export interface NiftyWeeklyConfig {
    MODE: ExecutionMode;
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

interface BrokerOrder {
    tag: string;
    orderId?: string;
    quantity: number;
    status: 'INTENT' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED' | 'COMPLETE' | 'UNKNOWN';
    filledQuantity?: number;
    averagePrice?: number;
}

interface NiftyLeg {
    role: 'MONTHLY_FUTURES' | 'ATM_PE' | 'ADDITIONAL_PE';
    type: 'FUT' | 'PE';
    token: string;
    symbol: string;
    expiry: string;
    strike: number | null;
    lotSize: number;
    requestedQuantity: number;
    openedQuantity: number;
    quantity: number;
    entryPrice: number;
    ltp: number;
    lastPriceAt?: string;
    exitedQuantity: number;
    exitPrice: number;
    entryOrders: BrokerOrder[];
    exitOrders: BrokerOrder[];
}

interface NiftyRun {
    mode: ExecutionMode;
    entrySource?: 'SCHEDULED' | 'MANUAL';
    weeklyExpiry: string;
    entryDate: string;
    entrySpot: number;
    positions: NiftyLeg[];
    netPnl: number;
    realizedPnl: number;
    unrealizedPnl: number;
    estimatedCharges: number;
    reason: string;
    createdAt: string;
    completedAt?: string;
}

interface EngineState {
    enabled: boolean;
    status: string;
    config: NiftyWeeklyConfig;
    nextWeeklyExpiry: string | null;
    entryDate: string | null;
    activeRun: NiftyRun | null;
    availableMargin: number;
    requiredMargin: number;
    lastError: string | null;
    updatedAt: string;
}

interface Contract {
    exch?: string;
    token?: string;
    tsym?: string;
    name?: string;
    symname?: string;
    instname?: string;
    exd?: string;
    ls?: string | number;
    optt?: string;
    strprc?: string | number;
}

const DEFAULT_CONFIG: NiftyWeeklyConfig = {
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

const POLL_INTERVAL_MS = 15_000;
const EXIT_CONFIRMATION_MS = 10_000;
const FILL_POLL_ATTEMPTS = 5;

function istDateKey(date: Date): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(date);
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

function isValidPrice(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function getExpiryFromContract(contract: Contract): string {
    if (contract.exd) return contract.exd.toUpperCase();

    const symbolMatch = /^NIFTY(\d{2}[A-Z]{3}\d{2})F$/i.exec(contract.tsym || '');
    if (!symbolMatch) {
        throw new Error(`Contract ${contract.tsym || '(unknown)'} has no expiry in the exchange master`);
    }
    return `${symbolMatch[1].slice(0, 2)}-${symbolMatch[1].slice(2, 5)}-20${symbolMatch[1].slice(5)}`;
}

function brokerExpiry(expiry: string): string {
    const date = parseNseDate(expiry);
    const month = formatNseDate(date).split('-')[1];
    return `${String(date.getUTCDate()).padStart(2, '0')}${month}${String(date.getUTCFullYear()).slice(-2)}`;
}

function normalizePositiveInteger(value: number, name: string): number {
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number`);
    return value;
}

class NiftyWeeklyEngine {
    private state: EngineState = {
        enabled: false,
        status: 'DISABLED',
        config: { ...DEFAULT_CONFIG },
        nextWeeklyExpiry: null,
        entryDate: null,
        activeRun: null,
        availableMargin: 0,
        requiredMargin: 0,
        lastError: null,
        updatedAt: new Date().toISOString()
    };
    private timer: NodeJS.Timeout | null = null;
    private isTicking = false;
    private marketDataListenerRegistered = false;
    private lastLoggedError = '';
    private readonly loggedEvents = new Set<string>();
    private readonly subscribedPositionTokens = new Set<string>();
    private readonly stalePriceTokens = new Set<string>();
    private pendingExitConfirmation: NiftyExitConfirmation | null = null;
    private exitConfirmationTimer: NodeJS.Timeout | null = null;

    async resume(): Promise<void> {
        try {
            const saved = await db.getNiftyWeeklyConfig();
            if (saved) {
                this.state.enabled = saved.enabled;
                this.state.config = this.validateConfig({
                    ...DEFAULT_CONFIG,
                    ...(saved.config as Partial<NiftyWeeklyConfig>)
                });
            }

            const activeRow = await db.getActiveNiftyWeeklyRun();
            if (activeRow) {
                const activeRun = activeRow.data as NiftyRun;
                this.state.activeRun = {
                    ...activeRun,
                    // Runs created before execution modes were introduced were live broker runs.
                    mode: activeRun.mode || 'LIVE',
                    weeklyExpiry: activeRow.weekly_expiry
                };
                this.state.nextWeeklyExpiry = activeRow.weekly_expiry;
                this.state.entryDate = activeRun.entryDate || null;
                this.state.status = activeRow.status;
            } else {
                this.state.status = this.state.enabled ? 'ARMED' : 'DISABLED';
            }

            this.startMarketDataListener();
            if (this.state.activeRun) this.subscribeRunTokens(this.state.activeRun);
            this.emitState();
            this.timer = setInterval(() => { void this.tick(); }, POLL_INTERVAL_MS);
            this.timer.unref();
            await this.tick();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.state.enabled = false;
            this.state.status = 'SETUP_REQUIRED';
            this.state.lastError = message;
            console.error('[NIFTY Weekly] Startup failed; apply the strategy database migration before enabling it:', error);
            this.emitState();
        }
    }

    getState(): EngineState {
        return JSON.parse(JSON.stringify(this.state)) as EngineState;
    }

    async refreshMargin(): Promise<EngineState> {
        if (!shoonya.isLoggedIn()) {
            throw new Error('Shoonya is not connected; NIFTY Futures margin could not be refreshed');
        }

        const positions = this.state.activeRun?.positions
            || (await this.selectInstruments((await this.getSchedule()).expiry)).positions;
        const { required, available } = await this.getMarginValues(positions);
        this.state.requiredMargin = required;
        this.state.availableMargin = available;
        this.emitState();
        return this.getState();
    }

    async getLogs() {
        return db.getNiftyWeeklyLogs();
    }

    async getRuns() {
        return db.getNiftyWeeklyRuns();
    }

    async getAnalytics(): Promise<{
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
        trades: Array<{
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
        }>;
    }> {
        const rows = await db.getNiftyWeeklyRuns(100);
        const trades = rows
            .map((row: any) => {
                const data = row.data || {};
                const grossPnl = Number(data.realizedPnl || 0) + Number(data.unrealizedPnl || 0);
                const charges = Number(data.estimatedCharges || 0);
                return {
                    weeklyExpiry: row.weekly_expiry,
                    status: row.status,
                    mode: data.mode === 'LIVE' ? 'LIVE' as const : 'VIRTUAL' as const,
                    entryDate: data.entryDate || '',
                    createdAt: data.createdAt || '',
                    completedAt: data.completedAt || '',
                    grossPnl,
                    realizedPnl: Number(data.realizedPnl || 0),
                    unrealizedPnl: Number(data.unrealizedPnl || 0),
                    charges,
                    netPnl: grossPnl - charges,
                    reason: data.reason || ''
                };
            })
            .filter((trade: any) => trade.status === 'COMPLETE');

        const grossPnl = trades.reduce((sum, trade) => sum + trade.grossPnl, 0);
        const charges = trades.reduce((sum, trade) => sum + trade.charges, 0);
        const pnlValues = trades.map(trade => trade.netPnl);
        const wins = pnlValues.filter(value => value > 0).length;
        const losses = pnlValues.filter(value => value < 0).length;

        return {
            summary: {
                totalTrades: trades.length,
                grossPnl,
                netPnl: grossPnl - charges,
                charges,
                wins,
                losses,
                winRate: trades.length > 0 ? (wins / trades.length) * 100 : 0,
                bestTrade: pnlValues.length > 0 ? Math.max(...pnlValues) : 0,
                worstTrade: pnlValues.length > 0 ? Math.min(...pnlValues) : 0
            },
            trades
        };
    }

    async updateConfig(input: Partial<NiftyWeeklyConfig>): Promise<EngineState> {
        if (this.state.status === 'PREPARING'
            || (this.state.activeRun && ['ENTERING', 'ACTIVE', 'EXITING'].includes(this.state.status))) {
            throw new Error('Configuration cannot be changed while a NIFTY weekly portfolio is open or being reconciled');
        }
        if (input.MODE === 'LIVE' && !shoonya.isLoggedIn()) {
            throw new Error('Shoonya is not connected. Log in before switching to LIVE trading.');
        }
        const config = this.validateConfig({ ...this.state.config, ...input });
        await db.saveNiftyWeeklyConfig(this.state.enabled, config);
        this.state.config = config;
        await this.log(null, 'info', `Configuration saved: ${JSON.stringify(config)}`);
        this.emitState();
        return this.getState();
    }

    async enable(): Promise<EngineState> {
        if (!shoonya.isLoggedIn()) {
            throw new Error('Shoonya is not connected. Log in to retrieve live market data before starting this strategy.');
        }
        await db.saveNiftyWeeklyConfig(true, this.state.config);
        this.state.enabled = true;
        this.state.lastError = null;
        this.state.status = this.state.activeRun ? this.state.status : 'ARMED';
        await this.log(null, 'info', this.state.config.MODE === 'VIRTUAL'
            ? 'NIFTY weekly strategy started in VIRTUAL paper mode; no broker orders will be submitted'
            : 'NIFTY weekly strategy armed for LIVE execution; real broker orders may be submitted');
        this.emitState();
        void this.tick();
        return this.getState();
    }

    async disable(): Promise<EngineState> {
        await db.saveNiftyWeeklyConfig(false, this.state.config);
        this.state.enabled = false;
        if (!this.state.activeRun) this.state.status = 'DISABLED';
        await this.log(this.state.activeRun?.weeklyExpiry || null, 'warning', 'New entries disabled; open positions remain under risk and expiry monitoring');
        this.emitState();
        return this.getState();
    }

    async manualExit(): Promise<EngineState> {
        if (this.isTicking) throw new Error('The engine is already reconciling; retry the manual exit shortly');
        if (this.state.status === 'ENTERING') {
            throw new Error('Entry orders are being reconciled; wait for completion before requesting a portfolio exit');
        }
        if (!this.state.activeRun || !this.state.activeRun.positions.some(position => position.quantity > 0)) {
            throw new Error('There is no open NIFTY weekly portfolio to exit');
        }
        this.isTicking = true;
        try {
            await this.beginExit(this.state.activeRun, 'MANUAL_EXIT');
            await this.processExit(this.state.activeRun);
            return this.getState();
        } finally {
            this.state.updatedAt = new Date().toISOString();
            this.emitState();
            this.isTicking = false;
        }
    }

    async manualVirtualEntry(): Promise<EngineState> {
        if (this.state.config.MODE !== 'VIRTUAL') {
            throw new Error('Manual entry is available only in VIRTUAL mode');
        }
        if (this.isTicking) throw new Error('The engine is already processing; retry the virtual entry shortly');
        if (this.state.activeRun) throw new Error('A NIFTY weekly portfolio is already active');

        const previousStatus = this.state.status;
        this.isTicking = true;
        this.state.status = 'PREPARING';
        try {
            if (!shoonya.isLoggedIn()) {
                throw new Error('Shoonya is not connected. Log in to retrieve live quotes for paper trading.');
            }
            const schedule = await this.getSchedule();
            if (!(await this.isNseTradingSession(new Date()))) {
                throw new Error('Manual virtual entry requires an active NSE trading session and live market quotes.');
            }
            const priorRun = await db.getNiftyWeeklyRun(schedule.expiryDate);
            if (priorRun) {
                throw new Error(`A strategy run already exists for weekly expiry ${schedule.expiry}; duplicate entry prevented.`);
            }

            this.state.lastError = null;
            await this.log(schedule.expiryDate, 'info', 'Manual virtual entry requested; scheduled entry date and time are being bypassed');
            await this.enter(schedule, 'MANUAL');
            const startedRun = this.getState().activeRun;
            if (!startedRun || startedRun.weeklyExpiry !== schedule.expiryDate) {
                throw new Error(`Virtual entry was not started for weekly expiry ${schedule.expiry}.`);
            }
            return this.getState();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.state.lastError = message;
            await this.log(null, 'error', `Manual virtual entry failed: ${message}`);
            throw error;
        } finally {
            if (!this.state.activeRun && ['PREPARING', 'WAITING_FOR_ENTRY'].includes(this.state.status)) {
                this.state.status = previousStatus;
            }
            this.state.updatedAt = new Date().toISOString();
            this.emitState();
            this.isTicking = false;
        }
    }

    async manualLiveEntry(): Promise<EngineState> {
        if (this.state.config.MODE !== 'LIVE') {
            throw new Error('Manual entry is available only in LIVE mode');
        }
        if (this.isTicking) throw new Error('The engine is already processing; retry the live entry shortly');
        if (this.state.activeRun) throw new Error('A NIFTY weekly portfolio is already active');
        if (!shoonya.isLoggedIn()) {
            throw new Error('Shoonya is not connected. Log in before starting a live entry.');
        }

        const previousStatus = this.state.status;
        this.isTicking = true;
        this.state.status = 'PREPARING';
        try {
            const schedule = await this.getSchedule();
            if (!(await this.isNseTradingSession(new Date()))) {
                throw new Error('Manual live entry requires an active NSE trading session and live market quotes.');
            }
            const priorRun = await db.getNiftyWeeklyRun(schedule.expiryDate);
            if (priorRun) {
                throw new Error(`A strategy run already exists for weekly expiry ${schedule.expiry}; duplicate entry prevented.`);
            }

            this.state.lastError = null;
            await this.log(schedule.expiryDate, 'info', 'Manual LIVE entry requested; scheduled entry date and time are being bypassed');
            await this.enter(schedule, 'MANUAL');
            const startedRun = this.getState().activeRun;
            if (!startedRun || startedRun.weeklyExpiry !== schedule.expiryDate) {
                throw new Error(`LIVE entry was not started for weekly expiry ${schedule.expiry}.`);
            }
            return this.getState();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.state.lastError = message;
            await this.log(null, 'error', `Manual LIVE entry failed: ${message}`);
            throw error;
        } finally {
            if (!this.state.activeRun && ['PREPARING', 'WAITING_FOR_ENTRY'].includes(this.state.status)) {
                this.state.status = previousStatus;
            }
            this.state.updatedAt = new Date().toISOString();
            this.emitState();
            this.isTicking = false;
        }
    }

    private validateConfig(config: NiftyWeeklyConfig): NiftyWeeklyConfig {
        if (config.MODE !== 'VIRTUAL' && config.MODE !== 'LIVE') {
            throw new Error('MODE must be VIRTUAL or LIVE');
        }
        normalizePositiveInteger(config.MONTHLY_FUTURES_LOTS, 'MONTHLY_FUTURES_LOTS');
        normalizePositiveInteger(config.ATM_PE_LOTS, 'ATM_PE_LOTS');
        normalizePositiveInteger(config.ADDITIONAL_PE_LOTS, 'ADDITIONAL_PE_LOTS');
        normalizePositiveInteger(config.ADDITIONAL_PE_DISTANCE, 'ADDITIONAL_PE_DISTANCE');
        normalizePositiveInteger(config.ENTRY_DAYS_BEFORE_EXPIRY, 'ENTRY_DAYS_BEFORE_EXPIRY');
        if (!Number.isFinite(config.PROFIT_TARGET) || config.PROFIT_TARGET <= 0) {
            throw new Error('PROFIT_TARGET must be a positive amount');
        }
        if (!Number.isFinite(config.STOP_LOSS) || config.STOP_LOSS <= 0) {
            throw new Error('STOP_LOSS must be a positive amount');
        }
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(config.ENTRY_TIME)) {
            throw new Error('ENTRY_TIME must use 24-hour HH:MM format');
        }
        const [entryHour, entryMinute] = config.ENTRY_TIME.split(':').map(Number);
        const entryMinutes = entryHour * 60 + entryMinute;
        if (entryMinutes < 9 * 60 + 25 || entryMinutes > 9 * 60 + 30) {
            throw new Error('ENTRY_TIME must fall within the 09:25-09:30 IST entry window');
        }
        if (config.EXPIRY_TYPE !== 'WEEKLY' || config.FUTURES_EXPIRY_TYPE !== 'CURRENT_MONTH') {
            throw new Error('Only WEEKLY options and CURRENT_MONTH futures are supported');
        }
        return { ...config, ENTRY_TIME: '09:25' };
    }

    private async tick(): Promise<void> {
        if (this.isTicking) return;
        this.isTicking = true;
        try {
            const run = this.state.activeRun;
            if (run && this.state.status === 'ENTERING') {
                await this.processEntry(run);
            } else if (run && this.state.status === 'EXITING') {
                await this.processExit(run);
            } else if (run && this.state.status === 'ACTIVE') {
                await this.monitor(run);
            } else if (this.state.enabled) {
                await this.evaluateEntry();
            } else {
                const schedule = await this.getSchedule();
                this.state.nextWeeklyExpiry = schedule.expiry;
                this.state.entryDate = schedule.entryDate;
                this.state.status = 'DISABLED';
            }
            this.state.lastError = null;
            this.lastLoggedError = '';
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.state.lastError = message;
            if (message !== this.lastLoggedError) {
                this.lastLoggedError = message;
                await this.log(this.state.activeRun?.weeklyExpiry || null, 'error', message);
            }
            console.error('[NIFTY Weekly] Engine cycle failed:', error);
        } finally {
            this.state.updatedAt = new Date().toISOString();
            this.emitState();
            this.isTicking = false;
        }
    }

    private async evaluateEntry(): Promise<void> {
        const schedule = await this.getSchedule();
        this.state.nextWeeklyExpiry = schedule.expiry;
        this.state.entryDate = schedule.entryDate;
        this.state.status = 'WAITING_FOR_ENTRY';

        const now = new Date();
        const today = istDateKey(now);
        const entryTimeReached = isWithinNiftyEntryWindow(istMinutes(now));
        if (today !== schedule.entryDate || today >= schedule.expiryDate || !entryTimeReached) return;

        const priorRun = await db.getNiftyWeeklyRun(schedule.expiryDate);
        if (priorRun) {
            await this.logOnce(
                `already-ran-${schedule.expiryDate}`,
                schedule.expiryDate,
                'warning',
                `Entry skipped; a run already exists for weekly expiry ${schedule.expiry}`
            );
            return;
        }
        this.state.status = 'PREPARING';
        await this.enter(schedule);
    }

    private async getSchedule(): Promise<{ expiry: string; expiryDate: string; entryDate: string }> {
        const today = istDateKey(new Date());
        const nowMinutes = istMinutes(new Date());
        const expiries = await db.getManualExpiries();
        const expiry = selectCurrentWeeklyExpiry(expiries, today, nowMinutes);
        if (!expiry) {
            this.state.nextWeeklyExpiry = null;
            throw new Error('Database has no unexpired NIFTY weekly expiry in manual_expiry_settings');
        }
        this.state.nextWeeklyExpiry = expiry;

        const expiryDate = toDateKey(parseNseDate(expiry));
        const year = parseNseDate(expiry).getUTCFullYear();
        const holidaysByYear = new Map<number, string[]>();
        holidaysByYear.set(year, await nseService.getTradingHolidays(year));
        let entryDate = calculateEntryDate(
            expiry,
            Array.from(holidaysByYear.values()).flat(),
            this.state.config.ENTRY_DAYS_BEFORE_EXPIRY
        );
        while (!holidaysByYear.has(Number(entryDate.slice(0, 4)))) {
            const entryYear = Number(entryDate.slice(0, 4));
            holidaysByYear.set(entryYear, await nseService.getTradingHolidays(entryYear));
            entryDate = calculateEntryDate(
                expiry,
                Array.from(holidaysByYear.values()).flat(),
                this.state.config.ENTRY_DAYS_BEFORE_EXPIRY
            );
            if (holidaysByYear.size > 3) throw new Error('Configured entry interval spans too many calendar years');
        }
        return {
            expiry,
            expiryDate,
            entryDate
        };
    }

    private async enter(
        schedule: { expiry: string; expiryDate: string; entryDate: string },
        entrySource: 'SCHEDULED' | 'MANUAL' = 'SCHEDULED'
    ): Promise<void> {
        if (!shoonya.isLoggedIn()) throw new Error('Shoonya disconnected; no entry orders were sent');

        const selected = await this.selectInstruments(schedule.expiry);
        await this.checkAvailableMargin(selected.positions);
        if (!this.state.enabled && entrySource === 'SCHEDULED') {
            this.state.status = 'DISABLED';
            await this.log(schedule.expiryDate, 'warning', 'Entry cancelled before order submission because the engine was disabled');
            return;
        }

        const run: NiftyRun = {
            mode: this.state.config.MODE,
            entrySource,
            weeklyExpiry: schedule.expiryDate,
            entryDate: entrySource === 'MANUAL' ? istDateKey(new Date()) : schedule.entryDate,
            entrySpot: selected.spot,
            positions: selected.positions,
            netPnl: 0,
            realizedPnl: 0,
            unrealizedPnl: 0,
            estimatedCharges: 0,
            reason: '',
            createdAt: new Date().toISOString()
        };
        if (run.mode === 'VIRTUAL') {
            orderNiftyEntryLegs(run.positions).forEach((position, index) => {
                position.entryPrice = position.ltp;
                position.openedQuantity = position.requestedQuantity;
                position.quantity = position.requestedQuantity;
                position.entryOrders = [{
                    tag: `PAPER-${run.weeklyExpiry.replace(/-/g, '')}-E${index}`,
                    quantity: position.requestedQuantity,
                    status: 'COMPLETE',
                    filledQuantity: position.requestedQuantity,
                    averagePrice: position.ltp
                }];
            });
            const pnl = calculatePortfolioPnl(this.chargePositions(run));
            run.netPnl = pnl.netPnl;
            run.realizedPnl = pnl.realizedPnl;
            run.unrealizedPnl = pnl.unrealizedPnl;
            run.estimatedCharges = pnl.charges;
        }
        const created = await db.createNiftyWeeklyRun(
            schedule.expiryDate,
            run.mode === 'VIRTUAL' ? 'ACTIVE' : 'ENTERING',
            run
        );
        if (!created) {
            this.state.status = 'WAITING_FOR_ENTRY';
            await this.log(schedule.expiryDate, 'warning', 'Another process already claimed this weekly expiry; duplicate entry prevented');
            return;
        }

        this.state.activeRun = run;
        this.state.status = run.mode === 'VIRTUAL' ? 'ACTIVE' : 'ENTERING';
        this.state.nextWeeklyExpiry = schedule.expiry;
        this.state.entryDate = schedule.entryDate;
        this.subscribeRunTokens(run);
        if (!this.state.enabled && entrySource === 'SCHEDULED' && run.mode === 'LIVE') {
            await db.updateNiftyWeeklyRun(schedule.expiryDate, 'FAILED', run);
            this.state.activeRun = null;
            this.state.status = 'DISABLED';
            await this.log(schedule.expiryDate, 'warning', 'Entry cancelled before the first broker request because the engine was disabled');
            return;
        }
        if (run.mode === 'VIRTUAL') {
            for (const position of orderNiftyEntryLegs(run.positions)) {
                await this.log(
                    schedule.expiryDate,
                    'info',
                    `[VIRTUAL] Simulated BUY ${position.symbol}, quantity ${position.requestedQuantity}, at live quote ₹${position.ltp.toFixed(2)}`
                );
            }
            await this.log(schedule.expiryDate, 'info', 'All three virtual entry fills recorded; paper portfolio monitoring started');
        } else {
            await this.log(schedule.expiryDate, 'info', `Starting LIVE entry: NIFTY spot ${selected.spot}, weekly expiry ${schedule.expiry}`);
            await this.processEntry(run);
        }
    }

    private async selectInstruments(expiry: string): Promise<{ positions: NiftyLeg[]; spot: number }> {
        const spotQuote: any = await shoonya.getQuotes('NSE', '26000');
        const spot = Number(spotQuote?.lp);
        if (spotQuote?.stat !== 'Ok' || !isValidPrice(spot)) {
            throw new Error('Live NIFTY spot data is unavailable; no entry orders were sent');
        }

        let found: Contract[] = await shoonya.searchScrip('NFO', 'NIFTY FUT') as Contract[];
        let futures = this.filterMonthlyFutures(found);
        if (futures.length === 0) {
            found = await shoonya.searchScrip('NFO', 'NIFTY') as Contract[];
            futures = this.filterMonthlyFutures(found);
        }
        const futureContract = selectMonthlyFuture(
            futures.map(contract => ({ ...contract, expiry: getExpiryFromContract(contract) })),
            new Date()
        );
        this.validateContract(futureContract, null, null);

        const strikeAnchor = Math.round(spot / 50) * 50;
        const chainAnchor = `NIFTY${brokerExpiry(expiry)}C${strikeAnchor}`;
        const chain = await shoonya.getOptionChain('NFO', chainAnchor, strikeAnchor, 30) as Contract[];
        if (!Array.isArray(chain) || chain.length === 0) {
            throw new Error('Shoonya returned no NIFTY option contracts; no entry orders were sent');
        }
        const puts = chain.filter(contract => contract.optt === 'PE' && Number.isFinite(Number(contract.strprc)));
        const atmStrike = selectNearestStrike(puts.map(contract => Number(contract.strprc)), spot);
        const atmContract = this.findOption(puts, expiry, atmStrike);
        const additionalContract = this.findOption(puts, expiry, atmStrike + this.state.config.ADDITIONAL_PE_DISTANCE);
        this.validateContract(atmContract, expiry, atmStrike);
        this.validateContract(additionalContract, expiry, atmStrike + this.state.config.ADDITIONAL_PE_DISTANCE);
        this.validateContract(futureContract, null, null);

        const contracts = [futureContract, atmContract, additionalContract];
        const quotes = await Promise.all(contracts.map(contract => shoonya.getQuotes('NFO', String(contract.token)) as Promise<any>));
        const roles: NiftyLeg['role'][] = ['MONTHLY_FUTURES', 'ATM_PE', 'ADDITIONAL_PE'];
        const types: NiftyLeg['type'][] = ['FUT', 'PE', 'PE'];
        const lots = [
            this.state.config.MONTHLY_FUTURES_LOTS,
            this.state.config.ATM_PE_LOTS,
            this.state.config.ADDITIONAL_PE_LOTS
        ];
        const positions = contracts.map((contract, index) => {
            const quote = quotes[index];
            const livePrice = Number(quote?.lp);
            const lotSize = Number(quote?.ls || contract.ls);
            if (quote?.stat !== 'Ok' || !isValidPrice(livePrice)) {
                throw new Error(`Live price unavailable for ${contract.tsym}; no entry orders were sent`);
            }
            if (!Number.isInteger(lotSize) || lotSize <= 0) {
                throw new Error(`Invalid exchange lot size for ${contract.tsym}; no entry orders were sent`);
            }
            return {
                role: roles[index],
                type: types[index],
                token: String(contract.token),
                symbol: String(contract.tsym),
                expiry: String(contract.exd || expiry),
                strike: types[index] === 'PE' ? Number(contract.strprc) : null,
                lotSize,
                requestedQuantity: lotSize * lots[index],
                openedQuantity: 0,
                quantity: 0,
                entryPrice: 0,
                ltp: livePrice,
                lastPriceAt: new Date().toISOString(),
                exitedQuantity: 0,
                exitPrice: 0,
                entryOrders: [],
                exitOrders: []
            } satisfies NiftyLeg;
        });
        return { positions, spot };
    }

    private filterMonthlyFutures(contracts: Contract[]): Contract[] {
        if (!Array.isArray(contracts)) return [];
        return contracts.filter(contract =>
            contract.exch === 'NFO'
            && (contract.name?.toUpperCase() === 'NIFTY' || contract.symname?.toUpperCase() === 'NIFTY')
            && contract.instname?.toUpperCase() === 'FUTIDX'
            && Boolean(contract.token)
            && Boolean(contract.tsym)
            && Number(contract.ls) > 0
            && Boolean(contract.exd || /^NIFTY\d{2}[A-Z]{3}\d{2}F$/i.test(contract.tsym || ''))
        );
    }

    private findOption(contracts: Contract[], expiry: string, strike: number): Contract {
        const match = contracts.find(contract =>
            Number(contract.strprc) === strike
            && this.contractHasExpiry(contract, expiry)
            && Boolean(contract.token)
            && Boolean(contract.tsym)
        );
        if (!match) throw new Error(`NSE contract master has no PE ${strike} for weekly expiry ${expiry}`);
        return match;
    }

    private contractHasExpiry(contract: Contract, expiry: string): boolean {
        if (contract.exd) return toDateKey(parseNseDate(contract.exd)) === toDateKey(parseNseDate(expiry));
        const match = /^NIFTY(\d{2}[A-Z]{3}\d{2})P\d+$/i.exec(contract.tsym || '');
        return Boolean(match && toDateKey(parseNseDate(
            `${match[1].slice(0, 2)}-${match[1].slice(2, 5)}-20${match[1].slice(5)}`
        )) === toDateKey(parseNseDate(expiry)));
    }

    private validateContract(contract: Contract, expiry: string | null, strike: number | null): void {
        if (contract.exch !== 'NFO' || !contract.token || !contract.tsym) {
            throw new Error('Exchange contract master returned an invalid NIFTY instrument');
        }
        if (expiry && !this.contractHasExpiry(contract, expiry)) {
            throw new Error(`Contract ${contract.tsym} does not match weekly expiry ${expiry}`);
        }
        if (strike !== null && Number(contract.strprc) !== strike) {
            throw new Error(`Contract ${contract.tsym} does not match requested PE strike ${strike}`);
        }
    }

    private async checkAvailableMargin(positions: NiftyLeg[]): Promise<void> {
        this.state.requiredMargin = 0;
        this.state.availableMargin = 0;
        try {
            const { required, available } = await this.getMarginValues(positions);
            this.state.requiredMargin = required;
            this.state.availableMargin = available;
            await this.log(null, 'info', `Margin: required ₹${required.toFixed(2)} | available ₹${available.toFixed(2)} (${this.state.config.MODE})`);
            if (available < required && this.state.config.MODE === 'LIVE') {
                throw new Error(`Insufficient margin: required ₹${required.toFixed(2)}, available ₹${available.toFixed(2)}`);
            }
            if (available < required) {
                await this.log(null, 'warning', `Virtual margin shortfall ignored: required ₹${required.toFixed(2)}, available ₹${available.toFixed(2)}`);
            }
        } catch (error) {
            if (this.state.config.MODE === 'VIRTUAL') {
                await this.log(null, 'warning', `Virtual margin check unavailable: ${error instanceof Error ? error.message : String(error)}`);
                return;
            }
            throw error;
        }
    }

    private async getMarginValues(positions: NiftyLeg[]): Promise<{ required: number; available: number }> {
        if (positions.length === 0) throw new Error('No NIFTY Futures positions are available for margin calculation');

        const orders = positions.map(position => ({
            exch: 'NFO',
            tsym: position.symbol,
            qty: String(position.requestedQuantity),
            prc: position.ltp.toFixed(2),
            prd: 'M',
            trantype: 'B',
            prctyp: 'LMT'
        }));
        const [marginResponse, limitsResponse]: any[] = await Promise.all([
            shoonya.getBasketMargin({ ...orders[0], basketlists: orders.slice(1) }),
            shoonya.getLimits()
        ]);
        if (marginResponse?.stat !== 'Ok' || limitsResponse?.stat !== 'Ok') {
            throw new Error(`Margin validation failed: ${marginResponse?.emsg || limitsResponse?.emsg || 'broker did not confirm available margin'}`);
        }

        const required = Number(marginResponse.basket_margin || marginResponse.margin_used);
        const available = Number(limitsResponse.cash || 0)
            + Number(limitsResponse.payin || 0)
            + Number(limitsResponse.collateral || limitsResponse.collat || 0);
        if (!Number.isFinite(required) || required <= 0 || !Number.isFinite(available)) {
            throw new Error('Broker returned invalid margin values');
        }
        return { required, available };
    }

    private async processEntry(run: NiftyRun): Promise<void> {
        for (const position of orderNiftyEntryLegs(run.positions)) {
            let entryOrder = position.entryOrders[0];
            if (entryOrder?.status === 'REJECTED') continue;
            if (!entryOrder) {
                entryOrder = {
                    tag: this.orderTag(run.weeklyExpiry, 'E', run.positions.indexOf(position)),
                    quantity: position.requestedQuantity,
                    status: 'INTENT'
                };
                position.entryOrders.push(entryOrder);
                await this.persistRun(run, 'ENTERING');
            }

            if (!entryOrder.orderId && entryOrder.status === 'UNKNOWN') {
                const orderbookMatch = await this.findBrokerOrder(entryOrder.tag);
                if (orderbookMatch?.norenordno) {
                    entryOrder.orderId = String(orderbookMatch.norenordno);
                    entryOrder.status = this.getTerminalOrderStatus(orderbookMatch.status) || 'ACCEPTED';
                    await this.persistRun(run, 'ENTERING');
                } else {
                    await this.logOnce(
                        `entry-unknown-${entryOrder.tag}`,
                        run.weeklyExpiry,
                        'error',
                        `Entry acknowledgement is unresolved for ${position.symbol}; duplicate submission is blocked`
                    );
                    break;
                }
            }

            if (!entryOrder.orderId && entryOrder.status === 'INTENT') {
                const orderbookMatch = await this.findBrokerOrder(entryOrder.tag);
                if (orderbookMatch?.norenordno) {
                    entryOrder.orderId = String(orderbookMatch.norenordno);
                    entryOrder.status = this.getTerminalOrderStatus(orderbookMatch.status) || 'ACCEPTED';
                    await this.persistRun(run, 'ENTERING');
                } else if (entryOrder.status !== 'INTENT') {
                    continue;
                } else {
                    entryOrder.status = 'UNKNOWN';
                    await this.persistRun(run, 'ENTERING');
                    const limitQuote = await shoonya.getMarketableLimitPrice(
                        'NFO',
                        position.token,
                        'B',
                        0.2
                    );
                    const orderParams = {
                        exchange: 'NFO',
                        tradingsymbol: position.symbol,
                        quantity: String(position.requestedQuantity),
                        discloseqty: '0',
                        price: limitQuote.price.toFixed(2),
                        product_type: 'M',
                        buy_or_sell: 'B',
                        price_type: 'LMT',
                        retention: 'DAY',
                        remarks: entryOrder.tag
                    };
                    let result: any;
                    try {
                        result = await shoonya.placeOrder(orderParams);
                    } catch (error) {
                        await this.log(run.weeklyExpiry, 'error', `Entry request outcome is unknown for ${position.symbol}; order will not be resubmitted`);
                        throw error;
                    }
                    if (result?.stat !== 'Ok') {
                        entryOrder.status = 'REJECTED';
                        await this.persistRun(run, 'ENTERING');
                        await this.log(run.weeklyExpiry, 'error', `Entry rejected for ${position.symbol}: ${result?.emsg || 'broker did not return an order ID'}`);
                        continue;
                    }
                    if (!result.norenordno) {
                        await this.logOnce(
                            `entry-no-id-${entryOrder.tag}`,
                            run.weeklyExpiry,
                            'error',
                            `Broker accepted the entry request for ${position.symbol} without an order ID; reconciliation is required and resubmission is blocked`
                        );
                        continue;
                    }
                    entryOrder.orderId = String(result.norenordno);
                    entryOrder.status = 'ACCEPTED';
                    await this.persistRun(run, 'ENTERING');
                    await this.log(run.weeklyExpiry, 'info', `Entry order accepted: BUY ${position.symbol}, quantity ${position.requestedQuantity}, order ${entryOrder.orderId}`);
                }
            }
        }

        await this.waitForOrderFills(run.positions.flatMap(position => position.entryOrders));
        const summaries = await this.collectOrderFills(run.positions.flatMap(position => position.entryOrders));
        let allFilled = true;
        for (const position of run.positions) {
            const order = position.entryOrders[0];
            const fill = order?.orderId ? summaries.get(order.orderId) : undefined;
            if (order) {
                order.filledQuantity = fill?.quantity || 0;
                order.averagePrice = fill?.averagePrice || 0;
            }
            const filledQuantity = Math.min(position.requestedQuantity, fill?.quantity || 0);
            position.openedQuantity = filledQuantity;
            position.quantity = filledQuantity;
            if (filledQuantity > 0 && fill?.averagePrice) {
                position.entryPrice = fill.averagePrice;
                position.ltp = fill.averagePrice;
                position.lastPriceAt = new Date().toISOString();
            }
            if (filledQuantity < position.requestedQuantity || !isValidPrice(position.entryPrice)) {
                allFilled = false;
            }
        }
        this.subscribeRunTokens(run);

        if (allFilled && run.positions.every(position => position.openedQuantity > 0)) {
            await this.persistRun(run, 'ACTIVE');
            this.state.status = 'ACTIVE';
            await this.log(run.weeklyExpiry, 'info', 'All three entry orders are confirmed filled; portfolio monitoring started');
            return;
        }

        const unresolvedEntry = run.positions.some(position =>
            position.entryOrders.some(order =>
                (order.status === 'INTENT' || order.status === 'UNKNOWN') && !order.orderId
            )
        );
        if (unresolvedEntry) {
            this.state.status = 'ENTERING';
            await this.logOnce(
                `entry-unresolved-${run.weeklyExpiry}`,
                run.weeklyExpiry,
                'error',
                'Entry order acknowledgement is unresolved; duplicate submission is blocked pending broker reconciliation'
            );
            return;
        }

        const orderbook = await shoonya.getOrderBookStrict();
        for (const position of run.positions) {
            const order = position.entryOrders[0];
            if (order?.orderId && position.openedQuantity < order.quantity) {
                const brokerOrder = orderbook.find(row => String(row.norenordno) === order.orderId);
                if (!brokerOrder) {
                    await this.logOnce(
                        `entry-order-missing-${order.orderId}`,
                        run.weeklyExpiry,
                        'error',
                        `Entry order ${order.orderId} is missing from Shoonya OrderBook; further entry/exit requests are blocked`
                    );
                    this.state.status = 'ENTERING';
                    return;
                }
                const brokerStatus = String(brokerOrder.status || '').toUpperCase();
                if (brokerStatus === 'COMPLETE' || brokerStatus === 'COMPLETED') {
                    await this.logOnce(
                        `entry-fill-delay-${order.orderId}`,
                        run.weeklyExpiry,
                        'error',
                        `Shoonya reports ${position.symbol} entry complete but trade fills are not yet reconciled`
                    );
                    this.state.status = 'ENTERING';
                    return;
                }
                if (brokerStatus === 'REJECTED') {
                    order.status = 'REJECTED';
                    continue;
                }
                if (['CANCELLED', 'CANCELED'].includes(brokerStatus)) {
                    order.status = 'CANCELLED';
                    continue;
                }
                if (!['OPEN', 'PENDING', 'TRIGGER_PENDING', 'PARTIAL', 'PARTIALLY_FILLED'].includes(brokerStatus)) {
                    await this.logOnce(
                        `entry-status-${order.orderId}-${brokerStatus}`,
                        run.weeklyExpiry,
                        'error',
                        `Unrecognized entry order status "${brokerStatus}" for ${position.symbol}; order reconciliation is blocked`
                    );
                    this.state.status = 'ENTERING';
                    return;
                }
                try {
                    await shoonya.cancelOrder(order.orderId);
                    order.status = 'CANCELLED';
                    await this.log(run.weeklyExpiry, 'warning', `Cancelled unfilled entry remainder for ${position.symbol}`);
                    await this.waitForOrderFills([order]);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    await this.log(run.weeklyExpiry, 'error', `Could not cancel pending entry for ${position.symbol}: ${message}`);
                    this.state.status = 'ENTERING';
                    await this.persistRun(run, 'ENTERING');
                    return;
                }
            }
        }
        const confirmed = await this.collectOrderFills(run.positions.flatMap(position => position.entryOrders));
        for (const position of run.positions) {
            const order = position.entryOrders[0];
            const fill = order?.orderId ? confirmed.get(order.orderId) : undefined;
            if (order) {
                order.filledQuantity = fill?.quantity || 0;
                order.averagePrice = fill?.averagePrice || 0;
            }
            position.openedQuantity = Math.min(position.requestedQuantity, fill?.quantity || 0);
            position.quantity = position.openedQuantity;
            if (position.openedQuantity > 0 && fill?.averagePrice) {
                position.entryPrice = fill.averagePrice;
                position.ltp = fill.averagePrice;
                position.lastPriceAt = new Date().toISOString();
            }
        }
        this.subscribeRunTokens(run);
        if (run.positions.some(position => position.openedQuantity > 0 && !isValidPrice(position.entryPrice))) {
            this.state.status = 'ENTERING';
            await this.persistRun(run, 'ENTERING');
            await this.logOnce(
                `entry-price-unavailable-${run.weeklyExpiry}`,
                run.weeklyExpiry,
                'error',
                'Filled entry quantity is missing an average execution price; the engine is waiting for trade-book reconciliation'
            );
            return;
        }
        if (run.positions.every(position => position.openedQuantity === 0)) {
            await this.persistRun(run, 'FAILED');
            this.state.activeRun = null;
            this.state.status = 'ARMED';
            await this.log(run.weeklyExpiry, 'error', 'No entry fills were confirmed; this expiry is marked complete to prevent duplicate orders');
            return;
        }

        await this.beginExit(run, 'ENTRY_INCOMPLETE');
        await this.processExit(run);
    }

    private async monitor(run: NiftyRun): Promise<void> {
        const now = new Date();
        const today = istDateKey(now);
        const expiryPassed = today > run.weeklyExpiry
            || (today === run.weeklyExpiry && istMinutes(now) >= 15 * 60);
        if (expiryPassed) {
            if (await this.isNseTradingSession(now)) {
                await this.beginExit(run, today === run.weeklyExpiry
                    ? 'WEEKLY_EXPIRY_15:00_IST'
                    : 'MISSED_EXPIRY_EXIT_RECOVERY');
                await this.processExit(run);
            }
            return;
        }
        if (!(await this.isNseTradingSession(now))) return;
        this.updateRunPnl(run);
        await this.persistRun(run, 'ACTIVE');
        await this.logStalePrices(run, now);
        this.observeExitThreshold(run);
    }

    private observeExitThreshold(run: NiftyRun): void {
        const previous = this.pendingExitConfirmation;
        const result = updateNiftyExitConfirmation(
            run.unrealizedPnl,
            this.state.config.PROFIT_TARGET,
            this.state.config.STOP_LOSS,
            Date.now(),
            EXIT_CONFIRMATION_MS,
            previous
        );
        this.pendingExitConfirmation = result.pending;

        if (!result.pending) {
            this.clearExitConfirmationTimer();
            return;
        }

        if (previous?.reason === result.pending.reason && previous.startedAt === result.pending.startedAt) return;

        this.clearExitConfirmationTimer();
        void this.log(
            run.weeklyExpiry,
            'warning',
            `${result.pending.reason} threshold reached; confirming it remains triggered for 10 seconds before exit`
        );
        this.exitConfirmationTimer = setTimeout(() => {
            void this.confirmExitThreshold(run);
        }, EXIT_CONFIRMATION_MS);
    }

    private async confirmExitThreshold(run: NiftyRun): Promise<void> {
        this.exitConfirmationTimer = null;
        if (this.state.activeRun !== run || this.state.status !== 'ACTIVE' || !this.pendingExitConfirmation) {
            this.pendingExitConfirmation = null;
            return;
        }

        const result = updateNiftyExitConfirmation(
            run.unrealizedPnl,
            this.state.config.PROFIT_TARGET,
            this.state.config.STOP_LOSS,
            Date.now(),
            EXIT_CONFIRMATION_MS,
            this.pendingExitConfirmation
        );
        this.pendingExitConfirmation = result.pending;
        if (!result.pending) return;
        if (!result.confirmedReason || this.isTicking) {
            this.exitConfirmationTimer = setTimeout(() => {
                void this.confirmExitThreshold(run);
            }, result.confirmedReason ? 250 : Math.max(1, EXIT_CONFIRMATION_MS - (Date.now() - result.pending!.startedAt)));
            return;
        }

        this.clearExitConfirmationTimer();
        this.isTicking = true;
        try {
            await this.beginExit(run, result.confirmedReason);
            await this.processExit(run);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.state.lastError = message;
            await this.log(run.weeklyExpiry, 'error', message);
        } finally {
            this.state.updatedAt = new Date().toISOString();
            this.emitState();
            this.isTicking = false;
        }
    }

    private clearExitConfirmationTimer(): void {
        if (this.exitConfirmationTimer) clearTimeout(this.exitConfirmationTimer);
        this.exitConfirmationTimer = null;
    }

    private startMarketDataListener(): void {
        if (this.marketDataListenerRegistered) return;
        this.marketDataListenerRegistered = true;
        void shoonya.startWebSocket(tick => {
            void this.handleMarketTick(tick).catch(error => {
                const message = error instanceof Error ? error.message : String(error);
                this.state.lastError = message;
                console.error('[NIFTY Weekly] WebSocket tick processing failed:', error);
                void this.log(this.state.activeRun?.weeklyExpiry || null, 'error', `WebSocket tick processing failed: ${message}`);
                this.emitState();
            });
        }).catch(error => {
            const message = error instanceof Error ? error.message : String(error);
            this.state.lastError = `Shoonya WebSocket failed: ${message}`;
            console.error('[NIFTY Weekly] Shoonya WebSocket startup failed:', error);
            void this.log(this.state.activeRun?.weeklyExpiry || null, 'error', this.state.lastError);
            this.emitState();
        });
    }

    private subscribeRunTokens(run: NiftyRun): void {
        const newTokens = run.positions
            .filter(position => position.quantity > 0)
            .map(position => `NFO|${position.token}`)
            .filter(token => !this.subscribedPositionTokens.has(token));
        if (newTokens.length === 0) return;

        this.startMarketDataListener();
        newTokens.forEach(token => this.subscribedPositionTokens.add(token));
        shoonya.subscribe(newTokens);
        void this.log(run.weeklyExpiry, 'info', `Subscribed to Shoonya WebSocket prices for ${newTokens.length} open NIFTY legs`);
    }

    private async handleMarketTick(tick: any): Promise<void> {
        const exchange = String(tick?.e || tick?.exch || '').toUpperCase();
        if (exchange && exchange !== 'NFO') return;

        const token = String(tick?.tk || '');
        const ltp = Number(tick?.lp);
        if (!token || !isValidPrice(ltp)) return;

        const run = this.state.activeRun;
        if (!run || this.state.status !== 'ACTIVE') return;
        const position = run.positions.find(leg => leg.token === token && leg.quantity > 0);
        if (!position) return;

        position.ltp = ltp;
        position.lastPriceAt = new Date().toISOString();
        this.stalePriceTokens.delete(token);
        this.updateRunPnl(run);
        this.observeExitThreshold(run);
        this.state.updatedAt = position.lastPriceAt;
        socketService.emit('nifty_weekly_price', {
            weeklyExpiry: run.weeklyExpiry,
            token,
            symbol: position.symbol,
            ltp,
            netPnl: run.netPnl,
            realizedPnl: run.realizedPnl,
            unrealizedPnl: run.unrealizedPnl,
            estimatedCharges: run.estimatedCharges,
            lastPriceAt: position.lastPriceAt
        });

    }

    private async logStalePrices(run: NiftyRun, now: Date): Promise<void> {
        for (const position of run.positions) {
            if (position.quantity <= 0) continue;
            const updatedAt = position.lastPriceAt ? Date.parse(position.lastPriceAt) : 0;
            const stale = !Number.isFinite(updatedAt) || now.getTime() - updatedAt > 60_000;
            if (stale && !this.stalePriceTokens.has(position.token)) {
                this.stalePriceTokens.add(position.token);
                await this.log(
                    run.weeklyExpiry,
                    'warning',
                    `No recent Shoonya WebSocket price for ${position.symbol}; live P&L and risk checks await a fresh tick`
                );
            }
        }
    }

    private async isNseTradingSession(now: Date): Promise<boolean> {
        const weekday = new Intl.DateTimeFormat('en-US', {
            timeZone: 'Asia/Kolkata',
            weekday: 'short'
        }).format(now);
        if (weekday === 'Sat' || weekday === 'Sun') return false;
        const minuteOfDay = istMinutes(now);
        if (minuteOfDay < 9 * 60 + 15 || minuteOfDay > 15 * 60 + 30) return false;
        const year = Number(istDateKey(now).slice(0, 4));
        const holidays = await nseService.getTradingHolidays(year);
        return !holidays.includes(istDateKey(now));
    }

    private async beginExit(run: NiftyRun, reason: string): Promise<void> {
        this.clearExitConfirmationTimer();
        this.pendingExitConfirmation = null;
        run.reason = reason;
        this.state.status = 'EXITING';
        await this.persistRun(run, 'EXITING');
        await this.log(run.weeklyExpiry, 'warning', `Portfolio exit triggered: ${reason}`);
    }

    private async processExit(run: NiftyRun): Promise<void> {
        if (!shoonya.isLoggedIn()) {
            this.state.status = 'EXITING';
            throw new Error('Shoonya disconnected; open positions remain persisted and will be retried after reconnect');
        }
        if (!(await this.isNseTradingSession(new Date()))) {
            this.state.status = 'EXITING';
            await this.logOnce(
                `exit-outside-market-${run.weeklyExpiry}`,
                run.weeklyExpiry,
                'warning',
                'Exit is queued until the next NSE trading session; no market order was sent outside market hours'
            );
            return;
        }

        if (run.mode === 'VIRTUAL') {
            await this.processVirtualExit(run);
            return;
        }

        for (const position of run.positions) {
            await this.refreshPositionFills(position);
            if (position.quantity <= 0) continue;

            const pending = position.exitOrders.find(order => order.status === 'INTENT' || order.status === 'ACCEPTED');
            if (pending) {
                if (!pending.orderId) {
                    const found = await this.findBrokerOrder(pending.tag);
                    if (!found?.norenordno) {
                        this.state.status = 'EXITING';
                        await this.logOnce(
                            `exit-unknown-${pending.tag}`,
                            run.weeklyExpiry,
                            'error',
                            `Exit acknowledgement unresolved for ${position.symbol}; no duplicate exit order will be sent`
                        );
                        continue;
                    }
                    pending.orderId = String(found.norenordno);
                    pending.status = 'ACCEPTED';
                    await this.persistRun(run, 'EXITING');
                }

                const orderbook = await shoonya.getOrderBookStrict();
                const brokerOrder = orderbook.find(order => String(order.norenordno) === pending.orderId);
                const brokerStatus = String(brokerOrder?.status || '').toUpperCase();
                if (!brokerOrder || ['OPEN', 'PENDING', 'TRIGGER_PENDING', 'PARTIAL', 'PARTIALLY_FILLED'].includes(brokerStatus)) {
                    try {
                        await shoonya.cancelOrder(pending.orderId);
                        pending.status = 'CANCELLED';
                        await this.log(run.weeklyExpiry, 'warning', `Cancelled unfilled exit remainder for ${position.symbol}`);
                        await this.waitForOrderFills([pending]);
                        await this.refreshPositionFills(position);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        await this.log(run.weeklyExpiry, 'error', `Exit remains pending for ${position.symbol}: ${message}`);
                        continue;
                    }
                } else if (['REJECTED'].includes(brokerStatus)) {
                    pending.status = 'REJECTED';
                    await this.waitForOrderFills([pending]);
                    await this.refreshPositionFills(position);
                } else if (['CANCELLED', 'CANCELED', 'COMPLETE', 'COMPLETED'].includes(brokerStatus)) {
                    pending.status = brokerStatus.startsWith('CANCEL') ? 'CANCELLED' : 'COMPLETE';
                    await this.waitForOrderFills([pending]);
                    await this.refreshPositionFills(position);
                    if (pending.status === 'COMPLETE' && (pending.filledQuantity || 0) < pending.quantity) {
                        await this.logOnce(
                            `exit-fill-delay-${pending.tag}`,
                            run.weeklyExpiry,
                            'error',
                            `Broker reports ${position.symbol} exit complete but trade fills are not yet reconciled; further orders are blocked`
                        );
                        continue;
                    }
                } else {
                    await this.logOnce(
                        `exit-status-${pending.tag}-${brokerStatus}`,
                        run.weeklyExpiry,
                        'error',
                        `Unrecognized broker order status "${brokerStatus}" for ${position.symbol}; retry is blocked`
                    );
                    continue;
                }
            }

            const unreconciledCompleteOrder = position.exitOrders.find(order =>
                order.status === 'COMPLETE' && (order.filledQuantity || 0) < order.quantity
            );
            if (unreconciledCompleteOrder) {
                await this.logOnce(
                    `exit-fill-delay-${unreconciledCompleteOrder.tag}`,
                    run.weeklyExpiry,
                    'error',
                    `Broker reports ${position.symbol} exit complete but trade fills are not yet reconciled; further orders are blocked`
                );
                continue;
            }
            if (position.quantity <= 0) continue;
            if (position.exitOrders.some(order => order.status === 'INTENT' && !order.orderId)) continue;

            const attempts = position.exitOrders.length;
            const exitOrder: BrokerOrder = {
                tag: this.orderTag(run.weeklyExpiry, `X${attempts}`, run.positions.indexOf(position)),
                quantity: position.quantity,
                status: 'INTENT'
            };
            position.exitOrders.push(exitOrder);
            await this.persistRun(run, 'EXITING');

            const limitQuote = await shoonya.getMarketableLimitPrice(
                'NFO',
                position.token,
                'S',
                0.2
            );
            const result: any = await shoonya.placeOrder({
                exchange: 'NFO',
                tradingsymbol: position.symbol,
                quantity: String(exitOrder.quantity),
                discloseqty: '0',
                price: limitQuote.price.toFixed(2),
                product_type: 'M',
                buy_or_sell: 'S',
                price_type: 'LMT',
                retention: 'DAY',
                remarks: exitOrder.tag
            });
            if (result?.stat !== 'Ok') {
                exitOrder.status = 'REJECTED';
                await this.persistRun(run, 'EXITING');
                await this.log(run.weeklyExpiry, 'error', `Exit order rejected for ${position.symbol}: ${result?.emsg || 'broker did not return an order ID'}`);
                continue;
            }
            if (!result.norenordno) {
                await this.logOnce(
                    `exit-no-id-${exitOrder.tag}`,
                    run.weeklyExpiry,
                    'error',
                    `Broker accepted the exit request for ${position.symbol} without an order ID; reconciliation is required and resubmission is blocked`
                );
                continue;
            }
            exitOrder.orderId = String(result.norenordno);
            exitOrder.status = 'ACCEPTED';
            await this.persistRun(run, 'EXITING');
            await this.log(run.weeklyExpiry, 'info', `Exit order accepted: SELL ${position.symbol}, quantity ${exitOrder.quantity}, order ${exitOrder.orderId}`);
            await this.waitForOrderFills([exitOrder]);
            await this.refreshPositionFills(position);
        }

        await this.updateRunPnl(run);
        const pricesReconciled = run.positions.every(position =>
            position.openedQuantity === 0
            || (isValidPrice(position.entryPrice)
                && (position.exitedQuantity === 0 || isValidPrice(position.exitPrice)))
        );
        if (run.positions.every(position => position.quantity === 0) && pricesReconciled) {
            run.completedAt = new Date().toISOString();
            await this.persistRun(run, 'COMPLETE');
            this.state.activeRun = null;
            this.state.status = this.state.enabled ? 'ARMED' : 'DISABLED';
            await this.log(run.weeklyExpiry, 'info', `Portfolio fully closed; final gross net P&L ₹${run.netPnl.toFixed(2)}; estimated charges ₹${run.estimatedCharges.toFixed(2)}`);
        } else if (run.positions.every(position => position.quantity === 0)) {
            this.state.status = 'EXITING';
            await this.persistRun(run, 'EXITING');
            await this.logOnce(
                `exit-price-unavailable-${run.weeklyExpiry}`,
                run.weeklyExpiry,
                'error',
                'All broker quantities are closed, but execution prices are incomplete; final net P&L is awaiting trade-book reconciliation'
            );
        } else {
            this.state.status = 'EXITING';
            await this.persistRun(run, 'EXITING');
        }
    }

    private async processVirtualExit(run: NiftyRun): Promise<void> {
        const openPositions = run.positions.filter(position => position.quantity > 0);
        const quotes = await Promise.all(openPositions.map(position =>
            shoonya.getQuotes('NFO', position.token) as Promise<any>
        ));
        const exitPrices = quotes.map((quote, index) => {
            const price = Number(quote?.lp);
            if (quote?.stat !== 'Ok' || !isValidPrice(price)) {
                throw new Error(`Live price unavailable for virtual exit of ${openPositions[index].symbol}; paper positions remain open`);
            }
            return price;
        });

        for (const [index, position] of openPositions.entries()) {
            const quantity = position.quantity;
            const price = exitPrices[index];
            position.ltp = price;
            position.exitPrice = price;
            position.exitedQuantity = position.openedQuantity;
            position.quantity = 0;
            position.exitOrders.push({
                tag: `PAPER-${run.weeklyExpiry.replace(/-/g, '')}-X${index}`,
                quantity,
                status: 'COMPLETE',
                filledQuantity: quantity,
                averagePrice: price
            });
            await this.log(
                run.weeklyExpiry,
                'info',
                `[VIRTUAL] Simulated SELL ${position.symbol}, quantity ${quantity}, at live quote ₹${price.toFixed(2)}`
            );
        }

        await this.updateRunPnl(run);
        run.completedAt = new Date().toISOString();
        await this.persistRun(run, 'COMPLETE');
        this.state.activeRun = null;
        this.state.status = this.state.enabled ? 'ARMED' : 'DISABLED';
        await this.log(
            run.weeklyExpiry,
            'info',
            `[VIRTUAL] Paper portfolio closed (${run.reason}); final gross net P&L ₹${run.netPnl.toFixed(2)}; estimated charges ₹${run.estimatedCharges.toFixed(2)}`
        );
    }

    private async refreshPositionFills(position: NiftyLeg): Promise<void> {
        const allOrders = [...position.entryOrders, ...position.exitOrders];
        const fills = await this.collectOrderFills(allOrders);
        const entry = position.entryOrders.reduce((total, order) => {
            const summary = order.orderId ? fills.get(order.orderId) : undefined;
            return {
                quantity: total.quantity + (summary?.quantity || 0),
                value: total.value + (summary?.quantity || 0) * (summary?.averagePrice || 0)
            };
        }, { quantity: 0, value: 0 });
        const exits = position.exitOrders.reduce((total, order) => {
            const summary = order.orderId ? fills.get(order.orderId) : undefined;
            return {
                quantity: total.quantity + (summary?.quantity || 0),
                value: total.value + (summary?.quantity || 0) * (summary?.averagePrice || 0)
            };
        }, { quantity: 0, value: 0 });
        position.openedQuantity = Math.min(position.requestedQuantity, entry.quantity);
        position.entryOrders.forEach(order => {
            const summary = order.orderId ? fills.get(order.orderId) : undefined;
            order.filledQuantity = summary?.quantity || 0;
            order.averagePrice = summary?.averagePrice || 0;
        });
        position.entryPrice = entry.quantity > 0 ? entry.value / entry.quantity : 0;
        position.exitOrders.forEach(order => {
            const summary = order.orderId ? fills.get(order.orderId) : undefined;
            order.filledQuantity = summary?.quantity || 0;
            order.averagePrice = summary?.averagePrice || 0;
        });
        position.exitedQuantity = Math.min(position.openedQuantity, exits.quantity);
        position.exitPrice = exits.quantity > 0 ? exits.value / exits.quantity : 0;
        position.quantity = Math.max(0, position.openedQuantity - position.exitedQuantity);
    }

    private async waitForOrderFills(orders: BrokerOrder[]): Promise<void> {
        for (let attempt = 0; attempt < FILL_POLL_ATTEMPTS; attempt += 1) {
            await this.collectOrderFills(orders);
            if (attempt + 1 < FILL_POLL_ATTEMPTS) {
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        }
    }

    private async collectOrderFills(orders: BrokerOrder[]): Promise<Map<string, { quantity: number; averagePrice: number }>> {
        const ids = new Set(orders.map(order => order.orderId).filter((value): value is string => Boolean(value)));
        if (ids.size === 0) return new Map();
        const tradeBook = await shoonya.getTradeBook() as TradeBookFill[];
        const grouped = new Map<string, TradeBookFill[]>();
        for (const fill of tradeBook) {
            const id = String(fill.norenordno || '');
            if (!ids.has(id)) continue;
            const rows = grouped.get(id) || [];
            rows.push(fill);
            grouped.set(id, rows);
        }
        return new Map(Array.from(grouped.entries()).map(([id, fills]) => [
            id,
            summarizeTradeBookFills(fills)
        ]));
    }

    private async findBrokerOrder(tag: string): Promise<any | undefined> {
        const orders = await shoonya.getOrderBookStrict();
        return orders.find(order => String(order.remarks || '') === tag);
    }

    private updateRunPnl(run: NiftyRun): void {
        const pnl = calculatePortfolioPnl(this.chargePositions(run));
        run.netPnl = pnl.netPnl;
        run.realizedPnl = pnl.realizedPnl;
        run.unrealizedPnl = pnl.unrealizedPnl;
        run.estimatedCharges = pnl.charges;
    }

    private chargePositions(run: NiftyRun) {
        return run.positions.map(position => ({
            type: position.type,
            entryPrice: position.entryPrice,
            ltp: position.ltp || position.entryPrice,
            openedQuantity: position.openedQuantity,
            exitedQuantity: position.exitedQuantity,
            exitPrice: position.exitPrice || position.entryPrice,
            entryOrderCount: position.entryOrders.filter(order => (order.filledQuantity || 0) > 0).length,
            exitOrderCount: position.exitOrders.filter(order => (order.filledQuantity || 0) > 0).length
        }));
    }

    private async persistRun(run: NiftyRun, status: string): Promise<void> {
        await db.updateNiftyWeeklyRun(run.weeklyExpiry, status, run);
        this.state.activeRun = run;
        this.state.status = status;
        this.state.updatedAt = new Date().toISOString();
        this.emitState();
    }

    private orderTag(expiry: string, action: string, index: number): string {
        return `NW${expiry.replace(/-/g, '').slice(2)}${action}${index}`;
    }

    private getTerminalOrderStatus(status: unknown): 'REJECTED' | 'CANCELLED' | 'COMPLETE' | undefined {
        const normalized = String(status || '').toUpperCase();
        if (normalized === 'REJECTED') return 'REJECTED';
        if (normalized === 'CANCELLED' || normalized === 'CANCELED') return 'CANCELLED';
        if (normalized === 'COMPLETE' || normalized === 'COMPLETED') return 'COMPLETE';
        return undefined;
    }

    private async log(expiry: string | null, level: string, message: string): Promise<void> {
        try {
            await db.addNiftyWeeklyLog(expiry, level, message);
        } catch (error) {
            console.error('[NIFTY Weekly] Failed to persist strategy log:', error);
        }
        socketService.emit('nifty_weekly_log', {
            weeklyExpiry: expiry,
            level,
            message,
            createdAt: new Date().toISOString()
        });
    }

    private async logOnce(key: string, expiry: string | null, level: string, message: string): Promise<void> {
        if (this.loggedEvents.has(key)) return;
        this.loggedEvents.add(key);
        await this.log(expiry, level, message);
    }

    private emitState(): void {
        this.state.updatedAt = new Date().toISOString();
        socketService.emit('nifty_weekly_state', this.getState());
    }
}

export const niftyWeeklyEngine = new NiftyWeeklyEngine();
