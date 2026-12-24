import { FastifyInstance } from 'fastify';
import { crudeOilOptionsBreakoutEngine } from '../services/crude.oil.options.breakout.engine';

export async function crudeOptionsBreakoutRoutes(app: FastifyInstance) {
    app.get('/state', async () => ({
        status: 'success',
        data: crudeOilOptionsBreakoutEngine.getState()
    }));

    app.get('/logs', async () => ({
        status: 'success',
        data: await crudeOilOptionsBreakoutEngine.getLogs()
    }));

    app.get('/history', async () => ({
        status: 'success',
        data: await crudeOilOptionsBreakoutEngine.getHistory()
    }));

    app.put('/config', async (request, reply) => {
        try {
            const body = request.body as Record<string, unknown> | null;
            if (!body || typeof body !== 'object') {
                return reply.code(400).send({ status: 'error', message: 'A configuration object is required' });
            }
            return { status: 'success', data: await crudeOilOptionsBreakoutEngine.updateConfig(body) };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/enable', async (_request, reply) => {
        try {
            return { status: 'success', data: await crudeOilOptionsBreakoutEngine.enable() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });

    app.post('/disable', async () => ({
        status: 'success',
        data: await crudeOilOptionsBreakoutEngine.disable()
    }));

    app.post('/exit', async (_request, reply) => {
        try {
            return { status: 'success', data: await crudeOilOptionsBreakoutEngine.manualExit() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return reply.code(400).send({ status: 'error', message });
        }
    });
}
