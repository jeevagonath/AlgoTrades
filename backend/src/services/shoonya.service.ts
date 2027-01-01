import { socketService } from './socket.service';
import { getDirectionalLimitPrice } from './order.pricing';
import { getErrorMessage } from '../utils/error-message';

const Api = require('../lib/RestApi');
const { API } = require('../lib/config');
import { db } from './supabase.service';

function maskUid(value: unknown): string {
    const uid = typeof value === 'string' ? value : '';
    if (!uid) return '[missing]';
    if (uid.length < 5) return '[redacted]';
    return `${uid.slice(0, 2)}***${uid.slice(-2)}`;
}

class ShoonyaService {
    private api: any;
    private session: any;
    private tickListeners: ((tick: any) => void)[] = [];
    private orderListeners: ((order: any) => void)[] = [];
    private wsStarted: boolean = false;
    private wsConnecting: boolean = false;
    private isSocketConnected: boolean = false;
    private pendingSubscriptions: string[] = [];
    private activeSubscriptions: Set<string> = new Set();
    private dailyStopTimer: NodeJS.Timeout | null = null;
    private dailyStartTimer: NodeJS.Timeout | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectDelay: number = 1000;
    private intentionalStop: boolean = false;
    private extendedMarketSessionProvider: (() => boolean) | null = null;

    constructor() {
        this.api = new Api({});
        this.api.onSessionExpired = () => this.handleSessionExpired();
        this.resumeSession();
        this.setupDaily4pmStop();
    }

    private handleSessionExpired(): void {
        this.session = null;
        this.api.setSessionDetails({});
        this.stopWebSocket();
        console.error('[Shoonya] Session expired; log in again to restore broker access.');
        void db.clearSession().catch(error => {
            console.error('[Shoonya] Failed to clear expired session from database:', error);
        });
    }

    private async resumeSession() {
        try {
            //console.log('[Shoonya] Attempting to resume session from database...');
            const { data, error } = await db.getSession();
            if (data && data.susertoken) {
                // Check if the session is from today
                const sessionDate = new Date(data.updated_at).toDateString();
                const today = new Date().toDateString();

                if (sessionDate === today) {
                    //console.log('[Shoonya] Resuming session for UID:', data.uid);
                    this.api.setSessionDetails(data);
                    this.session = data;
                } else {
                    //console.log('[Shoonya] Stale session found (Date:', sessionDate, '). Ignoring.');
                }
            } else {
                //console.log('[Shoonya] No active session found in database.');
            }
        } catch (err) {
            console.error('[Shoonya] Failed to resume session:', err);
        }
    }

    async getAuthToken() {
        return this.api.__susertoken;
    }

    async login(credentials: any) {
        return new Promise((resolve, reject) => {
            this.api.login(credentials)
                .then(async (res: any) => {
                    //console.log('[Shoonya] login response:', JSON.stringify(res, null, 2));
                    if (res.stat === 'Ok') {
                        this.intentionalStop = false;
                        this.session = res;
                        this.scheduleMarketLifecycle();
                        // Save session to database for persistence
                        await db.saveSession({
                            uid: credentials.userid,
                            susertoken: res.susertoken,
                            actid: res.actid
                        });
                        console.log('[Shoonya] Login token established.');
                        try {
                            await this.startWebSocket();
                        } catch (e) {
                            // startWebSocket now resolves when not logged in and only rejects on real WS errors
                            console.warn('[Shoonya] startWebSocket after login failed:', e);
                        }
                        resolve(res);
                    } else {
                        reject(res);
                    }
                })
                .catch(reject);
        });
    }

