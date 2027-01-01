import axios from 'axios';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'https://algotradesservice.onrender.com/api';

const apiClient = axios.create({
    baseURL: API_BASE_URL,
    headers: {
        'Content-Type': 'application/json',
    },
});

export const authApi = {
    login: async (credentials: any) => {
        const response = await apiClient.post('/auth/login', credentials);
        return response.data;
    },
    exchangeToken: async (code: string, app_key: string, secret_key: string) => {
        const response = await apiClient.post('/auth/exchange-token', { code, app_key, secret_key });
        return response.data;
    },
    getSession: async () => {
        const response = await apiClient.get('/auth/session');
        return response.data;
    },
    logout: async () => {
        const response = await apiClient.post('/auth/logout');
        return response.data;
    },
    getUser: async () => {
        const response = await apiClient.get('/auth/user');
        return response.data;
    },
    getClient: async () => {
        const response = await apiClient.get('/auth/client');
        return response.data;
    },
    getMargins: async () => {
        const response = await apiClient.get('/auth/margins');
        return response.data;
    },
    getServerIp: async () => {
        const response = await apiClient.get('/auth/server-ip');
        return response.data;
    },
};

export const strategyApi = {
    BASE_URL: API_BASE_URL,
    getExpiries: async () => {
        const response = await apiClient.get('/strategy/expiries');
        return response.data;
    },
    testSelection: async (expiry?: string) => {
        const response = await apiClient.post('/strategy/test-selection', { expiry });
        return response.data;
    },
    placeOrder: async () => {
        const response = await apiClient.post('/strategy/place-order');
        return response.data;
    },
    getState: async () => {
        const response = await apiClient.get('/strategy/state');
        return response.data.data;
    },
    getLogs: async () => {
        const response = await apiClient.get('/strategy/logs');
        return response.data.data;
    },
    updateSettings: async (settings: any) => {
        const response = await apiClient.post('/strategy/settings', settings);
        return response.data;
    },
    saveManualExpiries: async (expiries: string[]) => {
        const response = await apiClient.post('/strategy/manual-expiries', { expiries });
        return response.data;
    },
    syncExpiries: async () => {
        const response = await apiClient.get('/strategy/sync-expiries');
        return response.data;
    },
    getManualExpiries: async () => {
        const response = await apiClient.get('/strategy/manual-expiries');
        return response.data;
    },
    getNiftySpot: async () => {
        const response = await apiClient.get('/strategy/nifty-spot');
        return response.data;
    },
    getVixSpot: async () => {
        const response = await apiClient.get('/strategy/vix-spot');
        return response.data;
    },
    getOrders: async () => {
        const response = await apiClient.get('/strategy/orders');
        return response.data;
    },
    manualExit: async () => {
        const response = await apiClient.post('/strategy/exit');
        return response.data;
    },
    pause: async () => {
        const response = await apiClient.post('/strategy/pause');
        return response.data;
    },
    resume: async () => {
        const response = await apiClient.post('/strategy/resume');
        return response.data;
    },
    testPlaceOrder: async () => {
        const response = await apiClient.post('/strategy/test/place-order');
        return response.data;
    },
    testExitOrder: async () => {
        const response = await apiClient.post('/strategy/test/exit-order');
        return response.data;
    },
    getAlerts: async () => {
        const response = await apiClient.get('/strategy/alerts');
        return response.data;
    },
    resetEngine: async () => {
        const response = await apiClient.post('/strategy/reset');
        return response.data;
    },
    getOptionChain: async (symbol: string, expiry: string, strikeprice: number, count: number = 20) => {
        const response = await apiClient.get('/strategy/option-chain', {
            params: { symbol, expiry, strikeprice, count }
        });
        return response.data;
    },
    getIntradayPnl: async () => {
        const response = await apiClient.get('/analytics/intraday-pnl');
        return response.data;
    },
    testTelegram: async (telegramToken: string, telegramChatId: string) => {
        const response = await apiClient.post('/strategy/test-telegram', { telegramToken, telegramChatId });
        return response.data;
    },
};

