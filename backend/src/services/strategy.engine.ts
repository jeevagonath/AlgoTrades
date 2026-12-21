import { shoonya } from './shoonya.service';
import { db } from './supabase.service';
import { socketService } from './socket.service';
import { telegramService } from './telegram.service';
import * as fs from 'fs';
import * as path from 'path';
import { nseService } from './nse.service';
import cron from 'node-cron';
import { getCurrentWeekExpiry, getNextWeeklyExpiry } from './strategy.expiry';
import { summarizeTradeBookFills, type TradeBookFill, type TradeFillSummary } from './tradebook.reconcile';
import { findOptionAtStrike, getHedgeBuyStrike } from './strategy.strikes';
import { isDuplicateAdjustmentTarget } from './strategy.adjustments';

interface LegState {
    token: string;
    symbol: string;
    type: 'CE' | 'PE';
    side: 'BUY' | 'SELL';
    strike: string;
    entryPrice: number;
    ltp: number;
    quantity: number;
    tier?: number; // 1 or 2
    isAdjusted?: boolean; // Track if adjustment has been executed for this leg

    // If a leg is added dynamically (e.g., adjustment), we may not have websocket ltp yet.
    // This flag prevents peakProfit/peakLoss from reacting to that transition.
    isPnLSettling?: boolean;
    pnlSettlingSince?: number;
}


export type StrategyStatus = 'IDLE' | 'WAITING_FOR_EXPIRY' | 'EXIT_DONE' | 'ENTRY_DONE' | 'ACTIVE' | 'FORCE_EXITED';

interface StrategyState {
    status: StrategyStatus;
    isActive: boolean; // Legacy/Derived
    isVirtual: boolean;
    isPaused: boolean;

    isTradePlaced: boolean;
    selectedStrikes: LegState[];
    pnl: number;
    peakProfit: number;
    peakLoss: number;
    entryTime: string;
    exitTime: string;
    reEntryCutoffTime: string; // Cutoff time for re-entry eligibility (e.g., "13:45")
    targetPnl: number;
    stopLossPnl: number;
    telegramToken: string;
    telegramChatId: string;
    requiredMargin: number;
    availableMargin: number;
    monitoring: {
        profitTime: number; // Start timestamp
        lossTime: number;   // Start timestamp
        adjustments: Record<string, number>; // token -> start timestamp
        adjusted: Record<string, boolean>; // token -> already handled once
    };
    nextAction: string; // "Exit at 12:45 PM", "Target Hit", etc.
    engineActivity: string; // "Watching Spikes", "Waiting for Expiry", etc.
    lastHeartbeat: string; // ISO string

    // Re-entry feature fields
    positionEntryDate: string; // ISO date when position was taken (YYYY-MM-DD)
    reEntry: {
        isEligible: boolean;           // Can we re-enter today?
        hasReEntered: boolean;         // Have we already re-entered today?
        isReEntryTrade: boolean;       // Is the CURRENT active trade itself a re-entry? Blocks a 2nd re-entry.
        originalExitTime: string;      // When was the original exit
        originalExitReason: string;    // Why did we exit (target/sl/manual)
        positionAge: number;           // Days position was held before exit
        scheduledReEntryTime: string;  // When re-entry is scheduled (ISO timestamp)
        originalStrikes?: LegState[];  // [NEW] Stores the configuration of legs at exit for precise restoration
    };
}

class StrategyEngine {
    private state: StrategyState = {
        status: 'IDLE',
        isActive: false,
        isPaused: false,

        isVirtual: true, // Default to virtual mode for safety
        isTradePlaced: false,
        selectedStrikes: [],
        pnl: 0,
        peakProfit: 0,
        peakLoss: 0,
        entryTime: '12:59',
        exitTime: '12:45',
        reEntryCutoffTime: '13:45', // Default: 1:45 PM
        targetPnl: 2100,
        stopLossPnl: -1500,
        // Telegram credentials must come from DB / settings (no hardcoded defaults)
        telegramToken: '',
        telegramChatId: '',

        requiredMargin: 0,
        availableMargin: 0,
        monitoring: {
            profitTime: 0,
            lossTime: 0,
            adjustments: {},
            adjusted: {}
        },
        nextAction: 'Daily 9 AM Evaluation',
        engineActivity: 'Initializing',
        lastHeartbeat: new Date().toISOString(),

        // Initialize re-entry state
        positionEntryDate: '',
        reEntry: {
            isEligible: false,
            hasReEntered: false,
            isReEntryTrade: false,
            originalExitTime: '',
            originalExitReason: '',
            positionAge: 0,
            scheduledReEntryTime: ''
        }
    };

    private lastPnlUpdateTime: number = 0;
    private lastLoggedPnl: number | null = null;
    private PNL_UPDATE_INTERVAL = 5 * 60 * 1000;
    private isWebSocketStarted: boolean = false;
    private lastPositionSyncTime: number = 0;
    private POSITION_SYNC_INTERVAL = 60 * 60 * 1000; // 1 hour
    private hourlySyncTimer: NodeJS.Timeout | null = null;
    private reEntryTimer: NodeJS.Timeout | null = null; // Timer for re-entry scheduling
    private cachedUid: string | undefined;
    private isExiting: boolean = false;
    private isPlacingOrder: boolean = false;
    private adjustmentOrderTokens = new Set<string>();

    constructor() {
        this.initScheduler();
        this.startHourlyPositionSync();
    }

    async resume() {
        try {
            this.state.nextAction = 'Initializing...'; // Indicate startup in progress
            this.addLog('🔄 [System] Engine Startup: Initializing state...');

            // 1. Load basic state from DB
            const savedState: any = await db.getState();
            console.log('[DEBUG] Resume Loaded State:', JSON.stringify(savedState, null, 2));

            // Load UID from session DB if not already available
            const { data: sessionData } = await db.getSession();
            if (sessionData && sessionData.uid) {
                this.cachedUid = sessionData.uid;
                //this.addLog(`🔑 [System] Cached UID for DB operations: ${this.cachedUid}`);
            }

            if (savedState) {
                this.state.isVirtual = savedState.isVirtual !== undefined ? savedState.isVirtual : true;
                this.state.isPaused = savedState.isPaused !== undefined ? savedState.isPaused : false;
                this.state.targetPnl = savedState.targetPnl || 2100;
                this.state.stopLossPnl = savedState.stopLossPnl || -1500;
                this.state.entryTime = savedState.entryTime || '12:59';
                this.state.exitTime = savedState.exitTime || '15:15';
                this.state.reEntryCutoffTime = savedState.reEntryCutoffTime || '13:45';
                this.addLog(`📥[System] Loaded Settings: Entry = ${this.state.entryTime}, Exit = ${this.state.exitTime}, ReEntryVal = ${this.state.reEntryCutoffTime} `);

                this.state.pnl = savedState.pnl || 0;
                this.state.peakProfit = savedState.peakProfit || 0;
                this.state.peakLoss = savedState.peakLoss || 0;
                this.state.telegramToken = savedState.telegramToken || '';
                this.state.telegramChatId = savedState.telegramChatId || '';

                // Always sync credentials to telegramService (clears stale state if empty)
                console.log('[DEBUG] DB Telegram creds loaded:', {
                    telegramTokenPresent: !!this.state.telegramToken,
                    telegramChatIdPresent: !!this.state.telegramChatId
                });
                telegramService.setCredentials(this.state.telegramToken, this.state.telegramChatId);
                if (this.state.telegramToken && this.state.telegramChatId) {
                    console.log('Restoring Telegram credentials from saved state');
                }

                this.state.requiredMargin = savedState.requiredMargin || 0;
                this.state.availableMargin = savedState.availableMargin || 0;

                // Restore position entry date
                if (savedState.positionEntryDate) {
                    this.state.positionEntryDate = savedState.positionEntryDate;
                }
            }

            // 2. Load positions
            const positions = await db.getPositions();
            this.state.selectedStrikes = positions;
            this.addLog(`🔍[Debug] DB returned ${positions.length} positions: ${positions.map((p: any) => p.token).join(', ')} `);

            // 2.5. Fetch fresh LTP for existing positions via GetQuotes API
            if (positions.length > 0) {
                try {
                    this.addLog(`📊[System] Fetching live prices for ${positions.length} existing positions...`);
                    for (const leg of positions) {
                        try {
                            if (!leg.token || leg.token === 'null' || leg.token === 'undefined') {
                                this.addLog(`⚠️[Price] Skipping live price for ${leg.symbol} (Missing Token)`);
                                continue;
                            }
                            const quote: any = await shoonya.getQuotes('NFO', String(leg.token));
                            if (quote && quote.lp) {
                                leg.ltp = parseFloat(quote.lp);
                                //this.addLog(`✅[Price] ${leg.symbol}: LTP =₹${quote.lp}, Entry =₹${leg.entryPrice} `);
                            }
                        } catch (quoteErr) {
                            console.error(`[Strategy] GetQuote Error for ${leg.symbol}: `, quoteErr);
                            this.addLog(`⚠️[Price] Could not fetch LTP for ${leg.symbol}, using last known price`);
                        }
                    }
                    this.calculatePnL(); // Recalculate PnL with fresh LTPs
                    await db.syncPositions(positions, this.getUid()); // Update database with fresh LTPs
                } catch (err) {
                    console.error('[Strategy] GetQuotes Error on resume:', err);
                    this.addLog('⚠️ [System] Could not fetch initial LTPs, using stored prices');
                }
            }

            // 3. Determine Lifecycle State
            const isExpiry = await this.isExpiryDay();
            this.addLog(`🔍 [Debug] Is Expiry Day: ${isExpiry}`);
            const now = new Date();
            const istNow = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
            const currentMinutes = istNow.getHours() * 60 + istNow.getMinutes();

            const [entryH, entryM] = this.state.entryTime.split(':').map(Number);
            const [exitH, exitM] = this.state.exitTime.split(':').map(Number);
            const entryMinutes = entryH * 60 + entryM;
            const exitMinutes = exitH * 60 + exitM;

            if (positions.length > 0) {
                if (isExpiry) {
                    // Logic for Expiry Day recovery
                    const hasTodayExpiryPositions = await this.isPositionExpiryToday();

                    if (currentMinutes >= entryMinutes) {
                        if (exitMinutes > entryMinutes && currentMinutes >= exitMinutes) {
                            if (hasTodayExpiryPositions) {
                                // Past BOTH, and Exit was latest. Be flat.
                                this.addLog('⏰ [Recovery] Startup is past both entry and exit time. Squaring off today expiry positions...');
                                await this.exitAllPositions('Late Expiry Square-off');
                            } else {
                                this.addLog('⏰ [Recovery] Startup is past both entry and exit time, but current positions are for a later expiry. Keeping positions active.');
                                this.state.status = 'ACTIVE';
                                this.state.engineActivity = 'Monitoring Iron Condor';
                                this.state.nextAction = `Daily Exit at ${this.state.exitTime} `;
                            }
                        } else {
                            // Past Entry time. Should be in the trade or rolling over.
                            // If we have positions, we check status.
                            const currentStatus = savedState?.status || 'IDLE';
                            // Treat ENTRY_DONE as ACTIVE — server may have crashed during the 5-second
                            // transition between ENTRY_DONE and ACTIVE. Triggering rollover here would
                            // incorrectly exit live positions and re-enter, causing a double trade.
                            if (!hasTodayExpiryPositions && this.state.selectedStrikes.length > 0) {
                                this.addLog('⏰ [Recovery] Current positions are for a later expiry. Keeping them active instead of rerolling.');
                                this.state.status = 'ACTIVE';
                                this.state.engineActivity = 'Monitoring Iron Condor';
                                this.state.nextAction = `Daily Exit at ${this.state.exitTime} `;
                            } else if (currentStatus !== 'ACTIVE' && currentStatus !== 'ENTRY_DONE') {
                                this.addLog('⏰ [Recovery] Startup past entry time but not active. Triggering Rollover...');
                                await this.executeRolloverSequence();
                            } else {
                                this.state.status = 'ACTIVE';
                                this.state.engineActivity = 'Monitoring Iron Condor';
                                this.state.nextAction = `Daily Exit at ${this.state.exitTime} `;
                            }
                        }
                    } else if (currentMinutes >= exitMinutes) {
                        // Past Exit, but not yet at Entry.
                        if (hasTodayExpiryPositions) {
                            this.addLog('⏰ [Recovery] Startup past exit time. Squaring off today expiry positions...');
                            await this.exitAllPositions('Late Week Exit');
                        } else {
                            this.addLog('⏰ [Recovery] Startup past exit time, but current positions are for a later expiry. Keeping them active.');
                        }
                        // After exit or skip, we should be waiting for entry if there are no current today positions
                        if (!hasTodayExpiryPositions) {
                            this.state.status = 'ACTIVE';
                            this.state.engineActivity = 'Monitoring Iron Condor';
                            this.state.nextAction = `Daily Exit at ${this.state.exitTime} `;
                        } else {
                            this.state.status = 'WAITING_FOR_EXPIRY';
                            this.state.engineActivity = 'Waiting for Entry Time';
                            this.state.nextAction = `Entry at ${this.state.entryTime} `;
                        }
                    } else {
                        // Before both. Monitor old positions.
                        this.state.status = 'ACTIVE';
                        this.state.engineActivity = 'Monitoring Old Positions';
                        this.state.nextAction = `Daily Exit at ${this.state.exitTime} `;
                    }
                } else {
                    // Normal day. Just monitor.
                    this.state.status = 'ACTIVE';
                    this.state.engineActivity = 'Monitoring iron Condor';
                    this.state.nextAction = `Watching Target / SL`;
                }

                if (this.state.status === 'ACTIVE') {
                    this.state.isActive = true;
                    this.state.isTradePlaced = true;
                    this.calculatePnL();
                }
            } else {
                // No positions - Check if we should be in a trade already
                if (isExpiry) {
                    if (currentMinutes >= entryMinutes && (exitMinutes <= entryMinutes || currentMinutes < exitMinutes)) {
                        this.addLog('⏰ [Recovery] No positions found but past Entry Time. Triggering rollover...');
                        await this.executeRolloverSequence();
                    } else {
                        this.state.status = 'WAITING_FOR_EXPIRY';
                        this.state.engineActivity = 'Waiting for Entry Time';
                        this.state.nextAction = `Entry at ${this.state.entryTime} `;
                        this.addLog(`🔔[Strategy] Resumed: Waiting for ${this.state.entryTime}.`);
                    }
                } else {
                    this.state.status = 'IDLE';
                    this.state.engineActivity = 'Idle';
                    this.state.nextAction = 'Daily 9 AM Expiry Check';
                    this.addLog('💤 [Strategy] Resumed: Normal day. Status IDLE.');
                }
                this.state.isTradePlaced = false;
                this.state.isActive = false;

                // [RECOVERY] Check for pending re-entry
                if (savedState?.reEntry?.isEligible) {
                    // Case 1: Scheduled timer exists
                    if (savedState.reEntry.scheduledReEntryTime) {
                        const scheduledTime = new Date(savedState.reEntry.scheduledReEntryTime);
                        const now = new Date();

                        if (scheduledTime > now) {
                            const delay = scheduledTime.getTime() - now.getTime();
                            this.addLog(`♻️ [Recovery] Found pending re-entry scheduled at ${scheduledTime.toLocaleTimeString('en-IN')}`);

                            // Restore re-entry state
                            this.state.reEntry = savedState.reEntry;

                            // Set Status
                            this.state.status = 'IDLE';
                            this.state.engineActivity = 'Waiting for Re-Entry';
                            this.state.nextAction = `Re-Entry at ${scheduledTime.toLocaleTimeString('en-IN')}`;

                            // Restart Timer
                            this.scheduleReEntry(delay);
                        } else {
                            this.addLog(`⚠️ [Recovery] Missed past re-entry time (${scheduledTime.toLocaleTimeString('en-IN')}). Executing immediate re-entry...`);
                            this.state.reEntry = savedState.reEntry;
                            this.executeReEntry();
                        }
                    }
                    // Case 2: No time scheduled (Manual Override)
                    else {
                        this.addLog(`⚠️ [Recovery] Found eligible re-entry with MISSING schedule time. Treating as Manual Override -> Executing immediate re-entry.`);
                        this.state.reEntry = savedState.reEntry;
                        this.executeReEntry();
                    }
                }
            }

            // Send startup notification (only if Telegram credentials are configured)
            if (this.state.telegramToken && this.state.telegramChatId) {
                const startupMsg = `🚀 <b>Strategy Engine Resumed </b>\n` +
                    `Status: ${this.state.status}\n` +
                    `Activity: ${this.state.engineActivity}\n` +
                    `Mode: ${this.state.isVirtual ? 'VIRTUAL' : 'LIVE'}`;
                telegramService.sendMessage(startupMsg);
            }

            // 4. Initial sync, monitoring and scheduler
            this.startMonitoring();
            await this.syncToDb(true);
            this.initScheduler();

        } catch (err: any) {
            console.error('[Strategy] Failed to resume strategy:', err);
            this.addLog(`❌ [System] Resume Error: ${err.message || err}`);
            this.state.engineActivity = 'Resume Failed';
            this.state.nextAction = 'Check System Logs';
            this.state.status = 'IDLE'; // Fail-safe to IDLE
            await this.syncToDb(true); // Persist error state so UI shows it
        }
    }