    /**
     * New GenAcsTok OAuth flow — exchanges the browser-login code for an access token.
     * @param code      Code from Shoonya browser redirect URL
     * @param appKey    Client Id from Shoonya API Key page
     * @param secretKey Secret Code from Shoonya API Key page
     */
    async loginWithCode(code: string, appKey: string, secretKey: string) {
        const normalizedAppKey = appKey.endsWith('_U') ? appKey.slice(0, -2) : appKey;
        const normalizeId = (id: any) => typeof id === 'string' ? id.replace(/_U$/, '') : id;

        return new Promise((resolve, reject) => {
            // Ensure the appKey passed to Shoonya matches the key used during browser auth.
            // The front-end opens the OAuth URL with `<baseAppKey>_U`. If the received appKey
            // does not end with `_U`, append it so the checksum matches.
            const apiAppKey = appKey.endsWith('_U') ? appKey : `${appKey}_U`;

            // Pass the appKey with _U to the API wrapper so checksum matches the authorization request
            this.api.gen_access_token(code, apiAppKey, secretKey)
                .then(async (res: any) => {
                    //console.log('[Shoonya] loginWithCode response:', JSON.stringify(res, null, 2));
                    if (res.stat === 'Ok') {
                        // Map access_token → susertoken for full app compatibility
                        const uid = normalizeId(res.uid || res.USERID || normalizedAppKey);
                        const actid = normalizeId(res.actid || res.uid || res.USERID || normalizedAppKey);
                        const sessionData = {
                            ...res,
                            susertoken: res.access_token,
                            uid,
                            actid
                        };

                        // Call QuickAuth after GenAcsTok and log the full response for debugging.
                        // try {
                        //     const quickAuthParams = {
                        //         source: 'API',
                        //         apkversion: 'js:1.0.0',
                        //         uid,
                        //         pwd: res.access_token,
                        //         factor2: '',
                        //         vc: 'FA22136_U',
                        //         appkey: apiAppKey,
                        //         imei: 'abc1234'
                        //     };
                        //     const quickAuthResponse = await this.api.quick_auth(quickAuthParams);
                        //     console.log('[Shoonya] QuickAuth after GenAcsTok full response:', JSON.stringify(quickAuthResponse, null, 2));
                        // } catch (err) {
                        //     console.error('[Shoonya] QuickAuth after GenAcsTok failed:', err);
                        // }

                        this.intentionalStop = false;
                        this.session = sessionData;
                        this.api.setSessionDetails(sessionData);
                        // Persist session to Supabase
                        await db.saveSession({
                            uid,
                            susertoken: res.access_token,
                            actid
                        });
                        try {
                            await this.startWebSocket();
                        } catch (e) {
                            console.warn('[Shoonya] startWebSocket after loginWithCode failed:', e);
                        }
                        console.log('[Shoonya] OAuth session token established.');
                        resolve(sessionData);
                    } else {
                        reject(res);
                    }
                })
                .catch(reject);
        });
    }

    async logout() {
        try {
            // ⚠️ Safety check: warn loudly if logout is called while a live strategy is running.
            // Stopping the WebSocket kills the live price feed. The engine's monitorPnL cron will
            // continue running with frozen (stale) LTPs, which prevents spurious exits but means
            // P&L figures will be inaccurate until the user logs back in.
            try {
                const { db: dbSvc } = await import('./supabase.service');
                const savedState: any = await dbSvc.getState();
                if (savedState && (savedState.status === 'ACTIVE' || savedState.status === 'ENTRY_DONE')) {
                    console.warn('');
                    console.warn('╔══════════════════════════════════════════════════════════╗');
                    console.warn('║  ⚠️  WARNING: LOGOUT CALLED WITH ACTIVE STRATEGY TRADE   ║');
                    console.warn(`║  Strategy Status: ${savedState.status.padEnd(38)}║`);
                    console.warn('║  WebSocket will stop → LTPs will FREEZE.                 ║');
                    console.warn('║  Re-login immediately to restore live price feed.         ║');
                    console.warn('╚══════════════════════════════════════════════════════════╝');
                    console.warn('');
                }
            } catch (_) { /* Non-blocking — don't prevent logout */ }

            // Stop WebSocket and clear timers to prevent heartbeat logs after logout
            this.stopWebSocket();
            this.clearDailyStopTimer();
            this.clearDailyLifecycleTimers();
            // Call API logout
            if (this.api.logout) {
                await this.api.logout();
            }
            this.session = null;
            this.api.setSessionDetails({});
            await db.clearSession();
            console.log('[Shoonya] Logged out successfully and session cleared from DB.');
        } catch (err) {
            console.error('[Shoonya] Logout failed:', err);
            throw err;
        }
    }