export const niftyWeeklyApi = {
    getState: async () => {
        const response = await apiClient.get('/nifty-weekly/state');
        return response.data.data;
    },
    refreshMargin: async () => {
        const response = await apiClient.post('/nifty-weekly/margin/refresh');
        return response.data.data;
    },
    getLogs: async () => {
        const response = await apiClient.get('/nifty-weekly/logs');
        return response.data.data;
    },
    getRuns: async () => {
        const response = await apiClient.get('/nifty-weekly/runs');
        return response.data.data;
    },
    getAnalytics: async () => {
        const response = await apiClient.get('/nifty-weekly/analytics');
        return response.data.data;
    },
    updateConfig: async (config: object) => {
        const response = await apiClient.put('/nifty-weekly/config', config);
        return response.data;
    },
    enable: async () => {
        const response = await apiClient.post('/nifty-weekly/enable');
        return response.data;
    },
    manualVirtualEntry: async () => {
        const response = await apiClient.post('/nifty-weekly/manual-virtual-entry');
        return response.data;
    },
    manualLiveEntry: async () => {
        const response = await apiClient.post('/nifty-weekly/manual-live-entry');
        return response.data;
    },
    disable: async () => {
        const response = await apiClient.post('/nifty-weekly/disable');
        return response.data;
    },
    exit: async () => {
        const response = await apiClient.post('/nifty-weekly/exit');
        return response.data;
    },
};

export const niftyIronCondorApi = {
    getState: async () => {
        const response = await apiClient.get('/nifty-iron-condor/state');
        return response.data.data;
    },
    getLogs: async () => {
        const response = await apiClient.get('/nifty-iron-condor/logs');
        return response.data.data;
    },
    updateConfig: async (config: object) => {
        const response = await apiClient.put('/nifty-iron-condor/config', config);
        return response.data;
    },
    enable: async () => {
        const response = await apiClient.post('/nifty-iron-condor/enable');
        return response.data;
    },
    disable: async () => {
        const response = await apiClient.post('/nifty-iron-condor/disable');
        return response.data;
    },
    analyze: async () => {
        const response = await apiClient.post('/nifty-iron-condor/analyze');
        return response.data;
    },
    refresh: async () => {
        const response = await apiClient.post('/nifty-iron-condor/refresh');
        return response.data;
    },
    paperEntry: async () => {
        const response = await apiClient.post('/nifty-iron-condor/paper-entry');
        return response.data;
    },
    liveEntry: async (confirmation: string) => {
        const response = await apiClient.post('/nifty-iron-condor/live-entry', undefined, {
            headers: { 'X-Iron-Condor-Confirmation': confirmation }
        });
        return response.data;
    },
    exit: async () => {
        const response = await apiClient.post('/nifty-iron-condor/exit');
        return response.data;
    },
    stressTest: async (scenario: 'NIFTY_UP_200' | 'NIFTY_DOWN_200' | 'VIX_UP_3' | 'ONE_TRADING_DAY') => {
        const response = await apiClient.post('/nifty-iron-condor/stress-test', { scenario });
        return response.data.data;
    }
};

export const crudeBreakoutApi = {
    getState: async () => {
        const response = await apiClient.get('/crude-breakout/state');
        return response.data.data;
    },
    refreshMargin: async () => {
        const response = await apiClient.post('/crude-breakout/margin/refresh');
        return response.data.data;
    },
    getLogs: async () => {
        const response = await apiClient.get('/crude-breakout/logs');
        return response.data.data;
    },
    getHistory: async () => {
        const response = await apiClient.get('/crude-breakout/history');
        return response.data.data;
    },
    updateConfig: async (config: object) => {
        const response = await apiClient.put('/crude-breakout/config', config);
        return response.data;
    },
    enable: async () => {
        const response = await apiClient.post('/crude-breakout/enable');
        return response.data;
    },
    disable: async () => {
        const response = await apiClient.post('/crude-breakout/disable');
        return response.data;
    },
    exit: async () => {
        const response = await apiClient.post('/crude-breakout/exit');
        return response.data;
    }
};

export const crudeOptionsBreakoutApi = {
    getState: async () => {
        const response = await apiClient.get('/crude-options-breakout/state');
        return response.data.data;
    },
    getLogs: async () => {
        const response = await apiClient.get('/crude-options-breakout/logs');
        return response.data.data;
    },
    getHistory: async () => {
        const response = await apiClient.get('/crude-options-breakout/history');
        return response.data.data;
    },
    updateConfig: async (config: object) => {
        const response = await apiClient.put('/crude-options-breakout/config', config);
        return response.data;
    },
    enable: async () => {
        const response = await apiClient.post('/crude-options-breakout/enable');
        return response.data;
    },
    disable: async () => {
        const response = await apiClient.post('/crude-options-breakout/disable');
        return response.data;
    },
    exit: async () => {
        const response = await apiClient.post('/crude-options-breakout/exit');
        return response.data;
    }
};

export default apiClient;