    private schedulers: any[] = [];

    // Helper: Get current week expiry for expiry-day logic.
    private getCurrentWeekExpiry(expiries: string[]): string {
        return getCurrentWeekExpiry(expiries);
    }

    // Helper: Get trading expiry (always next week = 2nd in list)
    private getTradingExpiry(expiries: string[]): string {
        return getNextWeeklyExpiry(expiries);
    }

    // Helper: Parse expiry date string (e.g., "09-JAN-2026") to Date
    private parseExpiryDate(dateStr: string): Date {
        const months: { [key: string]: number } = {
            'JAN': 0, 'FEB': 1, 'MAR': 2, 'APR': 3, 'MAY': 4, 'JUN': 5,
            'JUL': 6, 'AUG': 7, 'SEP': 8, 'OCT': 9, 'NOV': 10, 'DEC': 11
        };
        const parts = dateStr.split('-');
        const day = parseInt(parts[0]);
        const month = months[parts[1].toUpperCase()]; // Handle case sensitivity
        const year = parseInt(parts[2]);
        return new Date(year, month, day);
    }

    private testDate: Date | null = null;

    public async setTestDate(dateStr: string | null) {
        if (dateStr) {
            this.testDate = this.parseExpiryDate(dateStr);
            this.addLog(`🧪 MOCK DATE SET: ${this.testDate.toDateString()}`);
        } else {
            this.testDate = null;
            this.addLog(`🧪 MOCK DATE REMOVED`);
        }
        await this.initScheduler();
    }

    // Helper: Check if dateStr matches today
    private isToday(dateStr: string): boolean {
        const today = this.testDate || new Date();
        const expiryDate = this.parseExpiryDate(dateStr);
        return today.toDateString() === expiryDate.toDateString();
    }

    private parseExpiryFromSymbol(symbol: string): string | null {
        const match = symbol.match(/(\d{1,2}[A-Z]{3}\d{2})/i);
        if (!match) return null;
        const raw = match[1].toUpperCase();
        const day = raw.slice(0, raw.length - 5).padStart(2, '0');
        const month = raw.slice(-5, -2);
        const year = `20${raw.slice(-2)}`;

        if (!/^\d{2}$/.test(day) || !/^[A-Z]{3}$/.test(month) || !/^\d{4}$/.test(year)) {
            return null;
        }

        return `${day}-${month}-${year}`;
    }

    private getPositionExpiry(): string | null {
        if (!this.state.selectedStrikes || this.state.selectedStrikes.length === 0) return null;
        return this.parseExpiryFromSymbol(this.state.selectedStrikes[0].symbol);
    }

    private async isPositionExpiryToday(): Promise<boolean> {
        const expiry = this.getPositionExpiry();
        if (!expiry) return false;
        return this.isToday(expiry);
    }

    // Helper: Check if today is expiry day
    private async isExpiryDay(): Promise<boolean> {
        const expiries = await this.getAvailableExpiries();
        if (expiries.length === 0) return false;
        const currentExpiry = this.getCurrentWeekExpiry(expiries);
        return this.isToday(currentExpiry);
    }

    private async initScheduler() {
        this.schedulers.forEach(s => s.stop());
        this.schedulers = [];

        const tzOption = { timezone: 'Asia/Kolkata' };
        this.addLog('⚙️ [Scheduler] Initializing engine timers (IST)...');

        // 1. Daily Reset at 9:00 AM
        this.schedulers.push(cron.schedule('0 9 * * *', async () => {
            this.addLog('🌅 [System] Daily 9 AM Reset - evaluating today...');
            const isExpiry = await this.isExpiryDay();

            // Clear re-entry state for new day
            // NOTE: isReEntryTrade is intentionally preserved here so that if the re-entry
            // trade carries over into the next day, detectAndScheduleReEntry will still
            // know it is a re-entry trade and refuse to fire a second re-entry.
            const wasReEntryTrade = this.state.reEntry.isReEntryTrade;
            this.state.reEntry = {
                isEligible: false,
                hasReEntered: false,
                isReEntryTrade: wasReEntryTrade, // Preserve across the midnight boundary
                originalExitTime: '',
                originalExitReason: '',
                positionAge: 0,
                scheduledReEntryTime: ''
            };

            // Clear any pending re-entry timer
            if (this.reEntryTimer) {
                clearTimeout(this.reEntryTimer);
                this.reEntryTimer = null;
            }

            // Run database cleanup (delete logs/alerts older than 30 days)
            try {
                this.addLog('🧹 [Cleanup] Running daily database cleanup...');
                const logsResult = await db.cleanupOldLogs();
                const alertsResult = await db.cleanupOldAlerts();
                const pnlResult = await db.cleanupPnlSnapshots();

                if (logsResult.success || alertsResult.success || pnlResult.success) {
                    const totalDeleted = (logsResult.deletedCount || 0) + (alertsResult.deletedCount || 0) + (pnlResult.deletedCount || 0);
                    this.addLog(`🧹 [Cleanup] Completed: ${totalDeleted} old records deleted`);
                }
            } catch (err) {
                console.error('[Cleanup] Database cleanup failed:', err);
            }

            if (this.state.selectedStrikes.length > 0) {
                this.addLog(`⚠️ [System] Active positions found during 9 AM reset. Skipping status reset.`);
                // Maintain ACTIVE status if it was active, or force it if we have positions
                if (this.state.status !== 'ACTIVE') {
                    this.state.status = 'ACTIVE';
                }
                this.state.engineActivity = 'Monitoring Overnight/Existing Positions';
                this.state.nextAction = 'Continuing Strategy Leg Monitoring';
            } else if (isExpiry) {
                this.state.status = 'WAITING_FOR_EXPIRY';
                this.state.engineActivity = 'Waiting for Entry Sequence';
                this.state.nextAction = `Entry at ${this.state.entryTime}`;
                telegramService.sendMessage('🔔 <b>Expiry Day Detected</b>\nAutomated rollover sequence armed.');
            } else {
                this.state.status = 'IDLE';
                this.state.engineActivity = 'Watching for Expiry Day';
                this.state.nextAction = 'Next 9 AM Check';
                telegramService.sendMessage('🌅 <b>Daily Strategy Reset</b>\nEngine is idle and waiting for expiry day.');
            }

            await this.syncToDb(true);
            await this.initScheduler();
        }, tzOption));

        // 1.5. Daily 9:15 AM — Fetch NSE nifty-contracts and save expiry dates to DB
        this.schedulers.push(cron.schedule('15 9 * * *', async () => {
            this.addLog('🕘 [Scheduler] 9:15 AM — Fetching NSE expiry dates from nifty-contracts...');
            const success = await this.triggerExpirySync();
            if (success) {
                this.addLog('✅ [Scheduler] 9:15 AM expiry sync completed successfully');
            } else {
                this.addLog('⚠️ [Scheduler] 9:15 AM expiry sync failed or was skipped');
            }
        }, tzOption));

        // 1.6. Automated Expiry Sync from NSE (Hourly from 9:08 AM — backup/refresh)
        this.schedulers.push(cron.schedule('8 9-15 * * *', async () => {
            await this.triggerExpirySync();
        }, tzOption));

        // 1.8. Periodic Margin Check & PnL Monitor (Weekdays 9:10 AM - 3:35 PM, Every 1 minute)
        this.schedulers.push(cron.schedule('*/1 9-15 * * 1-5', async () => {
            // This updates margins, recalculates PnL, and checks SL/Target
            await this.monitorPnL();
        }, tzOption));

        const isExpiry = await this.isExpiryDay();
        if (!isExpiry) return;

        // --- EXPIRY DAY ACTIONS ---

        // 2. Daily Exit at exitTime (On Expiry Day Only)
        const [exitH, exitM] = this.state.exitTime.split(':').map(Number);
        this.schedulers.push(cron.schedule(`${exitM} ${exitH} * * *`, async () => {
            if (this.state.selectedStrikes.length > 0) {
                const isSameExpiry = await this.isPositionExpiryToday();
                if (!isSameExpiry) {
                    this.addLog(`⏰ [System] Exit time reached (${this.state.exitTime}) but current positions are for a later expiry. Skipping same-day expiry exit.`);
                    return;
                }
            }
            this.addLog(`⏰ [System] Daily Exit Time reached (${this.state.exitTime}). Squaring off...`);
            await this.exitAllPositions(`Daily Exit Time reached`);
        }, tzOption));

        // Unified Rollover at entryTime
        const [entryH, entryM] = this.state.entryTime.split(':').map(Number);
        this.schedulers.push(cron.schedule(`${entryM} ${entryH} * * *`, async () => {
            this.addLog(`🚀 [Expiry] Entry Time reached (${this.state.entryTime}). Starting rollover sequence...`);
            await this.executeRolloverSequence();
        }, tzOption));
    }

    private async executeRolloverSequence() {
        // 1. Exit current positions if any
        if (this.state.selectedStrikes.length > 0) {
            this.addLog('📤 [Rollover] Clearing existing positions...');
            await this.exitAllPositions('Expiry Rollover');
        }

        this.state.status = 'EXIT_DONE';
        this.state.engineActivity = 'Selecting Strikes...';
        await this.syncToDb(true);

        // 2. Select New Strikes
        this.addLog('🎯 [Rollover] Selecting new strikes...');
        await this.selectStrikes();

        // 3. Place New Orders
        this.state.engineActivity = 'Placing Orders...';
        this.state.nextAction = 'Verifying Execution';
        const res = await this.placeOrder();

        if (res && res.status === 'success') {
            this.state.status = 'ENTRY_DONE';
            this.state.engineActivity = 'Verifying Entry';
            this.state.nextAction = 'Transition to ACTIVE';
            await this.syncToDb(true);

            setTimeout(async () => {
                this.state.status = 'ACTIVE';
                this.state.engineActivity = 'Monitoring Iron Condor';
                this.state.nextAction = `Daily Exit at ${this.state.exitTime}`;
                await this.syncToDb(true);
                this.addLog('✅ [System] Rollover Complete. ACTIVE Monitoring.');
            }, 5000);
        } else {
            this.state.status = 'FORCE_EXITED';
            this.state.engineActivity = 'Entry Failed';
            this.state.nextAction = 'Manual Reset Required';
            await this.syncToDb(true);
            this.addLog('❌ [System] Rollover Failed at Entry stage.');
        }
    }