    private stopWebSocket() {
        try {
            this.intentionalStop = true;
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
            if (this.api && this.api.stop_websocket) {
                this.api.stop_websocket();
            }
            this.wsStarted = false;
            this.wsConnecting = false;
            this.isSocketConnected = false;
            console.log('[Shoonya] WebSocket stopped intentionally.');
        } catch (err) {
            console.error('[Shoonya] stopWebSocket error:', err);
        }
    }

    private clearDailyStopTimer() {
        if (this.dailyStopTimer) {
            clearTimeout(this.dailyStopTimer);
            this.dailyStopTimer = null;
        }
    }

    private stopWebSocketAt4pm() {
        if (this.extendedMarketSessionProvider?.()) {
            console.log('[Shoonya] Keeping WebSocket open for an enabled extended-hours strategy.');
            return;
        }
        console.log('[Shoonya] Auto-stopping WebSocket at 4pm (weekdays).');
        this.stopWebSocket();
    }

    private async startWebSocketAt9am() {
        const india = this.getIndiaNowParts();
        if (!['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(india.weekday)) return;
        this.intentionalStop = false;
        if (!this.shouldRunMarketWebSocket()) return;
        console.log('[Shoonya] Starting WebSocket for market hours (9 AM–4 PM IST).');
        await this.startWebSocket();
    }

    private scheduleMarketLifecycle() {
        this.clearDailyLifecycleTimers();

        const india = this.getIndiaNowParts();
        const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(india.weekday);

        if (isWeekday) {
            const startAt = this.getNextIndiaTime(9, 0);
            const delayToStart = Math.max(0, startAt.getTime() - Date.now());
            this.dailyStartTimer = setTimeout(() => {
                void this.startWebSocketAt9am().catch(error => {
                    console.error('[Shoonya] Scheduled WebSocket startup failed:', error);
                });
                this.scheduleMarketLifecycle();
            }, delayToStart);

            const stopAt = this.getNextIndiaTime(16, 0);
            const delayToStop = Math.max(0, stopAt.getTime() - Date.now());
            this.dailyStopTimer = setTimeout(() => {
                this.stopWebSocketAt4pm();
                this.scheduleMarketLifecycle();
            }, delayToStop);

            console.log(`[Shoonya] Market WebSocket schedule: start=${startAt.toISOString()}, stop=${stopAt.toISOString()} (IST)`);
        }

        if (this.shouldRunMarketWebSocket()) {
            this.intentionalStop = false;
            void this.startWebSocket().catch(error => {
                console.error('[Shoonya] WebSocket startup failed:', error);
            });
        }
    }

    private setupDaily4pmStop() {
        this.scheduleMarketLifecycle();
    }

    private getIndiaNowParts() {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Kolkata',
            weekday: 'short',
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        }).formatToParts(new Date());
        const value = (type: string) => parts.find(p => p.type === type)?.value || '';
        return {
            weekday: value('weekday'),
            year: Number(value('year')),
            month: Number(value('month')),
            day: Number(value('day')),
            hour: Number(value('hour')),
            minute: Number(value('minute')),
            second: Number(value('second'))
        };
    }

    private shouldRunMarketWebSocket(): boolean {
        if (this.intentionalStop) return false;
        const now = this.getIndiaNowParts();
        const minutes = now.hour * 60 + now.minute;
        const regularWeekdaySession = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(now.weekday)
            && minutes >= (9 * 60)
            && minutes < (16 * 60);
        return regularWeekdaySession
            || Boolean(this.extendedMarketSessionProvider?.());
    }

    setExtendedMarketSessionProvider(provider: (() => boolean) | null): void {
        this.extendedMarketSessionProvider = provider;
    }

    async ensureMarketWebSocket(): Promise<void> {
        this.intentionalStop = false;
        if (this.shouldRunMarketWebSocket()) {
            await this.startWebSocket();
        } else if (this.wsStarted || this.wsConnecting) {
            this.stopWebSocket();
        }
    }

