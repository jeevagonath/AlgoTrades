import fastify from 'fastify';
process.env.TZ = 'Asia/Kolkata';
import cors from '@fastify/cors';
import { Server } from 'socket.io';
import { createServer } from 'http';
import { FastifyInstance } from 'fastify';

import { authRoutes } from './routes/auth.routes';
import { strategyRoutes } from './routes/strategy.routes';
import { analyticsRoutes } from './routes/analytics.routes';
import { proxyRoutes } from './routes/proxy.routes';
import { niftyWeeklyRoutes } from './routes/nifty-weekly.routes';
import { niftyIronCondorRoutes } from './routes/nifty-iron-condor.routes';
import { crudeBreakoutRoutes } from './routes/crude-breakout.routes';
import { crudeOptionsBreakoutRoutes } from './routes/crude-options-breakout.routes';
import { strategyEngine } from './services/strategy.engine';
import { niftyWeeklyEngine } from './services/nifty.weekly.engine';
import { niftyIronCondorEngine } from './services/iron-condor.engine';
import { crudeOilBreakoutEngine } from './services/crude.oil.breakout.engine';
import { crudeOilOptionsBreakoutEngine } from './services/crude.oil.options.breakout.engine';
import { socketService } from './services/socket.service';
import { shoonya } from './services/shoonya.service';
import { setCachedPublicIp } from './lib/publicIp';

const app: FastifyInstance = fastify({ logger: true });

// Setup CORS
app.register(cors, {
    origin: (origin, cb) => {
        // Allow all origins for debugging, or you can restrict to Vercel here
        cb(null, true);
    },
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "Accept", "X-Iron-Condor-Confirmation"],
    credentials: true,
});

// Global Error Handler
app.setErrorHandler((error: any, request, reply) => {
    app.log.error(error);
    reply.status(500).send({
        status: 'error',
        message: 'Internal Server Error',
        detail: error.message
    });
});

// Setup Routes
app.register(authRoutes, { prefix: '/api/auth' });
app.register(strategyRoutes, { prefix: '/api/strategy' });
app.register(niftyWeeklyRoutes, { prefix: '/api/nifty-weekly' });
app.register(niftyIronCondorRoutes, { prefix: '/api/nifty-iron-condor' });
app.register(crudeBreakoutRoutes, { prefix: '/api/crude-breakout' });
app.register(crudeOptionsBreakoutRoutes, { prefix: '/api/crude-options-breakout' });
app.register(analyticsRoutes, { prefix: '/api/analytics' });
app.register(proxyRoutes); // No prefix, already has /api/proxy in route

app.get('/health', async (request, reply) => {
    return { status: 'active', timestamp: new Date(), uptime: process.uptime() };
});

const PORT = Number(process.env.PORT) || 3001;

const start = async () => {
    try {
        //console.log(`[System] Starting server on port ${PORT}...`);

        await app.listen({ port: PORT, host: '0.0.0.0' });
        //console.log(`[System] HTTP Server is listening at 0.0.0.0:${PORT}`);

        // Log outbound IP for Shoonya IP whitelist configuration (visible in Render logs only)
        fetch('https://api.ipify.org?format=json')
            .then(r => r.json())
            .then((d: any) => {
                console.log(`[System] Outbound IP: ${d.ip}`);
                try { setCachedPublicIp(d.ip); } catch {}
            })
            .catch(() => console.warn('[System] Could not determine outbound IP'));

        // Initialize Socket.io after server is listening
        const io = new Server(app.server, {
            cors: {
                origin: "*",
            }
        });

        // Initialize Socket Service synchronously
        socketService.init(io);
        //console.log('[System] SocketService initialized');

        io.on('connection', (socket) => {
            //console.log('[System] Client connected via Socket.IO'); // Debug log

            socket.on('subscribe', (tokens: string[]) => {
                if (Array.isArray(tokens) && tokens.length > 0) {
                    console.log('[System] Client requested subscription for:', tokens);
                    const formattedTokens = tokens.map(t => {
                        return (t === '26000' || t === '26009' || t === '26017') ? `NSE|${t}` : `NFO|${t}`;
                    });
                    shoonya.subscribe(formattedTokens);
                }
            });
        });

        // Resume any active strategy and wait for saved state to load
        console.log('[System] Resuming strategy engine...');
        await strategyEngine.resume();
        console.log('[System] Strategy engine resumed.');
        console.log('[System] Resuming isolated NIFTY weekly futures + PE engine...');
        await niftyWeeklyEngine.resume();
        console.log('[System] NIFTY weekly engine startup completed.');
        console.log('[System] Loading isolated NIFTY Iron Condor engine...');
        await niftyIronCondorEngine.resume();
        console.log('[System] NIFTY Iron Condor engine startup completed.');
        console.log('[System] Resuming isolated Crude Oil breakout engine...');
        await crudeOilBreakoutEngine.resume();
        console.log('[System] Crude Oil breakout engine startup completed.');
        console.log('[System] Resuming isolated Crude Oil options breakout engine...');
        await crudeOilOptionsBreakoutEngine.resume();
        console.log('[System] Crude Oil options breakout engine startup completed.');

    } catch (err) {
        console.error('[System] FATAL: Failed to start server:', err);
        app.log.error(err);
        process.exit(1);
    }
};

start();