    public async updateSettings(settings: {
        entryTime?: string,
        exitTime?: string,
        reEntryCutoffTime?: string,
        targetPnl?: number,
        stopLossPnl?: number,
        telegramToken?: string,
        telegramChatId?: string,
        isVirtual?: boolean
    }) {
        // Log incoming settings for traceability
        this.addLog(`⚙️ [Settings] Incoming update: ${JSON.stringify(settings)}`);

        // Use explicit property presence checks to allow falsy values (e.g., empty strings)
        if (Object.prototype.hasOwnProperty.call(settings, 'entryTime')) {
            this.state.entryTime = String(settings.entryTime || '12:59');
        }
        if (Object.prototype.hasOwnProperty.call(settings, 'exitTime')) {
            this.state.exitTime = String(settings.exitTime || '15:15');
        }
        if (Object.prototype.hasOwnProperty.call(settings, 'reEntryCutoffTime')) {
            this.state.reEntryCutoffTime = String(settings.reEntryCutoffTime || '13:45');
        }
        if (Object.prototype.hasOwnProperty.call(settings, 'targetPnl')) {
            this.state.targetPnl = Number(settings.targetPnl) || this.state.targetPnl;
        }
        if (Object.prototype.hasOwnProperty.call(settings, 'stopLossPnl')) {
            this.state.stopLossPnl = Number(settings.stopLossPnl) || this.state.stopLossPnl;
        }
        if (Object.prototype.hasOwnProperty.call(settings, 'telegramToken')) {
            this.state.telegramToken = typeof settings.telegramToken === 'string'
                ? settings.telegramToken.trim()
                : '';
        }
        if (Object.prototype.hasOwnProperty.call(settings, 'telegramChatId')) {
            this.state.telegramChatId = typeof settings.telegramChatId === 'string'
                ? settings.telegramChatId.trim()
                : '';
        }
        if (Object.prototype.hasOwnProperty.call(settings, 'isVirtual')) {
            this.state.isVirtual = Boolean(settings.isVirtual);
        }

        if (this.state.telegramToken && this.state.telegramChatId) {
             console.log('Updating Telegram credentials from settings update');
            telegramService.setCredentials(this.state.telegramToken, this.state.telegramChatId);
        } else {
             console.log('Clearing Telegram credentials due to missing token/chatId in settings update');
            telegramService.setCredentials('', '');
        }

        await db.updateState(this.state, this.getUid());
        this.initScheduler();
        this.addLog(`Strategy settings updated. Entry: ${this.state.entryTime}, Exit: ${this.state.exitTime}, Re-Entry Cutoff: ${this.state.reEntryCutoffTime}, Target: ${this.state.targetPnl}, SL: ${this.state.stopLossPnl}, Mode: ${this.state.isVirtual ? 'Virtual' : 'LIVE'}`);
    }

    public getState() {
        return this.state;
    }

    public async setEngineActivity(activity: string) {
        this.state.engineActivity = activity;
        await this.syncToDb(true);
        this.addLog(`🛠️ [Manual] Engine Activity overridden to: ${activity}`);
    }

    public async setStatus(status: StrategyStatus) {
        this.state.status = status;
        await this.syncToDb(true);
        this.addLog(`🛠️ [Manual] Engine Status overridden to: ${status}`);
    }

    public async getAvailableExpiries() {
        try {
            // Prefer the latest NSE data so target expiry follows the live chain.
            const liveExpiries = await nseService.getExpiries('NIFTY');
            if (liveExpiries && liveExpiries.length > 0) {
                const normalized = liveExpiries
                    .map((value: string) => value?.trim().toUpperCase())
                    .filter((value: string) => Boolean(value));

                if (normalized.length > 0) {
                    return normalized;
                }
            }

            // Fallback to manual expiries from database if NSE data is unavailable.
            const manualExpiries = await db.getManualExpiries();
            if (manualExpiries && manualExpiries.length > 0) {
                return manualExpiries;
            }

            console.error('[Strategy] No expiries found from NSE or database.');
            this.addLog('⚠️ [Strategy] No expiries found from NSE or database.');
            console.warn('[Strategy] Please add expiry dates in Settings → Manual Expiry Dates');
            return [];
        } catch (e) {
            console.error('Error fetching expiries:', e);
            this.addLog(`❌ [Strategy] Error fetching expiries: ${e}`);
            return [];
        }
    }

    private formatExpiry(dateStr: string) {
        // Input: "13-JAN-2026"
        // Output: "13JAN26"
        const parts = dateStr.split('-');
        if (parts.length < 3) return dateStr;
        const day = parts[0];
        const month = parts[1].toUpperCase();
        const year = parts[2].substring(parts[2].length - 2);
        return `${day}${month}${year}`;
    }

    private getUid(): string | undefined {
        const session = shoonya.getSessionDetails();
        return session?.uid || session?.actid || this.cachedUid;
    }

    private addLog(msg: string) {
        //console.log(`[Strategy] ${msg}`);
        db.addLog(msg, this.getUid());
        socketService.emit('system_log', {
            time: new Date().toLocaleTimeString('en-GB', { hour12: false }),
            msg
        });
    }


    public async selectStrikes(expiryDate?: string) {
        if (!shoonya.isLoggedIn()) {
            throw new Error('Shoonya session expired or not logged in. Please login again.');
        }

        try {
            // 1. Get all available expiries
            const expiries = await this.getAvailableExpiries();
            if (expiries.length === 0) {
                throw new Error('No expiries available');
            }

            // 2. Determine Target Expiry
            // If explicit expiry provided, use it. Otherwise, default to the next weekly expiry.
            let targetExpiry = expiryDate;

            if (!targetExpiry) {
                targetExpiry = this.getTradingExpiry(expiries);
                this.addLog(`🎯 Auto - selecting NEXT WEEK expiry: ${targetExpiry} from ${expiries.join(', ')}`);
            } else {
                this.addLog(`♻️ [Re-Entry] Using supplied expiry: ${targetExpiry}`);
            }

            if (!targetExpiry) {
                throw new Error(`Cannot select strikes because no target expiry is available from expiries: ${expiries.join(', ')}`);
            }

            // Send Telegram notification
            telegramService.sendMessage(
                `🎯 <b>Strike Selection Started </b>\n` +
                `Expiry: ${targetExpiry}\n` +
                `selecting 8-leg Iron Condor...`
            );

            // 3. Get NIFTY Spot to find candidates
            const spot: any = await shoonya.getQuotes('NSE', '26000'); // Nifty 50 Index token
            const spotPrice = parseFloat(spot.lp);
            //console.log(`[Strategy] Nifty Spot: ${spotPrice}`);

            // 4. GET ACTUAL OPTION CHAIN around spot
            // Round spot to nearest 50 for Nifty ATM
            const atmStrike = Math.round(spotPrice / 50) * 50;
            const formattedDate = this.formatExpiry(targetExpiry);

            // CONSTRUCT ATM SYMBOL MANUALLY (No searchScrip used for this)
            const anchorTsym = `NIFTY${formattedDate}C${atmStrike}`;
            //console.log(`[Strategy] Using manual anchor: ${anchorTsym} at ${atmStrike}...`);

            let chain: any[] = await shoonya.getOptionChain('NFO', anchorTsym, atmStrike, 50) as any[];
            if (!chain || chain.length === 0) throw new Error('Failed to fetch option chain');

            // 4. FETCH LIVE QUOTES for all relevant strikes in the chain
            // We need a broad enough range to find ₹150, ₹75, and ₹10 premiums.
            //console.log(`[Strategy] Fetching live quotes for ${chain.length} strikes...`);
            const quotes: any[] = [];
            for (const item of chain) {
                try {
                    const q: any = await shoonya.getQuotes('NFO', item.token);
                    if (q && q.lp) {
                        const lp = parseFloat(q.lp);
                        // Sanity guard: NFO option premiums are never >₹5000.
                        // If lp looks like an index spot price (e.g. 23000+), it is a
                        // Shoonya API glitch — reject it so it never becomes an entryPrice.
                        if (lp > 5000) {
                            console.warn(`[selectStrikes] ⚠️ Suspicious LTP ₹${lp} for ${item.tsym} (token ${item.token}) — skipping (possible spot price contamination)`);
                            this.addLog(`⚠️ [selectStrikes] Skipped ${item.tsym}: LTP ₹${lp} looks like spot price, not an option premium`);
                            continue;
                        }
                        quotes.push({ ...item, lp, ls: q.ls });
                    }
                } catch (e) {
                    console.warn(`[Strategy] Failed to fetch quote for ${item.tsym}`);
                }
            }

            if (quotes.length === 0) throw new Error('Failed to fetch any live quotes');

            const getBestMatch = (type: 'CE' | 'PE', target: number, excludeTokens: string[]) => {
                const matches = quotes.filter(q => q.optt === type && !excludeTokens.includes(q.token));
                if (matches.length === 0) return null;
                return matches.reduce((prev, curr) =>
                    (Math.abs(prev.lp - target) < Math.abs(curr.lp - target) ? prev : curr)
                );
            };

            const selectedLegs: LegState[] = [];
            const usedTokens: string[] = [];

            // Helper to add leg safely
            const addLeg = (picked: any, side: 'BUY' | 'SELL', tier: number) => {
                if (!picked) return;
                const leg = this.mapToLeg(picked, side, picked.lp, tier);
                selectedLegs.push(leg);
                usedTokens.push(picked.token);
                //console.log(`[Selection] ${side} ${picked.tsym} at ₹${picked.lp} (Strike: ${picked.strprc})`);
            };

            const getExactOptionQuote = async (type: 'CE' | 'PE', strike: number): Promise<any> => {
                let option = findOptionAtStrike(quotes, type, strike);
                if (option?.token && Number.isFinite(Number(option.lp)) && Number(option.lp) > 0 && Number(option.lp) <= 5000) {
                    return option;
                }

                const retryDeadline = Date.now() + 30_000;
                let lastRetryError = `${type} ${strike} was not present in the option chain`;

                while (Date.now() < retryDeadline) {
                    const contract = findOptionAtStrike(chain, type, strike);
                    if (contract?.token) {
                        try {
                            const quote: any = await shoonya.getQuotes('NFO', String(contract.token));
                            const lp = Number(quote?.lp);
                            if (Number.isFinite(lp) && lp > 0 && lp <= 5000) {
                                return { ...contract, lp, ls: quote.ls };
                            }
                            lastRetryError = `Shoonya returned an invalid quote for ${type} ${strike}`;
                        } catch (error) {
                            lastRetryError = error instanceof Error ? error.message : String(error);
                        }
                    } else if (contract) {
                        lastRetryError = `${type} ${strike} was returned without a token`;
                    }

                    this.addLog(`⚠️ [selectStrikes] Retrying exact ${type} ${strike} contract and quote.`);
                    await new Promise(resolve => setTimeout(resolve, 1000));

                    try {
                        chain = await shoonya.getOptionChain('NFO', anchorTsym, atmStrike, 50) as any[];
                        chain = chain || [];
                        if (!findOptionAtStrike(chain, type, strike)) {
                            lastRetryError = `${type} ${strike} was not present in the refreshed option chain`;
                        }
                    } catch (error) {
                        lastRetryError = error instanceof Error ? error.message : String(error);
                    }
                }

                throw new Error(`Could not resolve the exact ${type} ${strike} strike, token, and quote within 30 seconds. Last issue: ${lastRetryError}`);
            };

            const addPremiumSpread = async (type: 'CE' | 'PE') => {
                const sellLeg = getBestMatch(type, 150, usedTokens);
                if (!sellLeg) {
                    throw new Error(`Could not select the ${type} sell leg near the ₹150 premium target`);
                }

                const buyStrike = getHedgeBuyStrike(type, parseFloat(sellLeg.strprc));
                const buyLeg = await getExactOptionQuote(type, buyStrike);
                addLeg(sellLeg, 'SELL', 1);
                addLeg(buyLeg, 'BUY', 1);
            };

            // TIER 1: Sell near ₹150, then buy the exact 50-point hedge.
            await addPremiumSpread('CE');
            await addPremiumSpread('PE');

            // TIER 2 LOGIC (75-75 Spreads)
            // 5. CE Sell @ 75
            const ce75 = getBestMatch('CE', 75, usedTokens);
            addLeg(ce75, 'SELL', 2);

            // 6. CE Hedge @ 7
            const ce7 = getBestMatch('CE', 10, usedTokens);
            addLeg(ce7, 'BUY', 2);

            // 7. PE Sell @ 75
            const pe75 = getBestMatch('PE', 75, usedTokens);
            addLeg(pe75, 'SELL', 2);

            // 8. PE Hedge @ 7
            const pe7 = getBestMatch('PE', 10, usedTokens);
            addLeg(pe7, 'BUY', 2);

            this.state.selectedStrikes = selectedLegs;

            // A fresh position set must not inherit adjustment guards or timers
            // from a previous trade that may have used the same option tokens.
            this.state.monitoring = {
                profitTime: 0,
                lossTime: 0,
                adjustments: {},
                adjusted: {}
            };
            this.adjustmentOrderTokens.clear();

            // Reset peak values for new positions
            this.state.peakProfit = 0;
            this.state.peakLoss = 0;
            this.state.pnl = 0;

            // Fetch real-time LTP via GetQuotes API before WebSocket updates.
            // This also corrects entryPrice if the first fetch returned a bad value (spot contamination).
            try {
                for (const leg of selectedLegs) {
                    try {
                        const quote: any = await shoonya.getQuotes('NFO', leg.token);
                        if (quote && quote.lp) {
                            const verifiedLtp = parseFloat(quote.lp);
                            // Same >5000 guard: if the second call also returns a bad price, keep old value
                            if (verifiedLtp > 5000) {
                                console.warn(`[selectStrikes] ⚠️ Verification GetQuotes also returned suspicious LTP ₹${verifiedLtp} for ${leg.symbol} — keeping original entryPrice`);
                                this.addLog(`⚠️ [selectStrikes] Verification LTP ₹${verifiedLtp} for ${leg.symbol} is suspicious — NOT updating entryPrice`);
                                continue;
                            }
                            // Update BOTH ltp and entryPrice so they are always consistent
                            leg.ltp = verifiedLtp;
                            leg.entryPrice = verifiedLtp;
                            this.addLog(`📊 Initial LTP for ${leg.symbol}: ₹${verifiedLtp} (Entry set to: ₹${verifiedLtp})`);
                        }
                    } catch (quoteErr) {
                        console.error(`[Strategy] GetQuote Error for ${leg.symbol}:`, quoteErr);
                    }
                }
                this.calculatePnL(); // Recalculate PnL with real LTPs
            } catch (err) {
                console.error('[Strategy] GetQuotes Error:', err);
                this.addLog('⚠️ Could not fetch initial LTP, using entry prices');
            }

            this.startMonitoring();
            if (this.state.isVirtual) {
                await db.syncPositions(selectedLegs, this.getUid());
            }
            await this.syncToDb(true);

            const ceLegs = selectedLegs.filter(l => l.type === 'CE').map(l => `${l.side} ${l.strike}`).join(', ');
            const peLegs = selectedLegs.filter(l => l.type === 'PE').map(l => `${l.side} ${l.strike}`).join(', ');
            telegramService.sendMessage(`🎯 <b>Strikes Selected</b>\nExpiry: ${targetExpiry}\nCE: ${ceLegs}\nPE: ${peLegs}`);

            return selectedLegs;
        } catch (err) {
            console.error('[Strategy] Selection Error:', err);
            throw err;
        }
    }

