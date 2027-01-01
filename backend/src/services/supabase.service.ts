import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://anuhnacfmzyjqmoxmubg.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'sb_publishable_UHsUNkJQRw5cwn7H9EeKxg_hRc0GCG_';

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: {
        autoRefreshToken: false,
        persistSession: false
    }
});

export const db = {
    async updateState(state: any, uid?: string) {
        // Build payload dynamically to avoid sending undefined fields
        const payload: any = { id: 1, updated_at: new Date().toISOString() };

        if (uid) payload.uid = uid; // Add UID to payload

        if (state.status !== undefined) payload.status = state.status;
        if (state.isActive !== undefined) payload.is_active = state.isActive;
        if (state.isVirtual !== undefined) payload.is_virtual = state.isVirtual;
        if (state.isTradePlaced !== undefined) payload.is_trade_placed = state.isTradePlaced;
        if (state.pnl !== undefined) payload.pnl = state.pnl;
        if (state.peakProfit !== undefined) payload.peak_profit = state.peakProfit;
        if (state.peakLoss !== undefined) payload.peak_loss = state.peakLoss;
        if (state.entryTime !== undefined) payload.entry_time = state.entryTime;
        if (state.exitTime !== undefined) payload.exit_time = state.exitTime;
        if (state.targetPnl !== undefined) payload.target_pnl = state.targetPnl;
        if (state.stopLossPnl !== undefined) payload.stop_loss_pnl = state.stopLossPnl;
        if (state.telegramToken !== undefined) payload.telegram_token = state.telegramToken || '';
        if (state.telegramChatId !== undefined) payload.telegram_chat_id = state.telegramChatId || '';
        if (state.nextAction !== undefined) payload.next_action = state.nextAction;
        if (state.engineActivity !== undefined) payload.engine_activity = state.engineActivity;
        if (state.reEntryCutoffTime !== undefined) payload.re_entry_cutoff_time = state.reEntryCutoffTime;
        if (state.requiredMargin !== undefined) payload.required_margin = state.requiredMargin;
        if (state.availableMargin !== undefined) payload.available_margin = state.availableMargin;
        // Fix: Persist re_entry state object
        if (state.reEntry !== undefined) payload.re_entry = state.reEntry;
        // Fix: Persist positionEntryDate — critical for next-day re-entry eligibility
        if (state.positionEntryDate !== undefined) payload.position_entry_date = state.positionEntryDate || null;

        //console.log('[DB] Updating state with payload:', JSON.stringify(payload, null, 2));

        const { data, error } = await supabase
            .from('strategy_state')
            .upsert(payload);

        if (error) {
            console.error('Supabase State Update Error:', error);
            console.error('Error details:', JSON.stringify(error, null, 2));
        } else {
            //console.log('[DB] State updated successfully');
            // Emit real-time state update
            import('./socket.service').then(({ socketService }) => {
                socketService.emit('state_updated', {
                    status: state.status,
                    engineActivity: state.engineActivity,
                    nextAction: state.nextAction,
                    isPaused: state.isPaused,
                    isActive: state.isActive
                });
            }).catch(() => { });
        }
        return { data, error };
    },

    async syncPositions(legs: any[], uid?: string) {
        // Fetch existing positions to preserve created_at timestamps
        const { data: existingPositions } = await supabase
            .from('positions')
            .select('instrument_token, created_at');

        const existingMap = new Map(
            (existingPositions || []).map((p: any) => [p.instrument_token, p.created_at])
        );
        const syncTimestamp = new Date().toISOString();

        // Clear old positions and insert new ones
        const { error: deleteError } = await supabase.from('positions').delete().neq('id', 0);
        if (deleteError) {
            console.error('Supabase Positions Clear Error:', deleteError);
            throw new Error(`Could not clear positions before sync: ${deleteError.message}`);
        }

        if (legs.length > 0) {
            const { data, error } = await supabase
                .from('positions')
                .insert(legs.map(l => {
                    const existingCreatedAt = existingMap.get(l.token);
                    return {
                        uid: uid, // Add UID
                        instrument_token: l.token,
                        symbol: l.symbol,
                        type: l.type,
                        side: l.side,
                        strike: l.strike,
                        entry_price: l.entryPrice,
                        ltp: l.ltp,
                        quantity: l.quantity,
                        tier: l.tier,
                        is_adjusted: l.isAdjusted || false,
                        created_at: existingCreatedAt || syncTimestamp
                    };
                }));

            if (error) {
                console.error('Supabase Positions Sync Error:', error);
                throw new Error(`Could not sync positions: ${error.message}`);
            } else {
                // Emit real-time positions update
                import('./socket.service').then(({ socketService }) => {
                    socketService.emit('positions_updated', legs);
                }).catch(() => { });
            }

            return { data, error };
        }
    },

    async getNiftyWeeklyConfig() {
        const { data, error } = await supabase
            .from('nifty_weekly_strategy_config')
            .select('enabled, config')
            .eq('id', 'default')
            .maybeSingle();
        if (error) throw new Error(`Could not load NIFTY weekly strategy config: ${error.message}`);
        return data;
    },

    async saveNiftyWeeklyConfig(enabled: boolean, config: object) {
        const { data, error } = await supabase
            .from('nifty_weekly_strategy_config')
            .upsert({
                id: 'default',
                enabled,
                config,
                updated_at: new Date().toISOString()
            })
            .select('enabled, config')
            .single();
        if (error) throw new Error(`Could not save NIFTY weekly strategy config: ${error.message}`);
        return data;
    },

    async getNiftyWeeklyRun(expiry: string) {
        const { data, error } = await supabase
            .from('nifty_weekly_strategy_runs')
            .select('weekly_expiry, status, data')
            .eq('weekly_expiry', expiry)
            .maybeSingle();
        if (error) throw new Error(`Could not load NIFTY weekly run: ${error.message}`);
        return data;
    },

    async getActiveNiftyWeeklyRun() {
        const { data, error } = await supabase
            .from('nifty_weekly_strategy_runs')
            .select('weekly_expiry, status, data')
            .in('status', ['ENTERING', 'ACTIVE', 'EXITING'])
            .order('weekly_expiry', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw new Error(`Could not load active NIFTY weekly run: ${error.message}`);
        return data;
    },

    async createNiftyWeeklyRun(expiry: string, status: string, data: object) {
        const { data: row, error } = await supabase
            .from('nifty_weekly_strategy_runs')
            .insert({
                weekly_expiry: expiry,
                status,
                data,
                updated_at: new Date().toISOString()
            })
            .select('weekly_expiry, status, data')
            .single();
        if (error?.code === '23505') return null;
        if (error) throw new Error(`Could not create NIFTY weekly run: ${error.message}`);
        return row;
    },

    async updateNiftyWeeklyRun(expiry: string, status: string, data: object) {
        const { data: row, error } = await supabase
            .from('nifty_weekly_strategy_runs')
            .update({ status, data, updated_at: new Date().toISOString() })
            .eq('weekly_expiry', expiry)
            .select('weekly_expiry, status, data')
            .single();
        if (error) throw new Error(`Could not update NIFTY weekly run: ${error.message}`);
        return row;
    },

    async getNiftyWeeklyRuns(limit: number = 30) {
        const { data, error } = await supabase
            .from('nifty_weekly_strategy_runs')
            .select('weekly_expiry, status, data, updated_at')
            .order('weekly_expiry', { ascending: false })
            .limit(limit);
        if (error) throw new Error(`Could not load NIFTY weekly run history: ${error.message}`);
        return data || [];
    },

    async addNiftyWeeklyLog(expiry: string | null, level: string, message: string) {
        const { error } = await supabase
            .from('nifty_weekly_strategy_logs')
            .insert({ weekly_expiry: expiry, level, message });
        if (error) throw new Error(`Could not save NIFTY weekly strategy log: ${error.message}`);
    },

    async getNiftyWeeklyLogs(limit: number = 100) {
        const { data, error } = await supabase
            .from('nifty_weekly_strategy_logs')
            .select('weekly_expiry, level, message, created_at')
            .order('created_at', { ascending: false })
            .limit(limit);
        if (error) throw new Error(`Could not load NIFTY weekly strategy logs: ${error.message}`);
        return data || [];
    },

    async getNiftyIronCondorConfig() {
        const { data, error } = await supabase
            .from('nifty_iron_condor_config')
            .select('enabled, config')
            .eq('id', 'default')
            .maybeSingle();
        if (error) throw new Error(`Could not load NIFTY iron condor config: ${error.message}`);
        return data;
    },

    async saveNiftyIronCondorConfig(enabled: boolean, config: object) {
        const { data, error } = await supabase
            .from('nifty_iron_condor_config')
            .upsert({ id: 'default', enabled, config, updated_at: new Date().toISOString() })
            .select('enabled, config')
            .single();
        if (error) throw new Error(`Could not save NIFTY iron condor config: ${error.message}`);
        return data;
    },

    async getNiftyIronCondorRun(expiry: string) {
        const { data, error } = await supabase
            .from('nifty_iron_condor_runs')
            .select('expiry, status, data')
            .eq('expiry', expiry)
            .maybeSingle();
        if (error) throw new Error(`Could not load NIFTY iron condor run: ${error.message}`);
        return data;
    },

    async getActiveNiftyIronCondorRun() {
        const { data, error } = await supabase
            .from('nifty_iron_condor_runs')
            .select('expiry, status, data')
            .in('status', ['ENTERING', 'ACTIVE', 'EXIT_EVALUATION', 'EXITING', 'RECONCILIATION_REQUIRED'])
            .order('expiry', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw new Error(`Could not load active NIFTY iron condor run: ${error.message}`);
        return data;
    },

    async createNiftyIronCondorRun(expiry: string, status: string, data: object) {
        const { data: row, error } = await supabase
            .from('nifty_iron_condor_runs')
            .insert({ expiry, status, data, updated_at: new Date().toISOString() })
            .select('expiry, status, data')
            .single();
        if (error?.code === '23505') return null;
        if (error) throw new Error(`Could not create NIFTY iron condor run: ${error.message}`);
        return row;
    },

    async updateNiftyIronCondorRun(expiry: string, status: string, data: object) {
        const { data: row, error } = await supabase
            .from('nifty_iron_condor_runs')
            .update({ status, data, updated_at: new Date().toISOString() })
            .eq('expiry', expiry)
            .select('expiry, status, data')
            .single();
        if (error) throw new Error(`Could not update NIFTY iron condor run: ${error.message}`);
        return row;
    },

    async addNiftyIronCondorLog(expiry: string | null, level: string, message: string) {
        const { error } = await supabase
            .from('nifty_iron_condor_logs')
            .insert({ expiry, level, message });
        if (error) throw new Error(`Could not save NIFTY iron condor log: ${error.message}`);
    },

    async getNiftyIronCondorLogs(limit: number = 100) {
        const { data, error } = await supabase
            .from('nifty_iron_condor_logs')
            .select('expiry, level, message, created_at')
            .order('created_at', { ascending: false })
            .limit(limit);
        if (error) throw new Error(`Could not load NIFTY iron condor logs: ${error.message}`);
        return data || [];
    },

    async getNiftyIronCondorMarketHistory(limit: number = 60) {
        const { data, error } = await supabase
            .from('nifty_iron_condor_market_history')
            .select('session_date, implied_volatility, spot, india_vix')
            .order('session_date', { ascending: false })
            .limit(limit);
        if (error) throw new Error(`Could not load NIFTY iron condor IV history: ${error.message}`);
        return data || [];
    },

    async saveNiftyIronCondorMarketSample(
        sessionDate: string,
        impliedVolatility: number,
        spot: number,
        indiaVix: number
    ) {
        const { error } = await supabase
            .from('nifty_iron_condor_market_history')
            .upsert({
                session_date: sessionDate,
                implied_volatility: impliedVolatility,
                spot,
                india_vix: indiaVix,
                updated_at: new Date().toISOString()
            });
        if (error) throw new Error(`Could not save NIFTY iron condor IV history: ${error.message}`);
    },

    async getCrudeBreakoutConfig() {
        const { data, error } = await supabase
            .from('crude_oil_breakout_config')
            .select('enabled, config')
            .eq('id', 'default')
            .maybeSingle();
        if (error) throw new Error(`Could not load Crude breakout config: ${error.message}`);
        return data;
    },

    async saveCrudeBreakoutConfig(enabled: boolean, config: object) {
        const { data, error } = await supabase
            .from('crude_oil_breakout_config')
            .upsert({
                id: 'default',
                enabled,
                config,
                updated_at: new Date().toISOString()
            })
            .select('enabled, config')
            .single();
        if (error) throw new Error(`Could not save Crude breakout config: ${error.message}`);
        return data;
    },

    async getCrudeBreakoutDay(tradeDate: string) {
        const { data, error } = await supabase
            .from('crude_oil_breakout_days')
            .select('trade_date, status, trade_initiated, buy_trade_initiated, sell_trade_initiated, data')
            .eq('trade_date', tradeDate)
            .maybeSingle();
        if (error) throw new Error(`Could not load Crude breakout day ${tradeDate}: ${error.message}`);
        return data;
    },

    async getActiveCrudeBreakoutDay() {
        const { data, error } = await supabase
            .from('crude_oil_breakout_days')
            .select('trade_date, status, trade_initiated, buy_trade_initiated, sell_trade_initiated, data')
            .in('status', ['ENTERING', 'ACTIVE', 'EXITING'])
            .order('trade_date', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw new Error(`Could not load active Crude breakout trade: ${error.message}`);
        return data;
    },

    async createCrudeBreakoutDay(tradeDate: string, status: string, data: object) {
        const { data: row, error } = await supabase
            .from('crude_oil_breakout_days')
            .insert({
                trade_date: tradeDate,
                status,
                trade_initiated: false,
                buy_trade_initiated: false,
                sell_trade_initiated: false,
                data,
                updated_at: new Date().toISOString()
            })
            .select('trade_date, status, trade_initiated, buy_trade_initiated, sell_trade_initiated, data')
            .single();
        if (error?.code === '23505') return null;
        if (error) throw new Error(`Could not create Crude breakout day: ${error.message}`);
        return row;
    },

    async claimCrudeBreakoutTrade(
        tradeDate: string,
        direction: 'BUY' | 'SELL',
        status: string,
        data: object
    ) {
        const directionColumn = direction === 'BUY' ? 'buy_trade_initiated' : 'sell_trade_initiated';
        const { data: row, error } = await supabase
            .from('crude_oil_breakout_days')
            .update({
                status,
                trade_initiated: true,
                [directionColumn]: true,
                data,
                updated_at: new Date().toISOString()
            })
            .eq('trade_date', tradeDate)
            .eq('status', 'READY')
            .eq(directionColumn, false)
            .select('trade_date, status, trade_initiated, buy_trade_initiated, sell_trade_initiated, data')
            .maybeSingle();
        if (error) throw new Error(`Could not claim Crude breakout trade for ${tradeDate}: ${error.message}`);
        return row;
    },

    async updateCrudeBreakoutDay(tradeDate: string, status: string, tradeInitiated: boolean, data: object) {
        const crudeDay = data as { buyTradeInitiated?: boolean; sellTradeInitiated?: boolean };
        const { data: row, error } = await supabase
            .from('crude_oil_breakout_days')
            .update({
                status,
                trade_initiated: tradeInitiated,
                buy_trade_initiated: crudeDay.buyTradeInitiated === true,
                sell_trade_initiated: crudeDay.sellTradeInitiated === true,
                data,
                updated_at: new Date().toISOString()
            })
            .eq('trade_date', tradeDate)
            .select('trade_date, status, trade_initiated, buy_trade_initiated, sell_trade_initiated, data')
            .single();
        if (error) throw new Error(`Could not update Crude breakout day ${tradeDate}: ${error.message}`);
        return row;
    },

    async getCrudeBreakoutDays(limit: number = 100) {
        const { data, error } = await supabase
            .from('crude_oil_breakout_days')
            .select('trade_date, status, trade_initiated, buy_trade_initiated, sell_trade_initiated, data, updated_at')
            .order('trade_date', { ascending: false })
            .limit(limit);
        if (error) throw new Error(`Could not load Crude breakout history: ${error.message}`);
        return data || [];
    },

    async saveCrudeBreakoutTradeAnalytics(trade: {
        tradeId: string;
        mode: 'VIRTUAL' | 'LIVE';
        instrument: string;
        symbol: string;
        direction: 'BUY' | 'SELL';
        entryPrice: number;
        exitPrice: number;
        quantity: number;
        pnl: number;
        entryTime: string;
        exitTime: string;
        exitReason: string;
    }) {
        const { data, error } = await supabase
            .from('trade_history')
            .upsert({
                strategy_trade_key: trade.tradeId,
                strategy: 'CRUDE_OIL_5PM_BREAKOUT',
                instrument: trade.instrument,
                symbol: trade.symbol,
                direction: trade.direction,
                entry_price: trade.entryPrice,
                exit_price: trade.exitPrice,
                quantity: trade.quantity,
                is_virtual: trade.mode === 'VIRTUAL',
                pnl: trade.pnl,
                peak_profit: 0,
                peak_loss: 0,
                status: 'COMPLETE',
                reason: `Crude breakout ${trade.direction}: ${trade.exitReason}`,
                entry_time: trade.entryTime,
                exit_time: trade.exitTime
            }, { onConflict: 'strategy_trade_key' })
            .select('id')
            .single();
        if (error) throw new Error(`Could not save Crude trade analytics ${trade.tradeId}: ${error.message}`);
        return data;
    },

    async addCrudeBreakoutLog(tradeDate: string | null, level: string, message: string) {
        const { error } = await supabase
            .from('crude_oil_breakout_logs')
            .insert({ trade_date: tradeDate, level, message });
        if (error) throw new Error(`Could not save Crude breakout log: ${error.message}`);
    },

    async getCrudeBreakoutLogs(limit: number = 100) {
        const { data, error } = await supabase
            .from('crude_oil_breakout_logs')
            .select('trade_date, level, message, created_at')
            .order('created_at', { ascending: false })
            .limit(limit);
        if (error) throw new Error(`Could not load Crude breakout logs: ${error.message}`);
        return data || [];
    },

    async getCrudeOptionsBreakoutConfig() {
        const { data, error } = await supabase
            .from('crude_oil_options_breakout_config')
            .select('enabled, config')
            .eq('id', 'default')
            .maybeSingle();
        if (error) throw new Error(`Could not load Crude Options config: ${error.message}`);
        return data;
    },

    async saveCrudeOptionsBreakoutConfig(enabled: boolean, config: object) {
        const { data, error } = await supabase
            .from('crude_oil_options_breakout_config')
            .upsert({ id: 'default', enabled, config, updated_at: new Date().toISOString() })
            .select('enabled, config')
            .single();
        if (error) throw new Error(`Could not save Crude Options config: ${error.message}`);
        return data;
    },

    async getCrudeOptionsBreakoutDay(tradeDate: string) {
        const { data, error } = await supabase
            .from('crude_oil_options_breakout_days')
            .select('trade_date, status, trade_initiated, call_trade_initiated, put_trade_initiated, data')
            .eq('trade_date', tradeDate)
            .maybeSingle();
        if (error) throw new Error(`Could not load Crude Options day ${tradeDate}: ${error.message}`);
        return data;
    },

    async getActiveCrudeOptionsBreakoutDay() {
        const { data, error } = await supabase
            .from('crude_oil_options_breakout_days')
            .select('trade_date, status, trade_initiated, call_trade_initiated, put_trade_initiated, data')
            .in('status', ['ENTERING', 'ACTIVE', 'EXITING'])
            .order('trade_date', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw new Error(`Could not load active Crude Options trade: ${error.message}`);
        return data;
    },

    async createCrudeOptionsBreakoutDay(tradeDate: string, status: string, data: object) {
        const { data: row, error } = await supabase
            .from('crude_oil_options_breakout_days')
            .insert({
                trade_date: tradeDate,
                status,
                trade_initiated: false,
                call_trade_initiated: false,
                put_trade_initiated: false,
                data,
                updated_at: new Date().toISOString()
            })
            .select('trade_date, status, trade_initiated, call_trade_initiated, put_trade_initiated, data')
            .single();
        if (error?.code === '23505') return null;
        if (error) throw new Error(`Could not create Crude Options day: ${error.message}`);
        return row;
    },

    async claimCrudeOptionsBreakoutTrade(
        tradeDate: string,
        optionType: 'CE' | 'PE',
        data: object
    ) {
        const directionColumn = optionType === 'CE' ? 'call_trade_initiated' : 'put_trade_initiated';
        const { data: row, error } = await supabase
            .from('crude_oil_options_breakout_days')
            .update({
                status: 'ENTERING',
                trade_initiated: true,
                [directionColumn]: true,
                data,
                updated_at: new Date().toISOString()
            })
            .eq('trade_date', tradeDate)
            .eq('status', 'READY')
            .eq(directionColumn, false)
            .select('trade_date, status, trade_initiated, call_trade_initiated, put_trade_initiated, data')
            .maybeSingle();
        if (error) throw new Error(`Could not claim Crude Options ${optionType} entry for ${tradeDate}: ${error.message}`);
        return row;
    },

    async updateCrudeOptionsBreakoutDay(
        tradeDate: string,
        status: string,
        tradeInitiated: boolean,
        data: object
    ) {
        const optionDay = data as { callTradeInitiated?: boolean; putTradeInitiated?: boolean };
        const { data: row, error } = await supabase
            .from('crude_oil_options_breakout_days')
            .update({
                status,
                trade_initiated: tradeInitiated,
                call_trade_initiated: optionDay.callTradeInitiated === true,
                put_trade_initiated: optionDay.putTradeInitiated === true,
                data,
                updated_at: new Date().toISOString()
            })
            .eq('trade_date', tradeDate)
            .select('trade_date, status, trade_initiated, call_trade_initiated, put_trade_initiated, data')
            .single();
        if (error) throw new Error(`Could not update Crude Options day ${tradeDate}: ${error.message}`);
        return row;
    },

    async getCrudeOptionsBreakoutDays(limit: number = 100) {
        const { data, error } = await supabase
            .from('crude_oil_options_breakout_days')
            .select('trade_date, status, trade_initiated, call_trade_initiated, put_trade_initiated, data, updated_at')
            .order('trade_date', { ascending: false })
            .limit(limit);
        if (error) throw new Error(`Could not load Crude Options history: ${error.message}`);
        return data || [];
    },

    async saveCrudeOptionsBreakoutTradeAnalytics(trade: {
        tradeId: string;
        mode: 'VIRTUAL' | 'LIVE';
        instrument: string;
        symbol: string;
        direction: 'BUY_CE' | 'BUY_PE';
        entryPrice: number;
        exitPrice: number;
        quantity: number;
        pnl: number;
        entryTime: string;
        exitTime: string;
        exitReason: string;
    }) {
        const { data, error } = await supabase
            .from('trade_history')
            .upsert({
                strategy_trade_key: trade.tradeId,
                strategy: 'CRUDE_OIL_OPTIONS_5PM_BREAKOUT',
                instrument: trade.instrument,
                symbol: trade.symbol,
                direction: trade.direction,
                entry_price: trade.entryPrice,
                exit_price: trade.exitPrice,
                quantity: trade.quantity,
                is_virtual: trade.mode === 'VIRTUAL',
                pnl: trade.pnl,
                peak_profit: 0,
                peak_loss: 0,
                status: 'COMPLETE',
                reason: `Crude options breakout ${trade.direction}: ${trade.exitReason}`,
                entry_time: trade.entryTime,
                exit_time: trade.exitTime
            }, { onConflict: 'strategy_trade_key' })
            .select('id')
            .single();
        if (error) throw new Error(`Could not save Crude Options analytics ${trade.tradeId}: ${error.message}`);
        return data;
    },

    async addCrudeOptionsBreakoutLog(tradeDate: string | null, level: string, message: string) {
        const { error } = await supabase
            .from('crude_oil_options_breakout_logs')
            .insert({ trade_date: tradeDate, level, message });
        if (error) throw new Error(`Could not save Crude Options log: ${error.message}`);
    },

    async getCrudeOptionsBreakoutLogs(limit: number = 100) {
        const { data, error } = await supabase
            .from('crude_oil_options_breakout_logs')
            .select('trade_date, level, message, created_at')
            .order('created_at', { ascending: false })
            .limit(limit);
        if (error) throw new Error(`Could not load Crude Options logs: ${error.message}`);
        return data || [];
    },

    async logOrder(order: any, uid?: string) {
        const { data, error } = await supabase
            .from('order_book')
            .insert({
                uid: uid, // Add UID
                instrument_token: order.token,
                symbol: order.symbol,
                side: order.side,
                price: order.price,
                quantity: order.quantity,
                status: order.status,
                order_type: order.isVirtual ? 'VIRTUAL' : 'REAL',
                order_action: order.action || 'ENTRY'
            })
            .select()
            .single();

        if (error) {
            console.error('Supabase Order Log Error:', error);
        } else if (data) {
            // Emit real-time order update
            import('./socket.service').then(({ socketService }) => {
                socketService.emit('new_order', data);
            }).catch(() => { });
        }

        return { data, error };
    },

    async getOrders() {
        const { data, error } = await supabase
            .from('order_book')
            .select('*')
            .order('created_at', { ascending: false }) // Newest first
            .limit(100);
        if (error) console.error('Supabase Orders Load Error:', error);
        return (data || []).map(o => ({
            ...o,
            token: o.instrument_token,
            action: o.order_action || 'ENTRY'
        }));
    },

    async getRejectedOrders() {
        const { data, error } = await supabase
            .from('order_book')
            .select('*')
            .eq('order_type', 'REAL')
            .eq('status', 'REJECTED')
            .order('created_at', { ascending: false })
            .limit(100);
        if (error) console.error('Supabase Rejected Orders Load Error:', error);
        return (data || []).map(o => ({
            ...o,
            token: o.instrument_token,
            action: o.order_action || 'ENTRY'
        }));
    },

    async addLog(msg: string, uid?: string) {
        const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
        const { error } = await supabase
            .from('system_logs')
            .insert({ uid, msg, time, created_at: new Date().toISOString() });
        if (error) console.error('Supabase Log Error:', error);
    },

    async getLogs() {
        const { data, error } = await supabase
            .from('system_logs')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(75);
        if (error) console.error('Supabase Logs Load Error:', error);
        return data || [];
    },

    async saveSession(session: any) {
        const { data, error } = await supabase
            .from('broker_session')
            .upsert({
                id: 1, // Store as a single session for now
                uid: session.uid,
                susertoken: session.susertoken,
                actid: session.actid,
                updated_at: new Date().toISOString()
            });
        if (error) console.error('Supabase Session Save Error:', error);
        return { data, error };
    },

    async clearSession() {
        const { data, error } = await supabase
            .from('broker_session')
            .update({
                susertoken: null,
                updated_at: new Date().toISOString()
            })
            .eq('id', 1);
        if (error) console.error('Supabase Session Clear Error:', error);
        return { data, error };
    },

    async getSession() {
        const { data, error } = await supabase
            .from('broker_session')
            .select('*')
            .eq('id', 1)
            .single();
        if (error && error.code !== 'PGRST116') console.error('Supabase Session Load Error:', error);
        return { data, error };
    },

    async getState() {
        const { data, error } = await supabase
            .from('strategy_state')
            .select('*')
            .eq('id', 1)
            .single();
        if (error && error.code !== 'PGRST116') console.error('Supabase State Load Error:', error);
        if (data) {
            return {
                status: data.status,
                isActive: data.is_active,
                isVirtual: data.is_virtual,
                isTradePlaced: data.is_trade_placed,
                pnl: data.pnl,
                peakProfit: data.peak_profit,
                peakLoss: data.peak_loss,
                availableMargin: data.available_margin,
                requiredMargin: data.required_margin,
                entryTime: data.entry_time,
                exitTime: data.exit_time,
                targetPnl: data.target_pnl,
                stopLossPnl: data.stop_loss_pnl,
                telegramToken: data.telegram_token,
                telegramChatId: data.telegram_chat_id,
                nextAction: data.next_action || '',
                engineActivity: data.engine_activity || '',
                reEntryCutoffTime: data.re_entry_cutoff_time || '13:45',
                positionEntryDate: data.position_entry_date || '', // ← Critical for re-entry
                reEntry: data.re_entry // Restore reEntry state
            };
        }
        return null;
    },

    async getPositions() {
        const { data, error } = await supabase
            .from('positions')
            .select('*');
        if (error) console.error('Supabase Positions Load Error:', error);
        return (data || []).map(p => ({
            token: p.instrument_token,
            symbol: p.symbol,
            type: p.type,
            side: p.side,
            strike: p.strike,
            entryPrice: p.entry_price || 0,
            ltp: p.ltp || 0,
            quantity: p.quantity || 0,
            tier: p.tier,
            isAdjusted: p.is_adjusted
        }));
    },

    async saveTradeHistory(state: any, legs: any[], uid?: string) {
        try {
            // 1. Insert into trade_history
            const { data: historyData, error: historyError } = await supabase
                .from('trade_history')
                .insert({
                    uid: uid, // Add UID
                    is_virtual: state.isVirtual,
                    pnl: state.pnl,
                    peak_profit: state.peakProfit,
                    peak_loss: state.peakLoss,
                    status: state.status,
                    reason: state.exitReason || 'Manual Exit',
                    entry_time: state.entryTime,
                    exit_time: new Date().toISOString()
                })
                .select()
                .single();

            if (historyError) {
                console.error('Supabase Trade History Save Error:', historyError);
                return { success: false, error: historyError };
            }

            // 2. Insert legs into position_history_log
            if (legs.length > 0 && historyData) {
                const { error: legsError } = await supabase
                    .from('position_history_log')
                    .insert(legs.map(l => ({
                        history_id: historyData.id,
                        uid: uid, // Add UID
                        instrument_token: l.token,
                        symbol: l.symbol,
                        type: l.type,
                        side: l.side,
                        strike: l.strike,
                        entry_price: l.entryPrice,
                        exit_price: (() => {
                            // Sanity guard: NFO option premiums cannot exceed ₹5000.
                            // If ltp is absurdly high (e.g. ~23000, the NIFTY spot price),
                            // it means a bad tick contaminated this leg's ltp. Fall back to
                            // entryPrice so the record is at least not wildly wrong.
                            const rawLtp = l.ltp;
                            if (typeof rawLtp === 'number' && rawLtp > 5000) {
                                console.warn(`[saveTradeHistory] ⚠️ Suspicious exit_price ₹${rawLtp} for ${l.symbol}. Likely spot price contamination. Storing entryPrice instead.`);
                                return l.entryPrice;
                            }
                            return rawLtp; // Normal option LTP at time of exit
                        })(),
                        quantity: l.quantity,
                        tier: l.tier
                    })));

                if (legsError) {
                    console.error('Supabase Position History Save Error:', legsError);
                }
            }

            return { success: true };
        } catch (err) {
            console.error('Failed to save trade history:', err);
            return { success: false, error: err };
        }
    },



    async saveAlert(alert: {
        type: string,
        severity: string,
        title: string,
        message: string,
        icon?: string
    }, uid?: string) {
        try {
            const { error } = await supabase
                .from('alerts')
                .insert({
                    uid: uid, // Add UID
                    type: alert.type,
                    severity: alert.severity,
                    title: alert.title,
                    message: alert.message,
                    icon: alert.icon || ''
                });

            if (error) {
                console.error('Supabase Alert Save Error:', error);
                return { success: false, error };
            }

            return { success: true };
        } catch (err) {
            console.error('Failed to save alert:', err);
            return { success: false, error: err };
        }
    },

    async getAlerts(limit: number = 50) {
        try {
            const { data, error } = await supabase
                .from('alerts')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(limit);

            if (error) {
                console.error('Supabase Alerts Load Error:', error);
                return [];
            }

            return data || [];
        } catch (err) {
            console.error('Failed to load alerts:', err);
            return [];
        }
    },

    async getManualExpiries() {
        try {
            const { data, error } = await supabase
                .from('manual_expiry_settings')
                .select('expiry_date')
                .eq('is_active', true);

            if (error) {
                console.error('Supabase Manual Expiry Load Error:', error);
                return [];
            }

            const months: { [key: string]: number } = {
                'JAN': 0, 'FEB': 1, 'MAR': 2, 'APR': 3, 'MAY': 4, 'JUN': 5,
                'JUL': 6, 'AUG': 7, 'SEP': 8, 'OCT': 9, 'NOV': 10, 'DEC': 11
            };

            const parseDate = (d: string) => {
                const p = d.split('-');
                if (p.length < 3) return new Date(d).getTime(); // Fallback
                return new Date(parseInt(p[2]), months[p[1].toUpperCase()], parseInt(p[0])).getTime();
            };

            const todayStart = new Date();
            todayStart.setHours(0, 0, 0, 0);

            return data
                .map(d => d.expiry_date)
                .filter(d => parseDate(d) >= todayStart.getTime())
                .sort((a, b) => parseDate(a) - parseDate(b));
        } catch (err) {
            console.error('Failed to load manual expiries:', err);
            return [];
        }
    },

    async setManualExpiries(dates: string[], uid?: string) {
        try {
            // 1. Delete all existing records for this user (or all if no uid provided, based on context)
            let deleteQuery = supabase
                .from('manual_expiry_settings')
                .delete();

            if (uid) {
                deleteQuery = deleteQuery.eq('uid', uid);
            } else {
                // Warning: Without UID this deletes EVERYTHING. 
                // Assuming this is intended for a single-tenant or strict RLS environment.
                deleteQuery = deleteQuery.neq('id', 0);
            }

            const { error: deleteError } = await deleteQuery;

            if (deleteError) {
                console.error('Supabase Manual Expiry Delete Error:', deleteError);
                return false;
            }

            // 2. Insert new dates
            const payload = dates.map(date => ({
                uid: uid, // Add UID
                expiry_date: date,
                is_active: true,
                created_at: new Date().toISOString()
            }));

            const { error: insertError } = await supabase
                .from('manual_expiry_settings')
                .insert(payload);

            if (insertError) {
                console.error('Supabase Manual Expiry Insert Error:', insertError);
                return false;
            }

            return true;
        } catch (err) {
            console.error('Failed to set manual expiries:', err);
            return false;
        }
    },

    // Analytics Methods
    async getTradeHistory(filters: {
        startDate?: string;
        endDate?: string;
        isVirtual?: boolean;
        strategy?: string;
    }) {
        try {
            let query = supabase
                .from('trade_history')
                .select(`
                    *,
                    position_history_log (*)
                `)
                .order('exit_time', { ascending: false });

            if (filters.startDate) {
                query = query.gte('exit_time', `${filters.startDate}T00:00:00.000Z`);
            }
            if (filters.endDate) {
                const endExclusive = new Date(`${filters.endDate}T00:00:00.000Z`);
                endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
                query = query.lt('exit_time', endExclusive.toISOString());
            }
            if (filters.isVirtual !== undefined) {
                query = query.eq('is_virtual', filters.isVirtual);
            }
            if (filters.strategy === 'NIFTY_OPTIONS') {
                query = query.or('strategy.is.null,strategy.eq.NIFTY_OPTIONS');
            }

            const { data, error } = await query;

            if (error) {
                console.error('Supabase Trade History Load Error:', error);
                return [];
            }

            return data || [];
        } catch (err) {
            console.error('Failed to load trade history:', err);
            return [];
        }
    },

    async getDailyPnL(filters: {
        startDate?: string;
        endDate?: string;
        isVirtual?: boolean;
        strategy?: string;
    }) {
        try {
            let query = supabase
                .from('trade_history')
                .select('id, exit_time, pnl, is_virtual');

            if (filters.startDate) {
                query = query.gte('exit_time', `${filters.startDate}T00:00:00.000Z`);
            }
            if (filters.endDate) {
                const endExclusive = new Date(`${filters.endDate}T00:00:00.000Z`);
                endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
                query = query.lt('exit_time', endExclusive.toISOString());
            }
            if (filters.isVirtual !== undefined) {
                query = query.eq('is_virtual', filters.isVirtual);
            }
            if (filters.strategy === 'NIFTY_OPTIONS') {
                query = query.or('strategy.is.null,strategy.eq.NIFTY_OPTIONS');
            }

            const { data, error } = await query;

            if (error) {
                console.error('Supabase Daily PnL Load Error:', error);
                return [];
            }

            // Aggregate by date
            const dailyMap = new Map<string, { pnl: number; tradeCount: number; tradeIds: string[] }>();

            (data || []).forEach((trade: any) => {
                // Convert UTC timestamp to local date
                const exitDate = new Date(trade.exit_time);
                const year = exitDate.getFullYear();
                const month = String(exitDate.getMonth() + 1).padStart(2, '0');
                const day = String(exitDate.getDate()).padStart(2, '0');
                const date = `${year}-${month}-${day}`;

                const existing = dailyMap.get(date) || { pnl: 0, tradeCount: 0, tradeIds: [] };
                dailyMap.set(date, {
                    pnl: existing.pnl + (trade.pnl || 0),
                    tradeCount: existing.tradeCount + 1,
                    tradeIds: [...existing.tradeIds, trade.id]
                });
            });

            // Convert to array
            return Array.from(dailyMap.entries()).map(([date, stats]) => ({
                date,
                pnl: stats.pnl,
                tradeCount: stats.tradeCount,
                tradeIds: stats.tradeIds
            })).sort((a, b) => a.date.localeCompare(b.date));
        } catch (err) {
            console.error('Failed to load daily PnL:', err);
            return [];
        }
    },

    async getPositionsByTradeId(tradeId: string) {
        try {
            console.log('🔍 getPositionsByTradeId called with tradeId:', tradeId);

            // Query position_history_log directly using tradeId as history_id
            const { data: positions, error: positionsError } = await supabase
                .from('position_history_log')
                .select('*')
                .eq('history_id', tradeId);

            console.log('📊 Positions query result:', positions);
            console.log('📊 Positions count:', positions?.length || 0);

            if (positionsError) {
                console.error('❌ Error fetching positions:', positionsError);
                return [];
            }

            return positions || [];
        } catch (err) {
            console.error('Failed to fetch positions by trade ID:', err);
            return [];
        }
    },

    async getPnLSummary(filters: {
        startDate?: string;
        endDate?: string;
        isVirtual?: boolean;
        strategy?: string;
    }) {
        try {
            let query = supabase
                .from('trade_history')
                .select('pnl, peak_profit, peak_loss, exit_time');

            if (filters.startDate) {
                query = query.gte('exit_time', `${filters.startDate}T00:00:00.000Z`);
            }
            if (filters.endDate) {
                const endExclusive = new Date(`${filters.endDate}T00:00:00.000Z`);
                endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
                query = query.lt('exit_time', endExclusive.toISOString());
            }
            if (filters.isVirtual !== undefined) {
                query = query.eq('is_virtual', filters.isVirtual);
            }
            if (filters.strategy === 'NIFTY_OPTIONS') {
                query = query.or('strategy.is.null,strategy.eq.NIFTY_OPTIONS');
            }

            const { data, error } = await query;

            if (error) {
                console.error('Supabase PnL Summary Load Error:', error);
                return {
                    totalRealizedPnL: 0,
                    totalTrades: 0,
                    winningTrades: 0,
                    losingTrades: 0,
                    winRate: 0,
                    maxProfitDay: 0,
                    maxLossDay: 0,
                    avgProfit: 0,
                    avgLoss: 0
                };
            }

            const trades = data || [];
            const totalRealizedPnL = trades.reduce((sum, t) => sum + (t.pnl || 0), 0);
            const winningTrades = trades.filter(t => (t.pnl || 0) > 0).length;
            const losingTrades = trades.filter(t => (t.pnl || 0) < 0).length;
            const winRate = trades.length > 0 ? (winningTrades / trades.length) * 100 : 0;

            const profits = trades.filter(t => (t.pnl || 0) > 0).map(t => t.pnl || 0);
            const losses = trades.filter(t => (t.pnl || 0) < 0).map(t => t.pnl || 0);

            const maxProfitDay = profits.length > 0 ? Math.max(...profits) : 0;
            const maxLossDay = losses.length > 0 ? Math.min(...losses) : 0;
            const avgProfit = profits.length > 0 ? profits.reduce((a, b) => a + b, 0) / profits.length : 0;
            const avgLoss = losses.length > 0 ? losses.reduce((a, b) => a + b, 0) / losses.length : 0;

            return {
                totalRealizedPnL,
                totalTrades: trades.length,
                winningTrades,
                losingTrades,
                winRate,
                maxProfitDay,
                maxLossDay,
                avgProfit,
                avgLoss
            };
        } catch (err) {
            console.error('Failed to load PnL summary:', err);
            return {
                totalRealizedPnL: 0,
                totalTrades: 0,
                winningTrades: 0,
                losingTrades: 0,
                winRate: 0,
                maxProfitDay: 0,
                maxLossDay: 0,
                avgProfit: 0,
                avgLoss: 0
            };
        }
    },

    async logPnlSnapshot(pnl: number, uid?: string) {
        try {
            const { error } = await supabase
                .from('pnl_snapshots')
                .insert({
                    uid: uid,
                    pnl: pnl,
                    created_at: new Date().toISOString()
                });

            if (error) {
                console.error('Supabase PnL Snapshot Error:', error);
            }
        } catch (err) {
            console.error('Failed to log PnL snapshot:', err);
        }
    },

    async getIntradayPnl(uid?: string) {
        try {
            // Determine start of today's date in IST and convert to UTC ISO for querying Supabase
            const now = new Date();
            const istNow = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
            const year = istNow.getFullYear();
            const month = String(istNow.getMonth() + 1).padStart(2, '0');
            const day = String(istNow.getDate()).padStart(2, '0');
            const istMidnight = `${year}-${month}-${day}T00:00:00+05:30`;
            const startOfDay = new Date(istMidnight).toISOString();

            let query = supabase
                .from('pnl_snapshots')
                .select('created_at, pnl')
                .gte('created_at', startOfDay)
                .order('created_at', { ascending: true });

            if (uid) {
                query = query.eq('uid', uid);
            }

            const { data, error } = await query;

            if (error) {
                console.error('Supabase Intraday PnL Load Error:', error);
                return [];
            }

            const formattedData = (data || []).map(d => ({
                time: new Date(d.created_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }),
                pnl: d.pnl
            }));

            // If there are no snapshots yet for today, return a single 09:00 point with pnl 0.
            if (formattedData.length === 0) {
                return [{ time: '09:00', pnl: 0 }];
            }

            // Do not inject a fake 09:00 point when the first snapshot is later in the day.
            // This preserves the actual first trade time for the chart (e.g. 13:00).
            return formattedData;
        } catch (err) {
            console.error('Failed to load intraday PnL:', err);
            return [];
        }
    },

    async cleanupOldLogs() {
        try {
            // Calculate cutoff date (30 days ago)
            const cutoffDate = new Date();
            cutoffDate.setDate(cutoffDate.getDate() - 30);
            const cutoffISO = cutoffDate.toISOString();

            console.log(`[DB Cleanup] Deleting system_logs older than ${cutoffDate.toLocaleDateString()}...`);

            const { data, error, count } = await supabase
                .from('system_logs')
                .delete({ count: 'exact' })
                .lt('created_at', cutoffISO);

            if (error) {
                console.error('Supabase System Logs Cleanup Error:', error);
                return { success: false, error, deletedCount: 0 };
            }

            const deletedCount = count || 0;
            console.log(`[DB Cleanup] ✅ Deleted ${deletedCount} old system_logs records`);
            return { success: true, deletedCount };
        } catch (err) {
            console.error('Failed to cleanup old system logs:', err);
            return { success: false, error: err, deletedCount: 0 };
        }
    },

    async cleanupOldAlerts() {
        try {
            // Calculate cutoff date (30 days ago)
            const cutoffDate = new Date();
            cutoffDate.setDate(cutoffDate.getDate() - 30);
            const cutoffISO = cutoffDate.toISOString();

            console.log(`[DB Cleanup] Deleting alerts older than ${cutoffDate.toLocaleDateString()}...`);

            const { data, error, count } = await supabase
                .from('alerts')
                .delete({ count: 'exact' })
                .lt('created_at', cutoffISO);

            if (error) {
                console.error('Supabase Alerts Cleanup Error:', error);
                return { success: false, error, deletedCount: 0 };
            }

            const deletedCount = count || 0;
            console.log(`[DB Cleanup] ✅ Deleted ${deletedCount} old alerts records`);
            return { success: true, deletedCount };
        } catch (err) {
            console.error('Failed to cleanup old alerts:', err);
            return { success: false, error: err, deletedCount: 0 };
        }
    },

    async cleanupPnlSnapshots() {
        try {
            // Calculate cutoff date (30 days ago)
            const cutoffDate = new Date();
            cutoffDate.setDate(cutoffDate.getDate() - 30);
            const cutoffISO = cutoffDate.toISOString();

            console.log(`[DB Cleanup] Deleting PnL snapshots older than ${cutoffDate.toLocaleDateString()}...`);

            const { data, error, count } = await supabase
                .from('pnl_snapshots')
                .delete({ count: 'exact' })
                .lt('created_at', cutoffISO);

            if (error) {
                console.error('Supabase PnL Snapshots Cleanup Error:', error);
                return { success: false, error, deletedCount: 0 };
            }

            const deletedCount = count || 0;
            console.log(`[DB Cleanup] ✅ Deleted ${deletedCount} old pnl_snapshots records`);
            return { success: true, deletedCount };
        } catch (err) {
            console.error('Failed to cleanup old PnL snapshots:', err);
            return { success: false, error: err, deletedCount: 0 };
        }
    }
};
