import { FastifyInstance } from 'fastify';
import { strategyEngine } from '../services/strategy.engine';
import { db } from '../services/supabase.service';
import { shoonya } from '../services/shoonya.service';
import { nseService } from '../services/nse.service';
export async function strategyRoutes(app: FastifyInstance) {
    app.get('/expiries', async (request, reply) => {
        try {
            const expiries = await strategyEngine.getAvailableExpiries();
            return { status: 'success', data: expiries };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.get('/indices', async (request: any, reply) => {
        try {
            if (!shoonya.isLoggedIn()) {
                return reply.status(401).send({ status: 'error', message: 'Not logged in. Please login first.' });
            }

            const { exchange } = request.query as { exchange: string };
            // Default to NSE if not provided
            const data = await shoonya.getIndexList(exchange || 'NSE');
            return { status: 'success', data };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.get('/nse/chain', async (request: any, reply) => {
        try {
            const { symbol } = request.query as { symbol: string };
            const data = await nseService.getOptionChainData(symbol || 'NIFTY');
            return { status: 'success', data };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/test-selection', async (request, reply) => {
        try {
            // Guard: block if a live trade is in progress
            const currentState = strategyEngine.getState();
            if (currentState.status === 'ACTIVE' || currentState.status === 'ENTRY_DONE') {
                return reply.status(409).send({
                    status: 'error',
                    message: `Blocked: Cannot run test-selection while strategy is ${currentState.status}. This would overwrite live DB positions.`
                });
            }
            const { expiry } = request.body as { expiry: string };
            const strikes = await strategyEngine.selectStrikes(expiry);

            // Activate the engine in VIRTUAL mode so positions are visible and monitoring works
            await strategyEngine.activateAfterTestSelection();

            return { status: 'success', data: strikes };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/mock-expiry', async (request, reply) => {
        try {
            // Guard: block if a live trade is in progress — setTestDate() calls initScheduler()
            // which rebuilds all cron timers. If the mock date is treated as expiry day and
            // current time is past entryTime, the new scheduler can immediately fire a rollover
            // that exits live positions.
            const currentState = strategyEngine.getState();
            if (currentState.status === 'ACTIVE' || currentState.status === 'ENTRY_DONE') {
                return reply.status(409).send({
                    status: 'error',
                    message: `Blocked: Cannot set mock expiry while strategy is ${currentState.status}. This would rebuild schedulers and may trigger an unwanted rollover.`
                });
            }
            const { date } = request.body as { date: string | null };
            await strategyEngine.setTestDate(date);
            return { status: 'success', message: `Mock date set to ${date || 'current'}` };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/place-order', async (request, reply) => {
        try {
            await strategyEngine.placeOrder();
            return { status: 'success' };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.get('/state', async (request, reply) => {
        return { status: 'success', data: strategyEngine.getState() };
    });

    app.get('/logs', async (request, reply) => {
        try {
            const logs = await db.getLogs();
            return { status: 'success', data: logs };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/settings', async (request, reply) => {
        try {
            const settings = request.body as any;
            if (settings.telegramToken === false || settings.telegramToken === null) settings.telegramToken = '';
            if (settings.telegramChatId === false || settings.telegramChatId === null) settings.telegramChatId = '';
            await strategyEngine.updateSettings(settings);
            return { status: 'success' };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/activity', async (request, reply) => {
        try {
            const { activity } = request.body as { activity: string };
            if (activity === undefined) throw new Error('Activity is required');
            await strategyEngine.setEngineActivity(activity);
            return { status: 'success' };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/status', async (request, reply) => {
        try {
            const { status } = request.body as { status: any };
            if (!status) throw new Error('Status is required');
            await strategyEngine.setStatus(status);
            return { status: 'success' };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/manual-expiries', async (request, reply) => {
        try {
            const body = request.body as any;

            // Support both { expiries: [...] } and the raw NSE format { expiryDates: [...] }
            let rawExpiries: any = body?.expiries ?? body?.expiryDates ?? null;

            if (!rawExpiries || !Array.isArray(rawExpiries)) {
                return reply.status(400).send({
                    status: 'error',
                    message: 'Invalid expiries format. Expected: { "expiries": ["24-Mar-2026", ...] }'
                });
            }

            // Normalize: uppercase all strings, skip non-strings
            const expiries: string[] = rawExpiries
                .filter((d: any) => typeof d === 'string' && d.trim().length > 0)
                .map((d: string) => d.trim().toUpperCase());

            if (expiries.length === 0) {
                return reply.status(400).send({ status: 'error', message: 'No valid expiry date strings found in array' });
            }

            const success = await db.setManualExpiries(expiries);

            if (success) {
                return { status: 'success', message: `Saved ${expiries.length} expiry dates`, data: expiries };
            } else {
                return reply.status(500).send({ status: 'error', message: 'Failed to save expiries' });
            }
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/sync-expiries', async (request, reply) => {
        try {
            const success = await strategyEngine.triggerExpirySync();
            if (success) {
                return { status: 'success', message: 'Expiries synced from NSE' };
            } else {
                return reply.status(500).send({ status: 'error', message: 'Failed to sync expiries' });
            }
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.get('/manual-expiries', async (request, reply) => {
        try {
            const expiries = await db.getManualExpiries();
            return { status: 'success', data: expiries };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.get('/nifty-spot', async (request, reply) => {
        try {
            const { shoonya } = await import('../services/shoonya.service');

            if (!shoonya.isLoggedIn()) {
                return reply.status(401).send({ status: 'error', message: 'Not logged in' });
            }

            const quote: any = await shoonya.getQuotes('NSE', '26000');

            if (quote && quote.lp) {
                const price = parseFloat(quote.lp);
                // Shoonya 'c' is usually Previous Close Price. 'pc' is Percentage Change.
                // If 'c' is missing, try to infer from 'pc'.
                let prevClose = 0;
                if (quote.c) {
                    prevClose = parseFloat(quote.c);
                } else if (quote.pc) {
                    prevClose = price / (1 + parseFloat(quote.pc) / 100);
                } else {
                    prevClose = price; // Fallback
                }

                const change = price - prevClose;
                const changePercent = prevClose > 0 ? (change / prevClose) * 100 : 0;

                return {
                    status: 'success',
                    data: {
                        price,
                        change,
                        changePercent,
                        prevClose
                    }
                };
            }

            return reply.status(500).send({ status: 'error', message: 'Failed to fetch NIFTY price' });
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.get('/vix-spot', async (request, reply) => {
        try {
            const { shoonya } = await import('../services/shoonya.service');

            if (!shoonya.isLoggedIn()) {
                return reply.status(401).send({ status: 'error', message: 'Not logged in' });
            }

            // India VIX Token is 26017 on NSE
            const quote: any = await shoonya.getQuotes('NSE', '26017');

            if (quote && quote.lp) {
                const price = parseFloat(quote.lp);
                let prevClose = 0;
                if (quote.c) {
                    prevClose = parseFloat(quote.c);
                } else if (quote.pc) {
                    prevClose = price / (1 + parseFloat(quote.pc) / 100);
                } else {
                    prevClose = price;
                }

                const change = price - prevClose;
                const changePercent = prevClose > 0 ? (change / prevClose) * 100 : 0;

                return {
                    status: 'success',
                    data: {
                        price,
                        change,
                        changePercent,
                        prevClose,
                        symbol: 'INDIA VIX'
                    }
                };
            }

            return reply.status(404).send({ status: 'error', message: 'Failed to fetch INDIA VIX data' });
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.get('/option-chain', async (request, reply) => {
        try {
            const { symbol, expiry, strikeprice, count } = request.query as { symbol: string; expiry: string; strikeprice: string; count?: string };

            if (!symbol || !strikeprice || !expiry) {
                return reply.status(400).send({ status: 'error', message: 'Symbol, expiry and strikeprice are required' });
            }

            const { shoonya } = await import('../services/shoonya.service');
            if (!shoonya.isLoggedIn()) {
                return reply.status(401).send({ status: 'error', message: 'Not logged in' });
            }

            // 1. Helper for Expiry Formatting (copied from engine for route isolation)
            const formatExpiry = (dateStr: string) => {
                const parts = dateStr.split('-');
                if (parts.length < 3) return dateStr;
                const day = parts[0];
                const month = parts[1].toUpperCase();
                const year = parts[2].substring(parts[2].length - 2);
                return `${day}${month}${year}`;
            };

            // 2. Determine Rounding Interval
            const intervalMap: Record<string, number> = {
                'NIFTY': 50,
                'BANKNIFTY': 100,
                'FINNIFTY': 50,
                'MIDCPNIFTY': 25
            };
            const interval = intervalMap[symbol] || 50;
            const spot = parseFloat(strikeprice);
            const roundedStrike = Math.round(spot / interval) * interval;

            // 3. Construct Anchor Symbol
            const formattedDate = formatExpiry(expiry);
            const anchorTsym = `${symbol}${formattedDate}C${roundedStrike}`;

            //console.log(`[OptionChain] Fetching chain for ${anchorTsym} at ${roundedStrike}...`);

            const data = await shoonya.getOptionChain('NFO', anchorTsym, roundedStrike, parseInt(count || '20'));
            return { status: 'success', data };
        } catch (err: any) {
            console.error('[OptionChain] Error:', err.message);
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });


    app.get('/orders', async (request, reply) => {
        try {
            //console.log('[Routes] GET /orders - Fetching state...');
            const state = strategyEngine.getState();

            if (state.isVirtual) {
                //console.log('[Routes] GET /orders - Mode: VIRTUAL. Fetching from DB...');
                const orders = await db.getOrders();
                //console.log(`[Routes] GET /orders - Found ${orders.length} virtual orders.`);
                return { status: 'success', data: orders };
            } else {
                //console.log('[Routes] GET /orders - Mode: LIVE. Fetching from Shoonya...');
                const rawOrders: any = await shoonya.getOrderBook();

                if (!rawOrders || !Array.isArray(rawOrders)) {
                    //console.log('[Routes] GET /orders - Shoonya returned no orders or non-array data.');
                    return { status: 'success', data: [] };
                }

                //console.log(`[Routes] GET /orders - Processing ${rawOrders.length} Shoonya orders...`);
                const orders = rawOrders.map((o: any) => {
                    let isoTime = new Date().toISOString();

                    if (o.norentm) {
                        try {
                            // Expected: "HH:mm:ss DD-MM-YYYY"
                            const parts = o.norentm.split(' ');
                            if (parts.length === 2) {
                                const [time, datePart] = parts;
                                const dateParts = datePart.split('-');
                                if (dateParts.length === 3) {
                                    const [d, mon, y] = dateParts;
                                    const dateObj = new Date(`${y}-${mon}-${d}T${time}`);
                                    if (!isNaN(dateObj.getTime())) {
                                        isoTime = dateObj.toISOString();
                                    }
                                }
                            }
                        } catch (e) {
                            console.error('[Routes] Date parse error for:', o.norentm, e);
                        }
                    }

                    return {
                        symbol: o.tsym || 'Unknown',
                        side: o.trantype === 'B' ? 'BUY' : 'SELL',
                        price: o.avgprc || o.prc || 0,
                        quantity: o.qty || 0,
                        status: o.status || 'Unknown',
                        action: 'UNKNOWN',
                        created_at: isoTime
                    };
                });

                // Shoonya may omit rejected requests from its order book. Include
                // locally persisted rejections so failed live attempts remain visible.
                const rejectedOrders = await db.getRejectedOrders();
                orders.push(...rejectedOrders.map((o: any) => ({
                    symbol: o.symbol || 'Unknown',
                    side: o.side || 'UNKNOWN',
                    price: o.price || 0,
                    quantity: o.quantity || 0,
                    status: o.status || 'REJECTED',
                    action: o.action || 'ENTRY',
                    order_type: o.order_type || 'REAL',
                    created_at: o.created_at
                })));

                //console.log('[Routes] GET /orders - Sorting orders...');
                orders.sort((a: any, b: any) => {
                    const timeA = new Date(a.created_at).getTime();
                    const timeB = new Date(b.created_at).getTime();
                    return (timeB || 0) - (timeA || 0);
                });

                //console.log('[Routes] GET /orders - Success.');
                return { status: 'success', data: orders };
            }
        } catch (err: any) {
            console.error('[Routes] FATAL Error in /orders:', err);
            return reply.status(500).send({
                status: 'error',
                message: 'Failed to fetch orders',
                detail: err.message
            });
        }
    });

    app.post('/exit', async (request, reply) => {
        try {
            await strategyEngine.manualExit();
            return { status: 'success', message: 'Manual exit triggered' };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/pause', async (request, reply) => {
        try {
            await strategyEngine.pause();
            return { status: 'success', message: 'Strategy paused' };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/resume', async (request, reply) => {
        try {
            await strategyEngine.resumeMonitoring();
            return { status: 'success', message: 'Strategy resumed' };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/reset', async (request, reply) => {
        try {
            await strategyEngine.resetEngine();
            return { status: 'success', message: 'Engine reset to IDLE' };
        } catch (err: any) {
            return reply.status(400).send({ status: 'error', message: err.message });
        }
    });

    app.get('/alerts', async (request, reply) => {
        try {
            const alerts = await db.getAlerts();
            return { status: 'success', data: alerts };
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    // Test Routes
    app.post('/test/place-order', async (request, reply) => {
        try {
            const result = await strategyEngine.testPlaceOrder();
            return result;
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/test/exit-order', async (request, reply) => {
        try {
            const result = await strategyEngine.testExitOrder();
            return result;
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });

    app.post('/test-telegram', async (request, reply) => {
        try {
            const { telegramToken, telegramChatId } = request.body as { telegramToken: string; telegramChatId: string };

            if (!telegramToken || !telegramChatId) {
                return reply.status(400).send({ status: 'error', message: 'Both Telegram Bot Token and Chat ID are required.' });
            }

            const message = encodeURIComponent(
                `✅ <b>AlgoTrades – Test Message</b>\n\nYour Telegram integration is working correctly! 🚀`
            );
            const url = `https://api.telegram.org/bot${telegramToken}/sendMessage?chat_id=${telegramChatId}&text=${message}&parse_mode=HTML`;

            const https = await import('https');
            const result = await new Promise<{ ok: boolean; description?: string }>((resolve, reject) => {
                https.get(url, (res) => {
                    let data = '';
                    res.on('data', (chunk) => (data += chunk));
                    res.on('end', () => {
                        try { resolve(JSON.parse(data)); }
                        catch { reject(new Error('Invalid Telegram API response')); }
                    });
                }).on('error', reject);
            });

            if (result.ok) {
                return { status: 'success', message: 'Test message sent successfully! Check your Telegram.' };
            } else {
                return reply.status(400).send({ status: 'error', message: result.description || 'Telegram API returned an error.' });
            }
        } catch (err: any) {
            return reply.status(500).send({ status: 'error', message: err.message });
        }
    });
}