    private mapToLeg(picked: any, side: 'BUY' | 'SELL', targetPrice: number, tier: number): LegState {
        return {
            token: picked.token,
            symbol: picked.tsym,
            type: picked.optt as 'CE' | 'PE',
            side,
            strike: picked.strprc,
            entryPrice: targetPrice,
            ltp: targetPrice,
            quantity: picked.ls ? parseFloat(picked.ls) : 75,
            tier
        };
    }

    private async checkMargin(legs: LegState[]): Promise<boolean> {
        // Removed early return for Virtual Mode to allow debugging/logging of margin calls
        // if (this.state.isVirtual) return true;

        try {
            this.addLog('🔍 Checking Margin Requirements...');

            // Prepare Order List
            const orders = legs.map(leg => ({
                exch: 'NFO',
                tsym: leg.symbol,
                qty: leg.quantity.toString(),
                prc: (leg.entryPrice || 0).toString(),
                prd: 'M',
                trantype: leg.side === 'BUY' ? 'B' : 'S',
                prctyp: 'LMT'
            }));

            if (orders.length === 0) return true;

            const primaryOrder = orders[0];
            const otherOrders = orders.slice(1);

            const payload = {
                ...primaryOrder,
                basketlists: otherOrders.length > 0 ? otherOrders : undefined
            };

            const marginRes: any = await shoonya.getBasketMargin(payload);

            if (marginRes.stat !== 'Ok') {
                const msg = `❌ Margin Check Failed: API Error - ${marginRes.emsg || 'Unknown error'}`;
                this.addLog(msg);
                telegramService.sendMessage(msg);
                return false;
            }

            const limitsRes: any = await shoonya.getLimits();
            if (limitsRes.stat !== 'Ok') {
                const msg = `❌ Margin Check Failed: Limits API Error - ${limitsRes.emsg || 'Unknown error'}`;
                this.addLog(msg);

                if (this.state.isVirtual) {
                    this.addLog('⚠️ [Virtual] Margin check failed but ignored.');
                    return true;
                }

                telegramService.sendMessage(msg);
                return false;
            }

            // Parse numeric values (Shoonya returns strings)
            // Note: basket_margin field might vary, checking expected keys
            const requiredMargin = parseFloat(marginRes.basket_margin || marginRes.margin_used || '0');
            const cash = parseFloat(limitsRes.cash || '0');
            const payin = parseFloat(limitsRes.payin || '0');
            const collateral = parseFloat(limitsRes.collateral || limitsRes.collat || '0');

            const availableMargin = cash + payin + collateral;

            this.addLog(`💰 Margin: Required ₹${requiredMargin.toFixed(0)} | Avail ₹${availableMargin.toFixed(0)}`);

            this.state.requiredMargin = requiredMargin;
            this.state.availableMargin = availableMargin;

            if (availableMargin < requiredMargin) {
                const shortfall = requiredMargin - availableMargin;
                const msg = `🚨 <b>Margin Shortfall</b>\nRequired: ₹${requiredMargin.toFixed(2)}\nAvailable: ₹${availableMargin.toFixed(2)}\nShortfall: ₹${shortfall.toFixed(2)}\n⚠️ <b>Trade Aborted!</b>`;
                telegramService.sendMessage(msg);
                this.addLog(`❌ Margin Shortfall: ₹${shortfall.toFixed(2)}. Trade Aborted.`);

                if (this.state.isVirtual) {
                    this.addLog('⚠️ [Virtual] Margin Shortfall ignored.');
                    return true;
                }

                return false;
            }

            return true;

        } catch (err: any) {
            console.error('Margin Check Logic Error:', err);
            this.addLog(`❌ Margin Check Ex: ${err.message}`);

            if (this.state.isVirtual) return true;
            return false;
        }
    }

    public async placeOrder(isDryRun: boolean = false) {
        if (!isDryRun && !shoonya.isLoggedIn()) {
            throw new Error('Shoonya session expired or not logged in. Please login again.');
        }
        if (!isDryRun) {
            // Checks for Real Execution
            if (this.state.isPaused) {
                this.addLog('⚠️ Order Placement Blocked: Strategy is PAUSED.');
                throw new Error('Strategy is Paused.');
            }

            // Duplicate Execution Prevention
            if (this.state.status === 'ACTIVE' || this.state.status === 'ENTRY_DONE') {
                this.addLog('⚠️ BLOCKED: Trade already active/placed.');
                return;
            }

            if (this.state.isTradePlaced) return;

            // Margin Check (Run even for Virtual to test API)
            const hasMargin = await this.checkMargin(this.state.selectedStrikes);
            // Only fail if NOT virtual and check failed
            if (!this.state.isVirtual && !hasMargin) {
                for (const leg of this.state.selectedStrikes) {
                    await db.logOrder({
                        ...leg,
                        price: leg.entryPrice || 0,
                        status: 'REJECTED',
                        isVirtual: false,
                        action: 'ENTRY'
                    }, this.getUid());
                }
                return { status: 'failed', reason: 'Insufficient Margin' };
            }
        }

        const entryLegs = this.state.selectedStrikes.map(leg => ({ ...leg }));
        const entryOrderIds = new Map<string, string>();
        const entryOrderQuantities = new Map<string, number>();
        let entryPositionsSynced = false;

        this.isPlacingOrder = true;
        try {
            const longs = this.state.selectedStrikes.filter(s => s.side === 'BUY');
            const shorts = this.state.selectedStrikes.filter(s => s.side === 'SELL');

            for (const leg of [...longs, ...shorts]) {
                const orderId = await this.executeLeg(leg, isDryRun);
                if (orderId) {
                    entryOrderIds.set(String(leg.token), orderId);
                    entryOrderQuantities.set(orderId, leg.quantity);
                }
            }

            if (!isDryRun) {
                if (!this.state.isVirtual) {
                    this.state.selectedStrikes = await this.reconcileEntryFills(
                        entryLegs,
                        entryOrderIds,
                        entryOrderQuantities
                    );
                    await db.syncPositions(this.state.selectedStrikes, this.getUid());
                    entryPositionsSynced = true;

                    if (this.state.selectedStrikes.length < entryLegs.length) {
                        this.addLog(`⚠️ [TradeBook] Confirmed fills for ${this.state.selectedStrikes.length}/${entryLegs.length} entry legs. Only filled quantities are being tracked.`);
                    } else {
                        this.addLog(`✅ [TradeBook] Reconciled ${this.state.selectedStrikes.length} live entry legs from broker fills.`);
                    }
                }

                this.state.isTradePlaced = true;
                this.state.isActive = this.state.selectedStrikes.length > 0;
                this.state.status = 'ENTRY_DONE';    // Transition to ENTRY_DONE
                this.state.engineActivity = this.state.selectedStrikes.length > 0
                    ? 'Entry Complete'
                    : 'Orders Submitted - Awaiting Fills';
                this.state.nextAction = this.state.selectedStrikes.length > 0
                    ? 'Transitioning to Monitoring'
                    : 'Review order status';

                // Track position entry date for re-entry logic
                const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
                this.state.positionEntryDate = today;
                this.addLog(`📅 [Entry] Position entry date recorded: ${today}`);

                // NOTE: isReEntryTrade is intentionally NOT reset here. executeReEntry() sets it
                // to true BEFORE calling placeOrder(), so the flag is already correct at this point:
                //   - Rollover path (executeRolloverSequence → placeOrder): isReEntryTrade stays false ✅
                //   - Re-entry path (executeReEntry → placeOrder):           isReEntryTrade is already true ✅

                this.startMonitoring();
                if (this.state.isVirtual) {
                    await db.syncPositions(this.state.selectedStrikes, this.getUid());
                }
                await this.syncToDb(true);

                telegramService.sendMessage(
                    this.state.isVirtual
                        ? '🚀 <b>Trade Placed</b>\nAll 8 legs executed virtually for Iron Condor.'
                        : `🚀 <b>Live Entry Reconciled</b>\n${this.state.selectedStrikes.length} position legs confirmed from Shoonya TradeBook.`
                );

                // Auto-transition to ACTIVE after a short delay for verification
                if (this.state.selectedStrikes.length > 0) {
                    setTimeout(async () => {
                        this.state.status = 'ACTIVE';
                        this.state.engineActivity = 'Monitoring Iron Condor';
                        this.state.nextAction = 'Next Weekly Expiry Roll';
                        await this.syncToDb(true);
                        this.addLog('✅ [System] Verify Complete: Engine is now ACTIVE.');
                    }, 5000);
                } else {
                    this.addLog('⚠️ [TradeBook] No live fills confirmed yet. Check the broker order book for pending orders.');
                }
            }

            return { status: 'success' };
        } catch (err) {
            console.error('Failure during sequence placement:', err);
            if (!isDryRun && !this.state.isVirtual && !entryPositionsSynced) {
                try {
                    this.state.selectedStrikes = await this.reconcileEntryFills(
                        entryLegs,
                        entryOrderIds,
                        entryOrderQuantities
                    );
                    await db.syncPositions(this.state.selectedStrikes, this.getUid());
                    entryPositionsSynced = true;
                    this.state.isTradePlaced = entryOrderQuantities.size > 0;
                    this.state.isActive = false;
                    this.state.status = this.state.selectedStrikes.length > 0 ? 'FORCE_EXITED' : 'IDLE';
                    this.state.engineActivity = 'Entry Failed or Partially Filled';
                    this.state.nextAction = this.state.selectedStrikes.length > 0
                        ? 'Use Kill Switch to close confirmed live positions'
                        : 'Review broker order status';
                    await this.syncToDb(true);
                } catch (reconcileError: any) {
                    this.state.selectedStrikes = [];
                    this.state.isActive = false;
                    this.state.status = 'FORCE_EXITED';
                    this.state.engineActivity = 'TradeBook Reconciliation Failed';
                    this.state.nextAction = 'Verify live orders with broker before continuing';
                    this.addLog(`❌ [TradeBook] Entry reconciliation failed: ${reconcileError.message}`);
                    await this.syncToDb(true);
                }
            }
            throw err;
        } finally {
            this.isPlacingOrder = false;
        }
    }

