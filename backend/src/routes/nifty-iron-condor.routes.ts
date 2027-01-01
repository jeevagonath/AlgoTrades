import { FastifyInstance } from 'fastify';
import { niftyIronCondorEngine } from '../services/iron-condor.engine';

export async function niftyIronCondorRoutes(app: FastifyInstance) {
    app.get('/state', async () => ({
        status: 'success',
        data: niftyIronCondorEngine.getState()
    }));

    app.get('/logs', async () => ({
        status: 'success',
        data: await niftyIronCondorEngine.getLogs()
    }));

    app.put('/config', async (request, reply) => {
        try {
            const body = request.body as Record<string, unknown> | null;
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                return reply.code(400).send({ status: 'error', message: 'A configuration object is required' });
            }
            return { status: 'success', data: await niftyIronCondorEngine.updateConfig(body) };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/enable', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyIronCondorEngine.enable() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/disable', async () => ({
        status: 'success',
        data: await niftyIronCondorEngine.disable()
    }));

    app.post('/analyze', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyIronCondorEngine.analyze() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/refresh', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyIronCondorEngine.refreshPosition() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/paper-entry', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyIronCondorEngine.enterPaper() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/live-entry', async (request, reply) => {
        const confirmation = request.headers['x-iron-condor-confirmation'];
        if (typeof confirmation !== 'string' || !confirmation) {
            return reply.code(401).send({ status: 'error', message: 'A live confirmation token is required' });
        }
        try {
            return { status: 'success', data: await niftyIronCondorEngine.enterLive(confirmation) };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/exit', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyIronCondorEngine.exit() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/stress-test', async (request, reply) => {
        try {
            const body = request.body as { scenario?: string } | null;
            if (!body || typeof body.scenario !== 'string') {
                return reply.code(400).send({ status: 'error', message: 'A stress scenario is required' });
            }
            const scenario = ['NIFTY_UP_200', 'NIFTY_DOWN_200', 'VIX_UP_3', 'ONE_TRADING_DAY'].find(
                item => item === body.scenario
            );
            if (!scenario) return reply.code(400).send({ status: 'error', message: 'Unsupported stress scenario' });
            const data = await niftyIronCondorEngine.simulate(scenario as 'NIFTY_UP_200' | 'NIFTY_DOWN_200' | 'VIX_UP_3' | 'ONE_TRADING_DAY');
            return { status: 'success', data };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });
}
