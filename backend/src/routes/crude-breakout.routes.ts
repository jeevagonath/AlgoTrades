import { FastifyInstance } from 'fastify';
import { crudeOilBreakoutEngine } from '../services/crude.oil.breakout.engine';

export async function crudeBreakoutRoutes(app: FastifyInstance) {
    app.get('/state', async () => ({
        status: 'success',
        data: crudeOilBreakoutEngine.getState()
    }));

    app.post('/margin/refresh', async (_request, reply) => {
        try {
            return { status: 'success', data: await crudeOilBreakoutEngine.refreshMargin() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(500).send({ status: 'error', message });
        }
    });

    app.get('/logs', async () => ({
        status: 'success',
        data: await crudeOilBreakoutEngine.getLogs()
    }));

    app.get('/history', async () => ({
        status: 'success',
        data: await crudeOilBreakoutEngine.getHistory()
    }));

    app.put('/config', async (request, reply) => {
        try {
            const body = request.body as Record<string, unknown> | null;
            if (!body || typeof body !== 'object') {
                return reply.code(400).send({ status: 'error', message: 'A configuration object is required' });
            }
            const data = await crudeOilBreakoutEngine.updateConfig(body);
            return { status: 'success', data };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/enable', async (_request, reply) => {
        try {
            return { status: 'success', data: await crudeOilBreakoutEngine.enable() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/disable', async () => ({
        status: 'success',
        data: await crudeOilBreakoutEngine.disable()
    }));

    app.post('/exit', async (_request, reply) => {
        try {
            return { status: 'success', data: await crudeOilBreakoutEngine.manualExit() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });
}