    /**
     * Called after selectStrikes() during a test-selection flow.
     * Activates the engine (status → ACTIVE), persists positions to DB so the
     * Positions page shows them, and starts WebSocket monitoring — all without
     * placing any real or virtual orders.
     */
    public async activateAfterTestSelection() {
        if (this.state.selectedStrikes.length === 0) {
            this.addLog('⚠️ [Test] activateAfterTestSelection: no strikes selected, skipping activation.');
            return;
        }

        // Record entry date (needed for re-entry eligibility)
        const today = new Date().toISOString().split('T')[0];
        this.state.positionEntryDate = today;

        // Set engine state to ACTIVE
        this.state.isTradePlaced = true;
        this.state.isActive = true;
        this.state.status = 'ACTIVE';
        this.state.engineActivity = 'Monitoring Iron Condor (Test)';
        this.state.nextAction = `Daily Exit at ${this.state.exitTime}`;

        // Persist positions so the UI Positions page can read them
        await db.syncPositions(this.state.selectedStrikes, this.getUid());

        // Persist full engine state
        await this.syncToDb(true);

        // Start WebSocket monitoring so LTP and PnL update live
        this.startMonitoring();

        this.addLog(`✅ [Test] Engine activated. ${this.state.selectedStrikes.length} positions synced to DB. Status → ACTIVE.`);
    }

    public async testPlaceOrder() {
        this.addLog('🧪 STARTING PLACE ORDER TEST (Dry Run)...');
        // Ensure strikes are selected or mock them if needed
        if (this.state.selectedStrikes.length === 0) {
            this.addLog('❌ No strikes selected. Cannot test place order.');
            throw new Error('No strikes selected.');
        }

        // Refresh quantities from live quotes to ensure test uses current lot sizes
        this.addLog('🔄 Refreshing quantities from live quotes...');
        for (const leg of this.state.selectedStrikes) {
            try {
                const q: any = await shoonya.getQuotes('NFO', leg.token);
                if (q && q.ls) {
                    leg.quantity = parseFloat(q.ls);
                }
            } catch (e) {
                console.warn(`Failed to refresh quote for ${leg.symbol}`);
            }
        }

        try {
            await this.placeOrder(true);
            this.addLog('✅ PLACE ORDER TEST COMPLETED. Check test_orders.log');
            return { status: 'success', message: 'Logged to test_orders.log' };
        } catch (e: any) {
            this.addLog(`❌ TEST FAILED: ${e.message}`);
            throw e;
        }
    }

    public async testExitOrder() {
        this.addLog('🧪 STARTING EXIT ORDER TEST (Dry Run)...');
        if (this.state.selectedStrikes.length === 0) {
            this.addLog('❌ No open positions to exit. Cannot test exit order.');
            throw new Error('No open positions.');
        }

        const logFile = path.join(process.cwd(), 'test_orders.log');
        const timestamp = new Date().toISOString();

        // Sort: Close Shorts (SELL) first, then Longs (BUY)
        const legsToExit = [...this.state.selectedStrikes].sort((a, b) => {
            if (a.side === 'SELL' && b.side !== 'SELL') return -1;
            if (b.side === 'SELL' && a.side !== 'SELL') return 1;
            return 0;
        });

        for (const leg of legsToExit) {
            const exitOrder = {
                exchange: 'NFO',
                tradingsymbol: leg.symbol,
                quantity: leg.quantity.toString(),
                discloseqty: '0',
                price: ((leg.ltp && leg.ltp > 0) ? leg.ltp : leg.entryPrice).toFixed(2),
                product_type: 'M',
                buy_or_sell: leg.side === 'BUY' ? 'S' : 'B', // Reverse
                price_type: 'LMT',
                retention: 'DAY',
                remarks: 'TEST_EXIT_ORDER'
            };

            let jKey = '';
            let session: any = {};
            try {
                session = await shoonya.getSessionDetails() || {};
                jKey = await shoonya.getAuthToken();
            } catch (e) { }

            const jData = JSON.stringify({
                ordersource: 'API',
                uid: session.uid || session.actid,
                actid: session.actid,
                trantype: exitOrder.buy_or_sell,
                prd: exitOrder.product_type,
                exch: exitOrder.exchange,
                tsym: exitOrder.tradingsymbol,
                qty: exitOrder.quantity,
                dscqty: exitOrder.discloseqty,
                prctyp: exitOrder.price_type,
                prc: exitOrder.price,
                ret: exitOrder.retention,
            });

            const payload = `jData=${jData}&jKey=${jKey}`;

            const logEntry = `[${timestamp}] [TEST EXIT REQUEST]\nPayload: ${payload}\n---\n`;
            fs.appendFileSync(logFile, logEntry);
            this.addLog(`📝 Logged Exit: ${leg.symbol} (${exitOrder.buy_or_sell})`);
        }

        this.addLog('✅ EXIT ORDER TEST COMPLETED. Check test_orders.log');
        return { status: 'success', message: 'Logged to test_orders.log' };
    }


    private async getTradeBookFillSummaries(orderQuantities: Map<string, number>) {
        const orderIds = Array.from(orderQuantities.keys());
        const summaries = new Map<string, TradeFillSummary>();
        if (orderIds.length === 0) return summaries;

        for (let attempt = 0; attempt < 5; attempt++) {
            const tradeBook = await shoonya.getTradeBook() as TradeBookFill[];
            const groupedFills = new Map<string, TradeBookFill[]>();

            for (const fill of tradeBook) {
                const orderId = String(fill.norenordno || '');
                if (!orderQuantities.has(orderId)) continue;
                const orderFills = groupedFills.get(orderId) || [];
                orderFills.push(fill);
                groupedFills.set(orderId, orderFills);
            }

            summaries.clear();
            for (const [orderId, fills] of groupedFills) {
                summaries.set(orderId, summarizeTradeBookFills(fills));
            }

            const allOrdersFullyFilled = orderIds.every(orderId => {
                const summary = summaries.get(orderId);
                return summary !== undefined && summary.quantity >= (orderQuantities.get(orderId) || 0);
            });
            if (allOrdersFullyFilled || attempt === 4) break;

            await new Promise(resolve => setTimeout(resolve, 1000));
        }

        return summaries;
    }

    private async reconcileEntryFills(
        legs: LegState[],
        orderIdsByToken: Map<string, string>,
        orderQuantities: Map<string, number>
    ): Promise<LegState[]> {
        const summaries = await this.getTradeBookFillSummaries(orderQuantities);
        const reconciledLegs: LegState[] = [];

        for (const leg of legs) {
            const orderId = orderIdsByToken.get(String(leg.token));
            const summary = orderId ? summaries.get(orderId) : undefined;
            const filledQuantity = Math.min(leg.quantity, summary?.quantity || 0);
            if (filledQuantity <= 0) continue;

            reconciledLegs.push({
                ...leg,
                quantity: filledQuantity,
                entryPrice: summary?.averagePrice || leg.entryPrice
            });
        }

        return reconciledLegs;
    }

    private async reconcileRemainingPositions(
        legs: LegState[],
        exitOrderIdsByToken: Map<string, string>,
        orderQuantities: Map<string, number>
    ): Promise<LegState[]> {
        const summaries = await this.getTradeBookFillSummaries(orderQuantities);

        return legs.flatMap(leg => {
            const orderId = exitOrderIdsByToken.get(String(leg.token));
            const closedQuantity = Math.min(leg.quantity, orderId ? summaries.get(orderId)?.quantity || 0 : 0);
            const remainingQuantity = leg.quantity - closedQuantity;
            return remainingQuantity > 0 ? [{ ...leg, quantity: remainingQuantity }] : [];
        });
    }

    private async executeLeg(leg: LegState, isDryRun: boolean = false): Promise<string | undefined> {

        // Determine limit price value: prefer entryPrice, fallback to live LTP, reject if none
        const limitPriceValue = (leg.entryPrice && leg.entryPrice > 0)
            ? leg.entryPrice
            : (leg.ltp && leg.ltp > 0 ? leg.ltp : 0);

        if (!isDryRun && limitPriceValue <= 0) {
            throw new Error(`Cannot place ${leg.symbol}: no valid positive limit price available`);
        }

        // Construct Order Params - Compatible with RestApi.place_order wrapper
        const orderParams = {
            exchange: 'NFO',
            tradingsymbol: leg.symbol,
            quantity: leg.quantity.toString(),
            discloseqty: '0',
            price: limitPriceValue.toFixed(2),
            product_type: 'M',
            buy_or_sell: leg.side === 'BUY' ? 'B' : 'S',
            price_type: 'LMT',
            retention: 'DAY',
            remarks: isDryRun ? 'TEST_PLACE_ORDER' : 'STRATEGY_ENTRY'
        };

        if (isDryRun) {
            const logFile = path.join(process.cwd(), 'test_orders.log');
            const timestamp = new Date().toISOString();

            let jKey = '';
            let session: any = {};
            try {
                session = await shoonya.getSessionDetails() || {};
                jKey = await shoonya.getAuthToken();
            } catch (e) { }

            // Manual mapping to match RestApi.js payload construction
            const jData = JSON.stringify({
                ordersource: 'API',
                uid: session.uid || session.actid,
                actid: session.actid,
                trantype: orderParams.buy_or_sell,
                prd: orderParams.product_type,
                exch: orderParams.exchange,
                tsym: orderParams.tradingsymbol,
                qty: orderParams.quantity,
                dscqty: orderParams.discloseqty,
                prctyp: orderParams.price_type,
                prc: orderParams.price,
                ret: orderParams.retention,
                remarks: orderParams.remarks
            });

            const payload = `jData=${jData}&jKey=${jKey}`;

            const logEntry = `[${timestamp}] [TEST PLACE REQUEST]\nPayload: ${payload}\n---\n`;
            fs.appendFileSync(logFile, logEntry);
            this.addLog(`📝 Logged Place: ${leg.symbol} (${leg.side})`);
            return;
        }

        if (this.state.isVirtual) {
            // Virtual execution
            await new Promise(r => setTimeout(r, 100));
            await db.logOrder({
                ...leg,
                price: leg.entryPrice,
                status: 'COMPLETE',
                isVirtual: true,
                action: 'ENTRY'
            }, this.getUid());
            this.addLog(`[VIRTUAL] ${leg.side} ${leg.symbol} @ ₹${leg.entryPrice}`);
        } else {
            // Real order execution
            try {
                const transactionType = orderParams.buy_or_sell as 'B' | 'S';
                const limitQuote = await shoonya.getMarketableLimitPrice(
                    orderParams.exchange,
                    leg.token,
                    transactionType,
                    0.2
                );
                orderParams.price = limitQuote.price.toFixed(2);
                // Now using updated orderParams with correct keys for wrapper
                const result: any = await shoonya.placeOrder(orderParams);

                if (result.stat === 'Ok') {
                    if (!result.norenordno) {
                        throw new Error(`Shoonya accepted ${leg.symbol} without returning an order ID`);
                    }

                    let fillPrice = result.avgprc ? parseFloat(result.avgprc) : 0;

                    // Safety: if avgprc is missing or suspiciously looks like a spot price,
                    // fetch a fresh quote rather than falling back to a potentially contaminated entryPrice.
                    if (!fillPrice || fillPrice > 5000) {
                        this.addLog(`⚠️ [LIVE] avgprc missing or suspicious (₹${fillPrice}) for ${leg.symbol} — fetching live quote as fallback`);
                        try {
                            const freshQuote: any = await shoonya.getQuotes('NFO', leg.token);
                            if (freshQuote && freshQuote.lp) {
                                const freshLtp = parseFloat(freshQuote.lp);
                                if (freshLtp > 0 && freshLtp <= 5000) {
                                    fillPrice = freshLtp;
                                    this.addLog(`✅ [LIVE] Recovered fill price for ${leg.symbol}: ₹${fillPrice} (from fresh GetQuotes)`);
                                }
                            }
                        } catch (e) {
                            this.addLog(`⚠️ [LIVE] Could not fetch fresh quote for ${leg.symbol} — recording fill price as 0`);
                        }
                    }

                    leg.entryPrice = fillPrice; // Update with actual fill price (always a number)

                    await db.logOrder({
                        ...leg,
                        price: fillPrice,
                        status: 'PLACED',
                        isVirtual: false,
                        orderId: result.norenordno,
                        action: 'ENTRY'
                    }, this.getUid());

                    this.addLog(`[LIVE] Order accepted: ${leg.side} ${leg.symbol} @ ₹${fillPrice} | Order ID: ${result.norenordno}`);
                    telegramService.sendMessage(`✅ <b>Order Accepted</b>\n${leg.side} ${leg.symbol}\nLimit price: ₹${fillPrice}\nQty: ${leg.quantity}\nOrder ID: ${result.norenordno}`);
                    return String(result.norenordno);
                } else {
                    throw new Error(`Order failed: ${result.emsg || 'Unknown error'}`);
                }
            } catch (err: any) {
                try {
                    await db.logOrder({
                        ...leg,
                        price: leg.entryPrice || 0,
                        status: 'REJECTED',
                        isVirtual: false,
                        action: 'ENTRY'
                    }, this.getUid());
                } catch (logError) {
                    console.error('Failed to persist rejected live order:', logError);
                }
                this.addLog(`[ERROR] Failed to place ${leg.side} ${leg.symbol}: ${err.message}`);
                telegramService.sendMessage(`❌ <b>Order Failed</b>\n${leg.side} ${leg.symbol}\nError: ${err.message}`);
                throw err;
            }
        }
    }

    private startMonitoring() {
        if (this.isWebSocketStarted) {
            this.resubscribe();
            return;
        }
        shoonya.startWebSocket(
            (tick) => this.handlePriceUpdate(tick),
            (order) => this.handleOrderReport(order)
        );
        this.isWebSocketStarted = true;
        this.resubscribe();
    }

    private resubscribe() {
        const tokens = this.state.selectedStrikes.map(s => `NFO|${s.token}`);
        if (tokens.length > 0) shoonya.subscribe(tokens);
    }