    private getNextIndiaTime(hour: number, minute: number = 0): Date {
        const now = this.getIndiaNowParts();
        let target = new Date(Date.UTC(now.year, now.month - 1, now.day, hour - 5, minute - 30));

        while (true) {
            const indiaTarget = new Intl.DateTimeFormat('en-US', {
                timeZone: 'Asia/Kolkata', weekday: 'short'
            }).format(target);
            if (['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(indiaTarget) && target.getTime() > Date.now()) {
                return target;
            }
            target = new Date(target.getTime() + 24 * 60 * 60 * 1000);
        }
    }

    private clearDailyLifecycleTimers() {
        if (this.dailyStopTimer) clearTimeout(this.dailyStopTimer);
        if (this.dailyStartTimer) clearTimeout(this.dailyStartTimer);
        this.dailyStopTimer = null;
        this.dailyStartTimer = null;
    }

    async searchScrip(exchange: string, searchtext: string) {
        return new Promise((resolve, reject) => {
            this.api.searchscrip(exchange, searchtext)
                .then((res: any) => {
                    if (res.stat === 'Ok') {
                        resolve(res.values);
                    } else {
                        reject(res);
                    }
                })
                .catch(reject);
        });
    }

    async getOptionChain(exchange: string, tradingsymbol: string, strikeprice: number, count: number = 50) {
        const logDiagnostics = exchange.toUpperCase() === 'MCX';
        const endpoint = `${API.loginEndpoint || API.endpoint}/GetOptionChain`;
        if (logDiagnostics) {
            console.info('[Shoonya GetOptionChain] Request', {
                method: 'POST',
                url: endpoint,
                contentType: 'application/x-www-form-urlencoded',
                jData: {
                    uid: maskUid(this.api?.__username),
                    exch: exchange,
                    tsym: tradingsymbol,
                    strprc: String(strikeprice),
                    cnt: String(count)
                },
                jKey: this.api?.__susertoken ? '[REDACTED; sent]' : '[REDACTED; missing]'
            });
        }

        return new Promise((resolve, reject) => {
            this.api.get_option_chain(exchange, tradingsymbol, strikeprice, count)
                .then((res: any) => {
                    if (logDiagnostics) {
                        console.info('[Shoonya GetOptionChain] Response', {
                            stat: res?.stat,
                            emsg: res?.emsg,
                            values: res?.values
                        });
                    }

                    if (res.stat === 'Ok') {
                        resolve(res.values);
                    } else {
                        resolve(res.values || []); // Res stat might be ok but values empty
                    }
                })
                .catch((error: unknown) => {
                    if (logDiagnostics) {
                        console.error('[Shoonya GetOptionChain] Request failed:', getErrorMessage(error));
                    }
                    reject(error instanceof Error ? error : new Error(getErrorMessage(error)));
                });
        });
    }

    async getOptionGreek(params: {
        exch: 'NFO';
        tsym: string;
        exd: string;
        strprc: number;
        sptprc: number;
        cnt: number;
        ltp: number;
        int_rate: number;
        volatility: number;
        optt: 'CE' | 'PE';
    }): Promise<Record<string, unknown>> {
        if (!this.api.get_option_greek) {
            throw new Error('Shoonya GetOptionGreek API is unavailable');
        }
        if (params.exch !== 'NFO' || !params.tsym.trim() || !params.exd
            || !Number.isFinite(params.strprc) || params.strprc <= 0
            || !Number.isFinite(params.sptprc) || params.sptprc <= 0
            || !Number.isInteger(params.cnt) || params.cnt <= 0
            || !Number.isFinite(params.ltp) || params.ltp < 0
            || !Number.isFinite(params.int_rate)
            || !Number.isFinite(params.volatility) || params.volatility <= 0
            || (params.optt !== 'CE' && params.optt !== 'PE')) {
            throw new Error('Invalid inputs for Shoonya GetOptionGreek');
        }
        const result = await this.api.get_option_greek(params);
        if (!result || String(result.stat || '').toUpperCase() !== 'OK') {
            throw new Error(result?.emsg || 'Shoonya GetOptionGreek request failed');
        }
        return result as Record<string, unknown>;
    }

    async getQuotes(exchange: string, token: string) {
        console.log(`[GetQuotes] REQUEST: uid=${this.session?.uid || 'missing'}, exch=${exchange}, token=${token}, susertoken=${this.session?.susertoken ? 'present' : 'missing'}`);
        if (!this.session || !this.session.uid) {
            console.warn('[Shoonya] getQuotes skipped: session or uid missing');
            return Promise.resolve({ stat: 'Not_Ok', emsg: 'Session Missing' });
        }
        return new Promise((resolve, reject) => {
            this.api.get_quotes(exchange, token)
                .then((res: any) => {
                    //console.log(`[GetQuotes] RESPONSE for token ${token}:`, JSON.stringify(res, null, 2));
                    if (res.stat === 'Ok') {
                        resolve(res);
                    } else {
                        console.error(`[GetQuotes] ERROR for token ${token}:`, res);
                        reject(new Error(getErrorMessage(res)));
                    }
                })
                .catch((err: any) => {
                    console.error(`[GetQuotes] EXCEPTION for token ${token}:`, err);
                    reject(err instanceof Error ? err : new Error(getErrorMessage(err)));
                });
        });
    }

    async getMarketableLimitPrice(
        exchange: string,
        token: string,
        transactionType: 'B' | 'S',
        offset: number
    ): Promise<{ price: number; ltp: number; tickSize: number }> {
        if (!Number.isFinite(offset) || offset < 0) {
            throw new Error('LMT price offset must be a non-negative finite number');
        }
        const quote: any = await this.getQuotes(exchange, token);
        const ltp = Number(quote?.lp);
        const tickSize = Number(quote?.ti);
        if (quote?.stat !== 'Ok' || !Number.isFinite(ltp) || ltp <= 0
            || !Number.isFinite(tickSize) || tickSize <= 0) {
            throw new Error(`Shoonya returned an invalid ${exchange} quote or tick size for token ${token}`);
        }
        const price = getDirectionalLimitPrice(ltp, offset, tickSize, transactionType);
        if (!Number.isFinite(price) || price <= 0) {
            throw new Error(`Shoonya LMT price for ${exchange} token ${token} is invalid`);
        }
        return { price, ltp, tickSize };
    }

    async getSecurityInfo(exchange: string, token: string) {
        if (!this.api.get_security_info) {
            throw new Error('Shoonya GetSecurityInfo API is unavailable');
        }
        const result = await this.api.get_security_info(exchange, token);
        if (result?.stat !== 'Ok') {
            throw new Error(result?.emsg || `Shoonya returned invalid security information for ${exchange} token ${token}`);
        }
        return result;
    }

    async getTimePriceSeries(exchange: string, token: string, starttime: string, endtime: string, interval: string) {
        if (!this.api.get_time_price_series) {
            throw new Error('Shoonya TPSeries API is unavailable');
        }
        const result = await this.api.get_time_price_series({
            exchange,
            token,
            starttime,
            endtime,
            interval
        });
        if (!Array.isArray(result)) {
            throw new Error(result?.emsg || 'Shoonya returned an invalid TPSeries response');
        }
        return result;
    }

    startWebSocket(onTick?: (tick: any) => void, onOrder?: (order: any) => void) {
        return new Promise<void>(async (resolve, reject) => {
            if (onTick) this.tickListeners.push(onTick);
            if (onOrder) this.orderListeners.push(onOrder);

            if (!this.shouldRunMarketWebSocket()) {
                console.log('[Shoonya] WebSocket start skipped outside weekday 9 AM–4 PM IST market hours.');
                resolve();
                return;
            }

            if (this.wsStarted || this.wsConnecting) {
                resolve();
                return;
            }

            // If not logged in, try to resume a session first. If still not logged in,
            // don't reject the whole service startup — resolve and defer websocket
            // connection until after a successful login.
            if (!this.isLoggedIn()) {
                try {
                    await this.resumeSession();
                } catch (e) {
                    // ignore resume errors
                }

                if (!this.isLoggedIn()) {
                    console.warn('[Shoonya] Cannot start WebSocket: Not logged in. Deferring until login.');
                    // Leave wsConnecting false and return successfully so callers don't crash
                    resolve();
                    return;
                }
            }

            this.wsConnecting = true;
            const wsPromise = this.api.start_websocket({
                socket_open: () => {
                    // Connection acknowledged by Shoonya (t == 'ck')
                    this.wsConnecting = false;
                    this.wsStarted = true;
                    this.isSocketConnected = true;

                    // Auto subscribe to Nifty spot
                    if (this.api.web_socket) {
                        this.api.subscribe(['NSE|26000']);
                    }

                    // Flush pending subscriptions
                    if (this.pendingSubscriptions.length > 0) {
                        console.log(`[Shoonya] Flushing ${this.pendingSubscriptions.length} pending subscriptions...`);
                        this.api.subscribe(this.pendingSubscriptions);
                        this.pendingSubscriptions = [];
                    }

                    // Restore subscriptions after reconnect
                    const subscriptionsToRestore = Array.from(this.activeSubscriptions);
                    if (this.pendingSubscriptions.length > 0) {
                        subscriptionsToRestore.push(...this.pendingSubscriptions);
                    }
                    if (subscriptionsToRestore.length > 0) {
                        const uniqueSubscriptions = Array.from(new Set(subscriptionsToRestore));
                        console.log(`[Shoonya] Restoring ${uniqueSubscriptions.length} WebSocket subscriptions...`);
                        this.api.subscribe(uniqueSubscriptions);
                        uniqueSubscriptions.forEach(token => this.activeSubscriptions.add(token));
                        this.pendingSubscriptions = [];
                    }

                    resolve();
                },
                socket_close: () => {
                    this.isSocketConnected = false;
                    this.wsStarted = false;
                    this.wsConnecting = false;
                    console.warn('[Shoonya] WebSocket closed');
                },
                socket_error: () => {
                    this.isSocketConnected = false;
                    this.wsStarted = false;
                    this.wsConnecting = false;
                    console.error('[Shoonya] WebSocket error');
                },
                shouldReconnect: () => this.shouldRunMarketWebSocket(),
                quote: (tick: any) => {
                    // Log only important ticks to avoid flooding
                    if (tick.tk === '26000') {
                        // console.log('[Shoonya] Nifty Spot Tick:', tick.lp);
                    }

                    // Debug: log raw ticks when token is pending subscription or appears suspicious
                    try {
                        const tokenStr = String(tick.tk);
                        const lpNum = parseFloat(tick.lp);
                        const isPending = Array.isArray(this.pendingSubscriptions) && this.pendingSubscriptions.some((t: string) => t.endsWith(`|${tokenStr}`));
                        if (isPending || (!isNaN(lpNum) && lpNum > 5000)) {
                            //console.log(`[Shoonya] Raw tick tk=${tokenStr} lp=${tick.lp} pending=${isPending}`);
                        }
                    } catch (e) {
                        console.log(`[Shoonya] Error - Raw tick tk=${tick.tk} lp=${tick.lp} Error:`, e);
                    }

                    this.tickListeners.forEach(cb => cb(tick));
                    // Also emit globally for UI convenience
                    socketService.emit('tick', tick);
                },
                order: (order: any) => {
                    //console.log('[Shoonya] Order Update:', order);
                    this.orderListeners.forEach(cb => cb(order));
                }
            });

            // Handle if start_websocket returns a promise or not
            if (wsPromise && typeof wsPromise.catch === 'function') {
                wsPromise.catch((err: any) => {
                    this.wsConnecting = false;
                    console.error('[Shoonya] start_websocket failed:', err);
                    reject(err);
                });
            } else {
                // If no promise returned, assume connection will happen asynchronously via callbacks
                console.log('[Shoonya] start_websocket called (returns undefined, relying on callbacks)');
            }
        });
    }

    subscribe(tokens: string[]) {
        tokens.forEach(token => this.activeSubscriptions.add(token));
        if (!this.wsStarted) {
            //console.log('[Shoonya] Subscribe called but WS not started. Initializing...');
            this.startWebSocket();
        }

        if (this.isSocketConnected && this.api && this.api.web_socket) {
            try {
                //console.log('[Shoonya] Subscribing to tokens:', tokens);
                this.api.subscribe(tokens);
            } catch (e) {
                console.error('[Shoonya] Subscription error:', e);
            }
        } else {
            console.log(`[Shoonya] Socket not ready. Queueing ${tokens.length} tokens for subscription.`);
            this.pendingSubscriptions.push(...tokens);
        }
    }

    unsubscribe(tokens: string[]) {
        this.api.unsubscribe(tokens);
    }

    isLoggedIn() {
        return !!this.session?.susertoken && !!this.api.__susertoken;
    }

    async placeOrder(orderParams: any) {
        return new Promise((resolve, reject) => {
            // Use the correct wrapper method 'place_order' (snake_case) defined in RestApi.js
            if (this.api.place_order) {
                try {
                    const res = this.api.place_order(orderParams);
                    // RestApi wrapper returns a promise directly in some versions, or we handle the result
                    Promise.resolve(res).then(resolve).catch(reject);
                } catch (e) {
                    reject(e);
                }
            } else {
                reject(new Error('API place_order method not found'));
            }
        });
    }

    async cancelOrder(orderId: string) {
        if (!this.api.cancel_order) {
            throw new Error('API cancel_order method not found');
        }
        const result = await this.api.cancel_order(orderId);
        if (!result || result.stat !== 'Ok') {
            throw new Error(result?.emsg || `Shoonya did not cancel order ${orderId}`);
        }
        return result;
    }

    async modifyOrder(order: {
        orderId: string;
        exchange: string;
        tradingSymbol: string;
        quantity: number;
        price: number;
        priceType: 'LMT' | 'SL-LMT';
        triggerPrice?: number;
    }) {
        if (!this.api.modify_order) throw new Error('Shoonya ModifyOrder API is unavailable');
        const result = await this.api.modify_order({
            orderno: order.orderId,
            exchange: order.exchange,
            tradingsymbol: order.tradingSymbol,
            newquantity: order.quantity,
            newprice_type: order.priceType,
            newprice: order.price,
            newtrigger_price: order.triggerPrice
        });
        if (!result || result.stat !== 'Ok') {
            throw new Error(result?.emsg || `Shoonya did not modify order ${order.orderId}`);
        }
        return result;
    }

    getSessionDetails() {
        return this.session;
    }

    async getOrderBook() {
        return new Promise((resolve, reject) => {
            // Corrected method name: get_orderbook (no underscore between order and book)
            if (!this.api.get_orderbook) {
                console.error('[Shoonya] get_orderbook method missing in API wrapper');
                resolve([]);
                return;
            }
            this.api.get_orderbook()
                .then((res: any) => {
                    resolve(res || []);
                })
                .catch((err: any) => {
                    console.error('[Shoonya] Order book fetch failed:', err);
                    resolve([]);
                });
        });
    }

    async getOrderBookStrict(): Promise<any[]> {
        if (!this.api.get_orderbook) {
            throw new Error('Shoonya OrderBook method is unavailable');
        }
        const result = await this.api.get_orderbook();
        if (!Array.isArray(result)) {
            throw new Error(result?.emsg || 'Shoonya returned an invalid OrderBook response');
        }
        if (result.some((row: any) => row?.stat === 'Not_Ok')) {
            throw new Error(result.find((row: any) => row?.stat === 'Not_Ok')?.emsg || 'Shoonya OrderBook request failed');
        }
        return result;
    }

    async getTradeBook(): Promise<any[]> {
        if (!this.api.get_tradebook) {
            throw new Error('Shoonya TradeBook method is unavailable');
        }

        const result = await this.api.get_tradebook();
        if (!Array.isArray(result)) {
            throw new Error(result?.emsg || 'Shoonya returned an invalid TradeBook response');
        }
        if (result.some((row: any) => row?.stat === 'Not_Ok')) {
            throw new Error(result.find((row: any) => row?.stat === 'Not_Ok')?.emsg || 'Shoonya TradeBook request failed');
        }

        return result;
    }

    async getPositionsStrict(): Promise<any[]> {
        if (!this.api.get_positions) {
            throw new Error('Shoonya PositionBook API is unavailable');
        }
        const result = await this.api.get_positions();
        if (!Array.isArray(result)) {
            throw new Error(result?.emsg || 'Shoonya returned an invalid PositionBook response');
        }
        if (result.some((row: any) => row?.stat === 'Not_Ok')) {
            throw new Error(result.find((row: any) => row?.stat === 'Not_Ok')?.emsg || 'Shoonya PositionBook request failed');
        }
        return result;
    }

    // Add more methods as needed...
    async getLimits() {
        return new Promise((resolve, reject) => {
            if (!this.api.get_limits) {
                // If API wrapper doesn't have it (it should), return empty or reject
                reject('API get_limits not defined');
                return;
            }
            this.api.get_limits()
                .then((res: any) => {
                    if (res.stat === 'Ok') {
                        resolve(res);
                    } else {
                        reject(res);
                    }
                })
                .catch(reject);
        });
    }

    async getBasketMargin(params: any) {
        return new Promise((resolve, reject) => {
         //   console.log('[Shoonya] getBasketMargin Request:', JSON.stringify(params, null, 2));

            if (!this.api.basket_margin) {
                reject('API basket_margin not defined');
                return;
            }

            this.api.basket_margin(params)
                .then((res: any) => {
                    // console.log('[Shoonya] getBasketMargin Response:', JSON.stringify(res, null, 2));
                    if (res.stat === 'Ok') {
                        resolve(res);
                    } else {
                        reject(res);
                    }
                })
                .catch((err: any) => {
                    console.error('[Shoonya] getBasketMargin Error:', err);
                    reject(err);
                });
        });
    }

    async getUserDetails() {
        return new Promise((resolve, reject) => {
            if (!this.api.get_user_details) {
                reject('API get_user_details not defined');
                return;
            }
            this.api.get_user_details()
                .then((res: any) => {
                    if (res.stat === 'Ok') {
                        resolve(res);
                    } else {
                        reject(res);
                    }
                })
                .catch(reject);
        });
    }

    getUserDetailsRequestPreview() {
        const requestData: Record<string, string> = {
            uid: this.api.__username
        };
        if (this.api.__accountid) requestData.actid = this.api.__accountid;

        return {
            url: `${API.loginEndpoint || API.endpoint}/UserDetails`,
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `jData=${JSON.stringify(requestData)}&jKey=[REDACTED]`
        };
    }

    async getClientDetails() {
        return new Promise((resolve, reject) => {
            if (!this.api.get_client_details) {
                reject('API get_client_details not defined');
                return;
            }
            this.api.get_client_details()
                .then((res: any) => {
                    if (res.stat === 'Ok') {
                        resolve(res);
                    } else {
                        reject(res);
                    }
                })
                .catch(reject);
        });
    }

    async getIndexList(exchange: string) {
        return new Promise((resolve, reject) => {
            if (!this.api.get_index_list) {
                reject('API get_index_list not defined');
                return;
            }

            if (!this.isLoggedIn()) {
                reject('Not/Shoonya Session Invalid');
                return;
            }

            this.api.get_index_list(exchange)
                .then((res: any) => {
                    if (res.stat === 'Ok') {
                        // Log the response as requested
                        console.log(`[Shoonya] Index List for ${exchange}:`, JSON.stringify(res.values, null, 2));
                        resolve(res.values);
                    } else {
                        console.error(`[Shoonya] Failed to get index list for ${exchange}:`, res);
                        reject(new Error(res.emsg || 'Unknown Shoonya API Error'));
                    }
                })
                .catch(reject);
        });
    }
}

export const shoonya = new ShoonyaService();
