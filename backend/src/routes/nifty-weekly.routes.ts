import { FastifyInstance } from 'fastify';
import { niftyWeeklyEngine } from '../services/nifty.weekly.engine';

export async function niftyWeeklyRoutes(app: FastifyInstance) {
    app.get('/state', async () => ({
        status: 'success',
        data: niftyWeeklyEngine.getState()
    }));

    app.post('/margin/refresh', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyWeeklyEngine.refreshMargin() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.get('/logs', async () => ({
        status: 'success',
        data: await niftyWeeklyEngine.getLogs()
    }));

    app.get('/runs', async () => ({
        status: 'success',
        data: await niftyWeeklyEngine.getRuns()
    }));

    app.get('/analytics', async () => ({
        status: 'success',
        data: await niftyWeeklyEngine.getAnalytics()
    }));

    app.put('/config', async (request, reply) => {
        try {
            const body = request.body as Record<string, unknown> | null;
            if (!body || typeof body !== 'object') {
                return reply.code(400).send({ status: 'error', message: 'A configuration object is required' });
            }
            const data = await niftyWeeklyEngine.updateConfig(body);
            return { status: 'success', data };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/enable', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyWeeklyEngine.enable() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/manual-virtual-entry', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyWeeklyEngine.manualVirtualEntry() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/manual-live-entry', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyWeeklyEngine.manualLiveEntry() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/disable', async () => ({
        status: 'success',
        data: await niftyWeeklyEngine.disable()
    }));

    app.post('/exit', async (_request, reply) => {
        try {
            return { status: 'success', data: await niftyWeeklyEngine.manualExit() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });
}