    private startHourlyPositionSync() {
        // Clear existing timer if any
        if (this.hourlySyncTimer) {
            clearInterval(this.hourlySyncTimer);
        }

        // Sync positions to DB every hour
        this.hourlySyncTimer = setInterval(async () => {
            if (this.state.selectedStrikes.length > 0) {
                try {
                    await db.syncPositions(this.state.selectedStrikes);
                    await this.syncToDb(true);
                    //this.addLog('💾 [System] Hourly position sync completed');
                } catch (err) {
                    console.error('[Strategy] Hourly position sync failed:', err);
                }
            }
        }, this.POSITION_SYNC_INTERVAL);

        this.addLog('⏰ [System] Hourly position sync timer started');
    }

    private async handlePriceUpdate(tick: any) {
        const token = String(tick.tk);
        const ltp = parseFloat(tick.lp);
        if (!token || isNaN(ltp)) return;

        // Use explicit string comparison to prevent type-mismatch false positives
        const legIdx = this.state.selectedStrikes.findIndex(s => String(s.token) === token);

        // Update position LTP if this is a position token
        if (legIdx !== -1) {
            // Sanity guard: NFO option premiums are never > ₹5000.
            // If ltp looks like an index spot price (e.g. 23000+), reject it to
            // prevent the exit_price being saved as the NIFTY spot instead of the option LTP.
            if (ltp > 5000) {
                console.warn(`[PriceUpdate] ⚠️ Suspicious LTP ₹${ltp} for option ${this.state.selectedStrikes[legIdx].symbol} (token ${token}). Ignoring tick — possible spot/index feed contamination.`);
                return;
            }
            this.state.selectedStrikes[legIdx].ltp = ltp;

            // Calculate PNL with updated prices
            this.calculatePnL();

            // Perform strategy logic ONLY if ACTIVE
            if (this.state.status === 'ACTIVE' && !this.state.isPaused) {
                this.checkAdjustments(this.state.selectedStrikes[legIdx]);
                this.checkExits();
            }
        }

        // Emit single consolidated price_update event with all data
        socketService.emit('price_update', {
            token,
            lp: tick.lp,
            ltp: ltp,
            pc: tick.pc,
            h: tick.h,
            l: tick.l,
            c: tick.c,
            v: tick.v,
            // Include position-specific data if this is a position token
            ...(legIdx !== -1 && this.state.selectedStrikes[legIdx] && {
                symbol: this.state.selectedStrikes[legIdx].symbol,
                pnl: this.state.pnl,
                peakProfit: this.state.peakProfit,
                peakLoss: this.state.peakLoss
            })
        });
    }

    private checkAdjustments(leg: LegState) {
        if (this.state.status !== 'ACTIVE' || this.state.isPaused) return;

        // Only monitor Tier 2 Sells (₹75 legs)
        if (leg.tier !== 2 || leg.side !== 'SELL') return;

        // Prevent duplicate adjustments if already handled
        if (leg.isAdjusted) return;
        if (this.state.monitoring.adjusted[leg.token]) return;

        const now = Date.now();
        if (leg.ltp > 100) {
            if (!this.state.monitoring.adjustments[leg.token]) {
                this.state.monitoring.adjustments[leg.token] = now;
                //console.log(`[Alert] ${leg.symbol} > 100. Timer started.`);
            } else {
                const elapsed = now - this.state.monitoring.adjustments[leg.token];
                if (elapsed >= 10000) {
                    this.executeAdjustment(leg);
                    delete this.state.monitoring.adjustments[leg.token]; // Prevention of multiple fires
                }
            }
        } else {
            // Reset timer if price drops below 100
            delete this.state.monitoring.adjustments[leg.token];
        }
    }

