import { FastifyInstance } from 'fastify';
import { shoonya } from '../services/shoonya.service';
import { nseService } from '../services/nse.service';
import axios from 'axios';

function redactSensitiveData(value: any): any {
    if (Array.isArray(value)) return value.map(redactSensitiveData);
    if (!value || typeof value !== 'object') return value;
    const sensitiveField = /^(jkey|pwd|password|factor2|totp|appkey|secret|secretkey|susertoken|access_token|authorization)$/i;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
        key,
        sensitiveField.test(key) ? '[REDACTED]' : redactSensitiveData(child)
    ]));
}

function isInstrumentLookupUrl(url: unknown): url is string {
    if (typeof url !== 'string') return false;
    try {
        const path = new URL(url).pathname.replace(/\/+$/, '').toLowerCase();
        return path.endsWith('/getoptionchain') || path.endsWith('/searchscrip');
    } catch {
        return false;
    }
}

export async function proxyRoutes(app: FastifyInstance) {
    // NSE Nifty contracts proxy — returns raw option-chain-contract-info data
    // (includes expiryDates, lot size, etc.)
    app.get('/api/nifty-contracts', async (request: any, reply) => {
        try {
            const symbol = (request.query as any).symbol || 'NIFTY';
            const data = await nseService.getOptionChainData(symbol);
            return reply.send(data);
        } catch (err: any) {
            console.error('[NiftyContracts] Error fetching NSE contract info:', err.message);
            return reply.status(500).send({
                status: 'error',
                message: err.message || 'Failed to fetch NSE contract info'
            });
        }
    });


    // Generic proxy endpoint for API testing
    app.post('/api/proxy', async (request, reply) => {
        const { url, data } = request.body as { url: string; data: any };
        let requestLog: {
            url: string;
            method: string;
            headers: Record<string, string>;
            payload: { jData: unknown; jKey: string };
        } | undefined;

        try {
            // Get user token from session
            const usertoken = await shoonya.getAuthToken();

            if (!usertoken) {
                return reply.status(401).send({
                    status: 'error',
                    message: 'Not authenticated. Please login first.'
                });
            }

            // Get user details to inject uid if not provided
            try {
                const userDetails: any = await shoonya.getUserDetails();
                if (userDetails && userDetails.uid && !data.uid) {
                    data.uid = userDetails.uid;
                    console.log('[Proxy] Auto-injected uid:', userDetails.uid);
                }
            } catch (err) {
                console.warn('[Proxy] Could not fetch user details for auto-uid injection');
            }

            // Prepare payload with jKey
            const payload = `jData=${JSON.stringify(data)}&jKey=${usertoken}`;

            // Log the request being sent
            requestLog = {
                url: url,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                payload: {
                    jData: redactSensitiveData(data),
                    jKey: '[REDACTED]'
                }
            };
            console.log('[Proxy] Sending request to Shoonya:', JSON.stringify(requestLog, null, 2));

            // Forward request to Shoonya API
            const response = await axios.post(url, payload, {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
            });
            const isAxiosResponse = response && typeof response === 'object'
                && 'status' in response && 'data' in response && 'config' in response;
            const responseData = isAxiosResponse ? response.data : response;
            const responseStatus = isAxiosResponse ? response.status : 200;
            if (isInstrumentLookupUrl(url)) {
                console.info('[Proxy] Shoonya instrument lookup response:', JSON.stringify({
                    url,
                    httpStatus: responseStatus,
                    data: responseData
                }, null, 2));
            }

            return {
                status: 'success',
                data: responseData,
                requestSent: requestLog // Include request details in response
            };
        } catch (err: any) {
            console.error('Proxy error:', err.message);

            const upstreamStatus = err.response?.status ?? err.status;
            const upstreamData = err.response?.data ?? err.data;
            const hasUpstreamResponse = Boolean(err.response)
                || (typeof err === 'object' && err !== null && 'data' in err);
            if (hasUpstreamResponse) {
                if (isInstrumentLookupUrl(url)) {
                    console.error('[Proxy] Shoonya instrument lookup error response:', JSON.stringify({
                        url,
                        httpStatus: upstreamStatus,
                        data: upstreamData
                    }, null, 2));
                }
                // Return detailed error from Shoonya API
                const errorData = {
                    status: 'error',
                    httpStatus: upstreamStatus,
                    httpStatusText: err.response?.statusText || '',
                    shoonyaResponse: upstreamData,
                    message: upstreamData?.emsg || upstreamData?.message || err.message || 'API request failed',
                    details: {
                        url: url,
                        requestData: redactSensitiveData(data)
                    },
                    requestSent: requestLog
                };

                const status = Number.isInteger(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus <= 599
                    ? upstreamStatus
                    : 502;
                return reply.status(status).send(errorData);
            }

            return reply.status(500).send({
                status: 'error',
                message: err.message || 'Proxy request failed',
                details: {
                    url: url,
                    requestData: redactSensitiveData(data)
                },
                requestSent: requestLog
            });
        }
    });
}