    private async executeAdjustment(triggeredLeg: LegState) {
        //console.log(`[Adjustment] Triggered for ${triggeredLeg.symbol} (Stayed > 100 for 10s)`);

        // Mark as adjusted immediately to prevent race conditions/double firing
        if (triggeredLeg.isAdjusted || this.state.monitoring.adjusted[triggeredLeg.token]) {
            return;
        }
        triggeredLeg.isAdjusted = true;
        this.state.monitoring.adjusted[triggeredLeg.token] = true;

        try {
            // Persist the source-leg guard so a restart cannot repeat an adjustment already in progress.
            await db.syncPositions(this.state.selectedStrikes, this.getUid());

            // Find the next OTM hedge (50 points further)
            // Correctly fetch option chain starting from the triggered leg's strike
            const chain: any[] = await shoonya.getOptionChain('NFO', triggeredLeg.symbol, parseFloat(triggeredLeg.strike), 10) as any[];
            const scrips = (chain || []);
            scrips.sort((a, b) => parseFloat(a.strprc) - parseFloat(b.strprc));

            const currentIdx = scrips.findIndex(s => s.token === triggeredLeg.token);
            let targetScrip;
            if (triggeredLeg.type === 'CE') {
                targetScrip = scrips.slice(currentIdx + 1).find(s => s.optt === 'CE'); // Next higher CE
            } else {
                targetScrip = [...scrips].slice(0, currentIdx).reverse().find(s => s.optt === 'PE'); // Next lower PE
            }

            if (targetScrip) {
                const targetToken = String(targetScrip.token);
                if (isDuplicateAdjustmentTarget(targetToken, this.state.selectedStrikes, this.adjustmentOrderTokens)) {
                    this.addLog(`⚠️ Adjustment skipped: BUY position or adjustment order already exists for ${targetScrip.tsym}.`);
                    return;
                }
                this.adjustmentOrderTokens.add(targetToken);

                // Fetch latest quotes for target scrip to get dynamic lot size (ls)
                const quote: any = await shoonya.getQuotes('NFO', targetScrip.token);
                const lotSize = quote && quote.ls ? parseFloat(quote.ls) : 65;

                const adjustmentLeg: LegState = {

                    token: targetScrip.token,
                    symbol: targetScrip.tsym,
                    type: targetScrip.optt as 'CE' | 'PE',
                    side: 'BUY',
                    strike: targetScrip.strprc,
                    entryPrice: parseFloat(quote.lp) || 0, // Always a number, never raw string
                    ltp: parseFloat(quote.lp) || 0, // Use live price as initial ltp too
                    quantity: lotSize,
                    tier: 2, // Adjustments for Tier 2 Sell should maintain Tier 2 monitoring

                    // New leg added dynamically: give pnl a short settling grace period
                    isPnLSettling: true,
                    pnlSettlingSince: Date.now()
                };


                // Margin Check for Adjustment
                if (!this.state.isVirtual) {
                    const hasMargin = await this.checkMargin([adjustmentLeg]);
                    if (!hasMargin) {
                        this.addLog(`❌ Adjustment Skipped: Insufficient Margin for ${adjustmentLeg.symbol}`);
                        telegramService.sendMessage(`⚠️ <b>Adjustment Skipped</b>\nInsufficient Margin for ${adjustmentLeg.symbol}`);
                        return;
                    }
                }

                const orderId = await this.executeLeg(adjustmentLeg);
                if (!this.state.isVirtual) {
                    if (!orderId) {
                        this.addLog(`⚠️ [TradeBook] No order ID returned for adjustment ${adjustmentLeg.symbol}; position was not added.`);
                        return;
                    }

                    const orderQuantities = new Map([[orderId, adjustmentLeg.quantity]]);
                    const summaries = await this.getTradeBookFillSummaries(orderQuantities);
                    const fillSummary = summaries.get(orderId);
                    const filledQuantity = Math.min(adjustmentLeg.quantity, fillSummary?.quantity || 0);
                    if (filledQuantity <= 0) {
                        this.addLog(`⚠️ [TradeBook] No fill confirmed yet for adjustment ${adjustmentLeg.symbol}; position was not added.`);
                        return;
                    }

                    adjustmentLeg.quantity = filledQuantity;
                    adjustmentLeg.entryPrice = fillSummary?.averagePrice || adjustmentLeg.entryPrice;
                }

                this.state.selectedStrikes.push(adjustmentLeg);
                await db.syncPositions(this.state.selectedStrikes, this.getUid());
                this.resubscribe();
                //console.log(`[Adjustment] Placed market BUY for ${adjustmentLeg.symbol}`);
                telegramService.sendMessage(`⚠️ <b>Adjustment Triggered</b>\n${triggeredLeg.symbol} reached LTP ${triggeredLeg.ltp} (>100).\nNew hedge: ${adjustmentLeg.symbol} @ Market`);
            }
        } catch (e) {
            console.error('Adjustment failed:', e);
            this.addLog(`❌ Adjustment failed for ${triggeredLeg.symbol}: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    private checkExits() {
        if (this.state.isPaused) return;

        // Guard: if an exit is already in-flight, don't start another one.
        // exitAllPositions() sets isExiting=true for its duration.
        if (this.isExiting) return;

        const now = Date.now();
        // Profit Exit: > target for 10s
        if (this.state.targetPnl != null && this.state.targetPnl > 0 && this.state.pnl > this.state.targetPnl) {
            if (!this.state.monitoring.profitTime) {
                this.state.monitoring.profitTime = now;
                // Log PnL breakdown when timer starts
                this.addLog(`⚠️ Profit Target Timer Started: Current PnL ₹${this.state.pnl.toFixed(2)} > Target ₹${this.state.targetPnl}`);
                this.state.selectedStrikes.forEach(l => {
                    const legPnl = (l.ltp - (l.entryPrice || 0)) * l.quantity * (l.side === 'BUY' ? 1 : -1);
                    console.log(`[PnL Debug] ${l.symbol}: LTP=${l.ltp}, Entry=${l.entryPrice}, PnL=${legPnl.toFixed(2)}`);
                });
            }
            else if (now - this.state.monitoring.profitTime >= 10000) {
                this.exitAllPositions(`Profit Target ₹${this.state.targetPnl} (10s confirmation)`);
            }
        } else {
            this.state.monitoring.profitTime = 0;
        }

        // Loss Exit: < stop loss for 10s
        if (this.state.stopLossPnl != null && this.state.stopLossPnl !== 0 && this.state.pnl < -Math.abs(this.state.stopLossPnl)) {
            if (!this.state.monitoring.lossTime) {
                this.state.monitoring.lossTime = now;
                this.addLog(`⚠️ Stop Loss Timer Started: Current PnL ₹${this.state.pnl.toFixed(2)} < SL ₹${-Math.abs(this.state.stopLossPnl)}`);
            }
            else if (now - this.state.monitoring.lossTime >= 10000) {
                this.exitAllPositions(`Loss Limit ₹${this.state.stopLossPnl} (10s confirmation)`);
            }
        } else {
            this.state.monitoring.lossTime = 0;
        }
    }

    private calculatePnL() {
        let totalPnL = 0;
        for (const leg of this.state.selectedStrikes) {
            // Skip PnL calculation for legs with invalid/zero entry price (pending orders)
            // This prevents false profit spikes when a market order is placed but not yet filled/updated
            if (!leg.entryPrice || leg.entryPrice <= 0) continue;

            // If LTP is 0 (no data yet), use entry price to avoid false PnL spikes
            const currentPrice = (leg.ltp && leg.ltp > 0) ? leg.ltp : leg.entryPrice;
            const multiplier = leg.side === 'BUY' ? 1 : -1;
            totalPnL += (currentPrice - leg.entryPrice) * leg.quantity * multiplier;
        }

        // Sanity cap: reject obviously bad PnL values entirely (> ±5 lakhs)
        // This prevents false exits from string-type prices or bad WebSocket data
        const PNL_SANITY_LIMIT = 500000;
        if (Math.abs(totalPnL) > PNL_SANITY_LIMIT) {






            console.warn(`[PnL] ⚠️ Sanity cap: totalPnL = ₹${totalPnL.toFixed(2)} exceeds ±₹5L. Discarding entirely.`);
            return; // Don't update state.pnl at all — no exit trigger, no peak update
        }

        // Avoid PnL/peaks spikes during entry/transition.
        // During entry, entryPrice/ltp can temporarily mismatch until orders/fills stabilize.
        const shouldUpdatePnl = this.state.status === 'ACTIVE' && !this.isPlacingOrder;

        if (shouldUpdatePnl) {
            this.state.pnl = totalPnL;
        }

        // Only track peaks in ACTIVE mode (leg prices are expected to be stable then).
        if (this.state.status !== 'ACTIVE') return;
        if (this.isPlacingOrder) return;

        // If we just added a new adjustment leg, don't update peaks until pnl has "settled".
        // This prevents huge peak spikes caused by temporary ltp/entryPrice mismatch.
        const graceMs = 15_000;
        const nowTs = Date.now();
        const hasSettlingLeg = this.state.selectedStrikes.some(l => l.isPnLSettling && l.pnlSettlingSince && (nowTs - l.pnlSettlingSince) < graceMs);
        if (hasSettlingLeg) return;

        // Clear settling flags when grace has passed.
        this.state.selectedStrikes.forEach(l => {
            if (l.isPnLSettling && l.pnlSettlingSince && (nowTs - l.pnlSettlingSince) >= graceMs) {
                l.isPnLSettling = false;
            }
        });

        // Keep pnl synced before peak comparison (sanity already checked above)
        this.state.pnl = totalPnL;

        if (totalPnL > this.state.peakProfit) this.state.peakProfit = totalPnL;
        if (totalPnL < this.state.peakLoss) this.state.peakLoss = totalPnL;
    }


    private async syncToDb(forcePnl: boolean = false) {
        const now = Date.now();
        if (forcePnl || (now - this.lastPnlUpdateTime >= this.PNL_UPDATE_INTERVAL)) {
            const statePayload = {
                status: this.state.status,
                isActive: this.state.isActive,
                isVirtual: this.state.isVirtual,
                isTradePlaced: this.state.isTradePlaced,
                pnl: this.state.pnl,
                peakProfit: this.state.peakProfit,
                peakLoss: this.state.peakLoss,
                requiredMargin: this.state.requiredMargin,
                availableMargin: this.state.availableMargin,
                entryTime: this.state.entryTime,
                exitTime: this.state.exitTime,
                nextAction: this.state.nextAction,
                engineActivity: this.state.engineActivity,
                isPaused: this.state.isPaused,
                lastHeartbeat: new Date().toISOString(),
                positionEntryDate: this.state.positionEntryDate, // Persist entry date
                telegramToken: this.state.telegramToken,
                telegramChatId: this.state.telegramChatId,
                reEntry: this.state.reEntry // [NEW] Send re-entry state to frontend
            };

            await db.updateState(statePayload, this.getUid());
            socketService.emit('strategy_state', statePayload);

            this.lastPnlUpdateTime = now;
        }
    }

    private handleOrderReport(report: any) { }

    async exitAllPositions(reason: string) {
        if (this.isExiting) {
            console.log(`[Strategy] ⚠️ Exit skipped: 'exitAllPositions' already in progress (Reason: ${reason})`);
            return;
        }

        if (this.state.selectedStrikes.length === 0) {
            console.log(`[Strategy] ⚠️ Exit skipped: No active positions to close (Reason: ${reason})`);
            return;
        }

        this.isExiting = true;
        console.log(`Exiting all positions: ${reason}`);

        // IMMEDAITELY clear state to prevent concurrent triggers from loops
        const legsToExit = [...this.state.selectedStrikes].sort((a, b) => {
            if (a.side === 'SELL' && b.side !== 'SELL') return -1;
            if (b.side === 'SELL' && a.side !== 'SELL') return 1;
            return 0;
        });
        
        // Save original legs for history logging
        const originalLegs = [...this.state.selectedStrikes];
        const exitOrderIdsByToken = new Map<string, string>();
        const exitOrderQuantities = new Map<string, number>();

        // Clear active engine state
        this.state.selectedStrikes = [];
        this.state.isActive = false;
        this.state.isTradePlaced = false;
        // Temporarily set status to FORCE_EXITED so handlePriceUpdate bypasses logic
        this.state.status = 'FORCE_EXITED'; 
        
        try {
            // Loop and Place Exit Orders
            for (const leg of legsToExit) {
                const exitSide = leg.side === 'BUY' ? 'SELL' : 'BUY';
                if (!this.state.isVirtual) {
                    try {
                        const limitQuote = await shoonya.getMarketableLimitPrice(
                            'NFO',
                            leg.token,
                            exitSide === 'BUY' ? 'B' : 'S',
                            0.2
                        );

                        const exitOrder = {
                            exchange: 'NFO',
                            tradingsymbol: leg.symbol,
                            quantity: leg.quantity.toString(),
                            discloseqty: '0',
                            price: limitQuote.price.toFixed(2),
                            product_type: 'M',
                            buy_or_sell: exitSide === 'BUY' ? 'B' : 'S',
                            price_type: 'LMT',
                            retention: 'DAY',
                            remarks: `EXIT_${reason.replace(/\s+/g, '_').toUpperCase()}`.substring(0, 20) // Truncate if needed
                        };

                        this.addLog(`🔄 Exiting ${leg.symbol} (${exitSide})...`);
                        const res: any = await shoonya.placeOrder(exitOrder);

                        if (res && res.stat === 'Ok') {
                            if (res.norenordno) {
                                const orderId = String(res.norenordno);
                                exitOrderIdsByToken.set(String(leg.token), orderId);
                                exitOrderQuantities.set(orderId, leg.quantity);
                            }
                            await db.logOrder({
                                token: leg.token,
                                symbol: leg.symbol,
                                side: exitSide,
                                price: 0,
                                quantity: leg.quantity,
                                status: 'PLACED',
                                isVirtual: false,
                                orderId: res.norenordno,
                                action: 'EXIT'
                            }, this.getUid());
                            this.addLog(`✅ Exit Order Sent: ${leg.symbol} | ID: ${res.norenordno}`);
                        } else {
                            this.addLog(`❌ Exit Failed: ${leg.symbol} | ${res.emsg || 'Unknown'}`);
                            await db.logOrder({
                                token: leg.token,
                                symbol: leg.symbol,
                                side: exitSide,
                                price: 0,
                                quantity: leg.quantity,
                                status: 'FAILED',
                                isVirtual: false,
                                action: 'EXIT'
                            }, this.getUid());
                        }
                    } catch (e: any) {
                        this.addLog(`❌ Exit Exception: ${leg.symbol} | ${e.message}`);
                        console.error('Exit Order Error:', e);
                        await db.logOrder({
                            token: leg.token,
                            symbol: leg.symbol,
                            side: exitSide,
                            price: 0,
                            quantity: leg.quantity,
                            status: 'FAILED',
                            isVirtual: false,
                            action: 'EXIT'
                        }, this.getUid());
                    }
                } else {
                    await db.logOrder({
                        token: leg.token,
                        symbol: leg.symbol,
                        side: exitSide,
                        price: leg.ltp || leg.entryPrice,
                        quantity: leg.quantity,
                        status: 'COMPLETE',
                        isVirtual: true,
                        action: 'EXIT'
                    }, this.getUid());
                    this.addLog(`[VIRTUAL] Exited ${leg.symbol} (${exitSide})`);
                }
            }

            if (!this.state.isVirtual) {
                let remainingPositions = originalLegs;
                try {
                    remainingPositions = await this.reconcileRemainingPositions(
                        originalLegs,
                        exitOrderIdsByToken,
                        exitOrderQuantities
                    );
                } catch (reconcileError: any) {
                    this.addLog(`❌ [TradeBook] Exit reconciliation failed; preserving existing position quantities: ${reconcileError.message}`);
                }

                if (remainingPositions.length > 0) {
                    this.state.selectedStrikes = remainingPositions;
                    this.state.isActive = false;
                    this.state.isTradePlaced = true;
                    this.state.status = 'FORCE_EXITED';
                    this.state.engineActivity = 'Live Positions Remain After Exit';
                    this.state.nextAction = 'Use Kill Switch again to close remaining confirmed quantity';
                    this.state.pnl = remainingPositions.reduce((total, leg) => {
                        const currentPrice = leg.ltp > 0 ? leg.ltp : leg.entryPrice;
                        const sideMultiplier = leg.side === 'BUY' ? 1 : -1;
                        return total + (currentPrice - leg.entryPrice) * leg.quantity * sideMultiplier;
                    }, 0);

                    await db.syncPositions(remainingPositions, this.getUid());
                    await this.syncToDb(true);
                    this.addLog(`⚠️ [TradeBook] ${remainingPositions.length} live position leg(s) remain. Supabase was updated; re-entry is blocked until fully closed.`);
                    telegramService.sendMessage(`⚠️ <b>Exit Incomplete</b>\n${remainingPositions.length} live position leg(s) remain. Check the broker and use Kill Switch again if needed.`);
                    return;
                }

                this.state.selectedStrikes = [];
                await db.syncPositions([], this.getUid());
                this.addLog('✅ [TradeBook] Broker confirms all strategy positions are closed; Supabase positions cleared.');
            }

            // (already cleared above, isActive/isTradePlaced already set to false)

            // ========== RE-ENTRY DETECTION LOGIC ==========
            // Pass originalLegs so detectAndScheduleReEntry can read expiry from symbols.
            // this.state.selectedStrikes is already [] at this point (cleared above for safety).
            await this.detectAndScheduleReEntry(reason, originalLegs);
            // ==============================================

            // Set final status — re-entry eligibility takes priority over all other reasons
            // (including Profit / Loss exits, which are still valid re-entry triggers).
            if (this.state.reEntry.isEligible && !this.state.reEntry.hasReEntered && !reason.includes('MANUAL')) {
                this.state.status = 'IDLE';
                this.state.engineActivity = 'Waiting for Re-Entry';
                // nextAction is already set inside detectAndScheduleReEntry
                this.addLog('ℹ️ [Status] Keeping engine IDLE — Re-Entry scheduled');
            } else if (reason.includes('MANUAL')) {
                // Manual kill switch — never re-enter
                this.state.status = 'FORCE_EXITED';
                this.state.engineActivity = 'Strategy Terminated';
                this.state.nextAction = 'Manual Reset Required';
            } else if (reason.includes('Profit') || reason.includes('Loss')) {
                // SL / Target hit but no re-entry eligibility
                this.state.status = 'FORCE_EXITED';
                this.state.engineActivity = 'Strategy Terminated';
                this.state.nextAction = 'Manual Reset Required';
            } else {
                this.state.status = 'IDLE';
                this.state.engineActivity = 'Waiting for Next Cycle';
                this.state.nextAction = 'Daily 9 AM Evaluation';
            }

            console.log("Exit all position state : ", this.state);

            // Save to history
            await db.saveTradeHistory({
                ...this.state,
                exitReason: reason
            }, originalLegs, this.getUid());

            // Reset peaks so they don't bleed into the next trade cycle
            this.state.peakProfit = 0;
            this.state.peakLoss = 0;
            this.state.pnl = 0;
            await db.syncPositions([], this.getUid());
            await this.syncToDb(true);
            socketService.emit('strategy_exit', { reason });
            telegramService.sendMessage(`🏁 <b>Strategy Closed</b>\nReason: ${reason}\nFinal PnL: <b>₹${this.state.pnl.toFixed(2)}</b>`);

        } finally {
            this.isExiting = false;
        }
    }

    // ========== RE-ENTRY FEATURE METHODS ==========

    private async detectAndScheduleReEntry(exitReason: string, legsAtExit: LegState[] = []) {
        try {
            const exitTime = new Date();
            const exitHour = exitTime.getHours();
            const exitMinute = exitTime.getMinutes();
            const exitDate = exitTime.toISOString().split('T')[0]; // YYYY-MM-DD

            // Rule 0: The closing trade must NOT itself be a re-entry trade.
            // A re-entry trade is a one-shot second chance — it can never spawn another re-entry.
            if (this.state.reEntry.isReEntryTrade) {
                this.addLog(`ℹ️ [Re-Entry] Current trade is itself a re-entry trade — no further re-entry allowed.`);
                return;
            }

            // Parse configurable cutoff time (e.g. "13:45")
            const [cutoffHour, cutoffMinute] = this.state.reEntryCutoffTime.split(':').map(Number);

            // Rule 1: Exit must be BEFORE the cutoff time
            const isEarlyExit = exitHour < cutoffHour || (exitHour === cutoffHour && exitMinute < cutoffMinute);
            if (!isEarlyExit) {
                this.addLog(`ℹ️ [Re-Entry] Exit at ${exitTime.toLocaleTimeString('en-IN')} is after cutoff ${this.state.reEntryCutoffTime} — not eligible`);
                return;
            }

            // Rule 2: positionEntryDate must be recorded
            if (!this.state.positionEntryDate) {
                this.addLog(`ℹ️ [Re-Entry] No entry date recorded — cannot determine position age`);
                return;
            }

            // Rule 3: Position must be opened yesterday (age = 1) OR today (age = 0)
            const entryDate = new Date(this.state.positionEntryDate);
            const exitDateObj = new Date(exitDate);
            const positionAge = Math.floor((exitDateObj.getTime() - entryDate.getTime()) / (1000 * 60 * 60 * 24));

            if (positionAge > 1) {
                this.addLog(`ℹ️ [Re-Entry] Position is ${positionAge} days old — max allowed is 1 day. Not eligible.`);
                return;
            }

            // Rule 4: Must NOT be an expiry-day rollover exit
            const isNotExpiryDayExit = !exitReason.includes('Expiry');
            if (!isNotExpiryDayExit) {
                this.addLog(`ℹ️ [Re-Entry] Expiry rollover exit — re-entry not applicable`);
                return;
            }

            // ✅ All checks passed — schedule re-entry
            const reEntryTime = new Date(exitTime.getTime() + 2 * 60 * 1000);

            this.state.reEntry.isEligible = true;
            this.state.reEntry.hasReEntered = false;
            this.state.reEntry.originalExitTime = exitTime.toISOString();
            this.state.reEntry.originalExitReason = exitReason;
            this.state.reEntry.positionAge = positionAge;
            this.state.reEntry.scheduledReEntryTime = reEntryTime.toISOString();
            // CRITICAL: Save legs from the parameter (selectedStrikes is already [] at this point)
            this.state.reEntry.originalStrikes = JSON.parse(JSON.stringify(legsAtExit));

            this.addLog(`✅ [Re-Entry] ELIGIBLE — re-entry scheduled in 2 minutes`);
            this.addLog(`   - Position opened: ${this.state.positionEntryDate} (age: ${positionAge} day(s))`);
            this.addLog(`   - Exit time: ${exitTime.toLocaleTimeString('en-IN')} | Reason: ${exitReason}`);
            this.addLog(`   - Cutoff: ${this.state.reEntryCutoffTime} | Re-entry at: ${reEntryTime.toLocaleTimeString('en-IN')}`);
            this.addLog(`   - Saved ${this.state.reEntry.originalStrikes?.length ?? 0} original legs for expiry tracking`);

            this.state.nextAction = `Re-Entry at ${reEntryTime.toLocaleTimeString('en-IN')} (2 min after exit)`;

            // Schedule re-entry after 2 minutes
            this.scheduleReEntry(2 * 60 * 1000);

        } catch (error: any) {
            this.addLog(`❌ [Re-Entry] Error in detection: ${error.message}`);
        }
    }

    private scheduleReEntry(delayMs: number) {
        // Clear any existing timer
        if (this.reEntryTimer) {
            clearTimeout(this.reEntryTimer);
            this.reEntryTimer = null;
        }

        this.addLog(`⏰ [Re-Entry] Scheduling re-entry in ${delayMs / 1000} seconds`);

        // Schedule re-entry
        this.reEntryTimer = setTimeout(async () => {
            try {
                await this.executeReEntry();
            } catch (error: any) {
                this.addLog(`❌ [Re-Entry] Error during scheduled re-entry: ${error.message}`);
            } finally {
                this.reEntryTimer = null;
            }
        }, delayMs);
    }

    private async executeReEntry() {
        try {
            // Safety checks
            if (!this.state.reEntry.isEligible) {
                this.addLog('[Re-Entry] Not eligible for re-entry');
                return;
            }

            if (this.state.reEntry.hasReEntered) {
                this.addLog('[Re-Entry] Already re-entered today, skipping');
                return;
            }

            if (this.state.isPaused) {
                this.addLog('[Re-Entry] System is paused, skipping re-entry');
                return;
            }

            if (this.state.status !== 'EXIT_DONE' && this.state.status !== 'FORCE_EXITED' && this.state.status !== 'IDLE') {
                this.addLog(`[Re-Entry] Invalid status: ${this.state.status}, expected EXIT_DONE, FORCE_EXITED, or IDLE`);
                return;
            }

            this.addLog('🔄 [Re-Entry] Executing scheduled re-entry');

            // Mark as re-entered to prevent multiple attempts.
            // Also flag the incoming trade as a re-entry trade so that if it closes
            // the next day, detectAndScheduleReEntry will refuse to fire again.
            this.state.reEntry.hasReEntered = true;
            this.state.reEntry.isReEntryTrade = true;
            await this.syncToDb(true);

            // Execute entry logic
            this.addLog(`🔄 [Re-Entry] executing dynamic strike selection (Spot-based)...`);

            // Extract expiry from original strikes if available to ensure we stick to the same week
            let reEntryExpiry: string | undefined = undefined;
            if (this.state.reEntry.originalStrikes && this.state.reEntry.originalStrikes.length > 0) {
                // Parse expiry from symbol e.g., NIFTY23JAN26C24000
                const firstLeg = this.state.reEntry.originalStrikes[0];
                const match = firstLeg.symbol.match(/NIFTY(\d{2}[A-Z]{3}\d{2})/);
                if (match && match[1]) {
                    // Convert 23JAN26 -> 23-JAN-2026 format expected by selectStrikes (or whatever format it uses?)
                    // Wait, selectStrikes expects normalized format if possible, or matches against getAvailableExpiries.
                    // The standard option chain format has 23JAN26. 
                    // Let's pass it as is, but we might need to verify format match.
                    // getAvailableExpiries returns "13-JAN-2026".
                    // We need to convert "27JAN26" -> "27-JAN-2026".

                    const rawDate = match[1]; // 23JAN26
                    const day = rawDate.substring(0, 2);
                    const month = rawDate.substring(2, 5);
                    const yearShort = rawDate.substring(5, 7);
                    reEntryExpiry = `${day}-${month}-20${yearShort}`;
                    this.addLog(`🔄 [Re-Entry] Detected Original Expiry: ${reEntryExpiry}`);
                }
            }


            const expiries = await this.getAvailableExpiries();
            if (expiries.length === 0) return false;
            const currentExpiry = this.getCurrentWeekExpiry(expiries);

            // We use standard strategy selection logic because spot price might have changed
            // BUT we enforce the extracted expiry date if available
            await this.selectStrikes(reEntryExpiry || currentExpiry);

            await this.placeOrder(false);

            // Send notification
            await telegramService.sendMessage(
                `🔄 *Re-Entry Trade Executed*\n\n` +
                `Original Exit: ${this.state.reEntry.originalExitReason}\n` +
                `Exit Time: ${new Date(this.state.reEntry.originalExitTime).toLocaleTimeString('en-IN')}\n` +
                `Re-Entry Time: ${new Date().toLocaleTimeString('en-IN')}\n` +
                `Position Age: ${this.state.reEntry.positionAge} day\n\n` +
                `New positions taken automatically.`
            );

        } catch (error: any) {
            this.addLog(`❌ [Re-Entry] Error: ${error.message}`);
        }
    }

    // ========== END RE-ENTRY FEATURE METHODS ==========

    // --- Control Methods ---

    async pause() {
        this.addLog('⏸️ Strategy PAUSED by User.');
        telegramService.sendMessage('⏸️ <b>Strategy Paused</b>');
        await this.syncToDb();
    }

    async resumeMonitoring() {
        this.addLog('▶️ Strategy RESUMED by User.' + this.state.isPaused);
        if (!this.state.isPaused) return;
        this.state.isPaused = false;
        this.addLog('▶️ Strategy RESUMED by User.');
        telegramService.sendMessage('▶️ <b>Strategy Resumed</b>');
        await this.syncToDb();
        if (this.state.isActive) {
            this.checkExits();
        }
    }

    async manualExit() {
        this.addLog('🛑 Manual Kill Switch Triggered!');
        telegramService.sendMessage('🛑 <b>Manual Kill Switch Triggered!</b>\nExiting all positions and pausing strategy.');
        await this.exitAllPositions('MANUAL_KILL_SWITCH');
        // Pause after kill switch to prevent auto-reentry if any logic remains
        this.state.isPaused = true;
        this.state.status = 'FORCE_EXITED';
        await this.syncToDb(true);
    }

    async resetEngine() {
        // Only allow reset from FORCE_EXITED state
        if (this.state.status !== 'FORCE_EXITED') {
            throw new Error('Reset only allowed from FORCE_EXITED state');
        }

        if (!this.state.isVirtual && this.state.selectedStrikes.length > 0) {
            throw new Error('Cannot reset while broker-confirmed live positions remain. Close them before resetting.');
        }

        this.addLog('🔄 [System] Manual engine reset initiated...');

        // Clear any remaining positions (safety check)
        if (this.state.selectedStrikes.length > 0) {
            this.addLog('⚠️ [Reset] Clearing remaining positions...');
            this.state.selectedStrikes = [];
            await db.syncPositions([], this.getUid());
        }

        // Reset to IDLE state
        this.state.status = 'IDLE';
        this.state.isActive = false;
        this.state.isTradePlaced = false;
        this.state.isPaused = false;
        this.state.pnl = 0;
        this.state.peakProfit = 0;
        this.state.peakLoss = 0;
        this.state.engineActivity = 'Engine Reset';
        this.state.nextAction = 'Ready to Resume';
        this.state.monitoring = {
            profitTime: 0,
            lossTime: 0,
            adjustments: {},
            adjusted: {}
        };
        this.adjustmentOrderTokens.clear();

        await this.syncToDb(true);
        this.addLog('✅ [System] Engine manually reset to IDLE state');
        telegramService.sendMessage('🔄 <b>Engine Reset</b>\nStatus: IDLE\nReady for next cycle');
    }

    async triggerExpirySync() {
        // Guard: only sync if today >= the first stored expiry date (i.e. data is stale)
        try {
            const storedExpiries = await db.getManualExpiries();
            if (storedExpiries && storedExpiries.length > 0) {
                const firstExpiry = this.parseExpiryDate(storedExpiries[0]);
                const today = new Date();
                today.setHours(0, 0, 0, 0); // Normalize to start of day
                firstExpiry.setHours(0, 0, 0, 0);

                if (today < firstExpiry) {
                    this.addLog(`⏭️ [Auto-Sync] Skipped — first stored expiry (${storedExpiries[0]}) is still upcoming. No refresh needed.`);
                    return false;
                }
                this.addLog(`🔁 [Auto-Sync] First expiry ${storedExpiries[0]} reached or passed — refreshing from NSE...`);
            } else {
                this.addLog(`🔁 [Auto-Sync] No stored expiries found — fetching from NSE...`);
            }
        } catch (guardErr: any) {
            // If guard check fails, proceed with sync anyway (fail-safe)
            this.addLog(`⚠️ [Auto-Sync] Guard check failed (${guardErr.message}), proceeding with sync...`);
        }

        const maxAttempts = 3;
        let attempt = 0;

        while (attempt < maxAttempts) {
            attempt++;
            this.addLog(`🔄 [Auto-Sync] Attempt ${attempt}/${maxAttempts}: Fetching latest expiry dates from NSE...`);

            try {
                const expiries = await nseService.getExpiries('NIFTY');

                if (expiries && expiries.length > 0) {
                    const success = await db.setManualExpiries(expiries, this.getUid());
                    if (success) {
                        this.addLog(`✅ [Auto-Sync] Updated DB with ${expiries.length} expiries. Next: ${expiries[0]} → ${expiries[1] || '-'}`);
                        return true;
                    } else {
                        throw new Error('Failed to update DB (setManualExpiries returned false). Check RLS policies?');
                    }
                }
                throw new Error('No expiry dates found in NSE response');
            } catch (err: any) {
                console.error(`[Auto-Sync] Attempt ${attempt} Failed:`, err);

                if (attempt === maxAttempts) {
                    this.addLog(`❌ [Auto-Sync] Final Failure after ${maxAttempts} attempts: ${err.message}`);
                    return false; // Don't throw — cron should not crash on NSE failures
                }

                this.addLog(`⚠️ [Auto-Sync] Attempt ${attempt} failed: ${err.message}. Retrying in 5s...`);
                // Wait 5 seconds before retry
                await new Promise(r => setTimeout(r, 5000));
            }
        }
        return false;
    }

    private async updateMargins() {
        const isLoggedIn = shoonya.isLoggedIn();
        if (!isLoggedIn) {
            console.log('⚠️ [UpdateMargins] Skipped: Not logged in to Shoonya');
            return;
        }

        try {
            //console.log('Margin Res entered:');
            // 1. Get Available Margin (Cash + Collateral)
            const limits: any = await shoonya.getLimits();
            if (limits) {
                this.state.availableMargin = parseFloat(limits.cash) || 0;
            }

            // 2. Get Required Margin for current positions (if any)
            if (this.state.selectedStrikes.length > 0) {
                const orders = this.state.selectedStrikes.map(leg => ({
                    exch: 'NFO',
                    tsym: leg.symbol,
                    qty: leg.quantity.toString(),
                    prc: (leg.entryPrice || 0).toString(),
                    prd: 'M',
                    trantype: leg.side === 'BUY' ? 'B' : 'S',
                    prctyp: 'LMT'
                }));

                const primaryOrder = orders[0];
                const otherOrders = orders.slice(1);

                const payload = {
                    ...primaryOrder,
                    basketlists: otherOrders.length > 0 ? otherOrders : undefined
                };

                const marginRes: any = await shoonya.getBasketMargin(payload);
                //console.log('Margin Res:', marginRes);
                if (marginRes && marginRes.stat === 'Ok') {
                    // Mapping per user request:
                    // marginusedtrade -> Required Margin
                    // marginused -> Available Margin
                    if (marginRes.marginusedtrade) {
                        this.state.requiredMargin = parseFloat(marginRes.marginusedtrade);
                    }
                    if (marginRes.marginused) {
                        this.state.availableMargin = parseFloat(marginRes.marginused);
                    }
                } else if (marginRes && marginRes.margin) {
                    // Fallback to old format just in case
                    this.state.requiredMargin = parseFloat(marginRes.margin);
                }
            } else {
                this.state.requiredMargin = 0;
            }
            //console.log('Margin Res exited:');
        } catch (err) { }
    }
    private async monitorPnL() {
        // console.log(`[MonitorPnL] Tick. Status: ${this.state.status}`);
        if (this.state.status !== 'ACTIVE' && this.state.status !== 'ENTRY_DONE') {
            // console.log('[MonitorPnL] Skipped (Status not ACTIVE/ENTRY_DONE)');
            return;
        }

        try {
            // Update Margins periodically
            await this.updateMargins();

            // Recalculate PnL
            await this.calculatePnL();

            // Check Limits — delegate to checkExits() which enforces the shared 10-second
            // confirmation timer. Previously this cron path called exitAllPositions() instantly
            // (no timer), meaning a transient PnL spike during a single cron tick could close
            // all positions without the WebSocket path's confirmation window.
            this.checkExits();

            await this.syncToDb();

            // Log PnL Snapshot for Chart
            const now = new Date();
            const istNow = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
            const currentHour = istNow.getHours();
            const currentMinute = istNow.getMinutes();
            const isMarketOpen = (currentHour < 15) || (currentHour === 15 && currentMinute <= 30);

            // Only log if market is open AND PnL has changed significantly (or first log)
            if (isMarketOpen) {
                if (this.lastLoggedPnl === null || this.state.pnl !== this.lastLoggedPnl) {
                    await db.logPnlSnapshot(this.state.pnl, this.getUid());
                    this.lastLoggedPnl = this.state.pnl;
                }
            }

        } catch (err) {
            console.error('Monitor PnL Error:', err);
        }
    }
}

export const strategyEngine = new StrategyEngine();
