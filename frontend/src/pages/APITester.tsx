import { useState } from 'react';
import { Send, Copy, Trash2, AlertCircle, User, Eye, EyeOff } from 'lucide-react';
import axios from 'axios';

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || 'https://algotradesservice.onrender.com/api')
    .replace(/\/+$/, '');
const API_PROXY_URL = `${API_BASE_URL}/proxy`;
const USER_DETAILS_URL = `${API_BASE_URL}/auth/user`;

interface APITesterProps {
    sessionToken: string;
}

function withVisibleJKey(value: unknown, sessionToken: string, reveal: boolean): unknown {
    if (Array.isArray(value)) {
        return value.map(item => withVisibleJKey(item, sessionToken, reveal));
    }
    if (typeof value === 'string') {
        return reveal && sessionToken
            ? value.replace(/(&jKey=)\[REDACTED\]/, (_match, prefix: string) => `${prefix}${sessionToken}`)
            : value;
    }
    if (!value || typeof value !== 'object') return value;

    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
        key,
        key.toLowerCase() === 'jkey' && child === '[REDACTED]' && reveal && sessionToken
            ? sessionToken
            : withVisibleJKey(child, sessionToken, reveal)
    ]));
}

const APITester = ({ sessionToken }: APITesterProps) => {
    const [apiUrl, setApiUrl] = useState('');
    const [requestBody, setRequestBody] = useState('');
    const [response, setResponse] = useState('');
    const [requestPreviewData, setRequestPreviewData] = useState<unknown>(null);
    const [showJKey, setShowJKey] = useState(false);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const requestPreview = requestPreviewData
        ? JSON.stringify(withVisibleJKey(requestPreviewData, sessionToken, showJKey), null, 2)
        : '';

    const handleSendRequest = async () => {
        setLoading(true);
        setError('');
        setResponse('');
        setRequestPreviewData(null);
        setShowJKey(false);

        try {
            let parsedRequest: Record<string, unknown>;
            try {
                const parsedBody: unknown = requestBody.trim() ? JSON.parse(requestBody) : {};
                if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
                    setError('Request body must be a JSON object');
                    return;
                }
                parsedRequest = parsedBody as Record<string, unknown>;
            } catch {
                setError('Invalid JSON in request body. Use double quotes around property names and string values.');
                return;
            }

            const proxyRequest = {
                url: apiUrl.trim(),
                data: parsedRequest
            };

            const requestPreviewData = {
                targetUrl: API_PROXY_URL,
                method: 'POST',
                requestBody: proxyRequest,
                note: 'The backend proxy adds uid when missing and injects jKey from the active session'
            };
            setRequestPreviewData(requestPreviewData);

            const result = await axios.post(API_PROXY_URL, proxyRequest);

            // Update request preview with actual request sent by backend
            if (result.data.requestSent) {
                setRequestPreviewData(result.data.requestSent);
            }

            // Display response
            setResponse(JSON.stringify(result.data.data || result.data, null, 2));
        } catch (err: unknown) {
            // Enhanced error handling
            let errorMessage = 'Request failed';
            let errorDetails: Record<string, unknown> = {};

            if (axios.isAxiosError(err) && err.code === 'ERR_NETWORK') {
                errorMessage = 'Network Error: Unable to reach backend server';
                errorDetails = {
                    code: err.code,
                    message: `Make sure your backend server is running at ${API_BASE_URL}`,
                    possibleCauses: [
                        'Backend server is not running',
                        'Backend server is running on a different port',
                        'Network connectivity issue'
                    ]
                };
            } else if (axios.isAxiosError(err) && err.response) {
                if (err.response.data?.requestSent) {
                    setRequestPreviewData(err.response.data.requestSent);
                }
                const responseMessage = err.response.data?.message;
                errorMessage = responseMessage || `HTTP ${err.response.status}: ${err.response.statusText}`;
                errorDetails = {
                    status: err.response.status,
                    statusText: err.response.statusText,
                    data: err.response.data
                };
            } else if (axios.isAxiosError(err) && err.request) {
                errorMessage = 'No response received from server';
                errorDetails = {
                    message: 'Request was sent but no response received',
                    timeout: err.code === 'ECONNABORTED'
                };
            } else {
                errorMessage = err instanceof Error ? err.message : 'Unknown error';
                errorDetails = { error: String(err) };
            }

            setError(errorMessage);
            setResponse(JSON.stringify(errorDetails, null, 2));
        } finally {
            setLoading(false);
        }
    };

    const handleCopyResponse = () => {
        navigator.clipboard.writeText(response);
    };

    const handleClearAll = () => {
        setApiUrl('');
        setRequestBody('');
        setResponse('');
        setRequestPreviewData(null);
        setShowJKey(false);
        setError('');
    };

    const handleTestUserDetails = async () => {
        setLoading(true);
        setError('');
        setResponse('');
        setRequestPreviewData(null);
        setShowJKey(false);

        try {
            // Show what we're requesting
            const requestInfo = {
                targetUrl: USER_DETAILS_URL,
                method: 'GET',
                description: 'Fetching user details from backend (calls Shoonya getUserDetails)'
            };
            setRequestPreviewData(requestInfo);

            // Call backend to get user details
            const result = await axios.get(USER_DETAILS_URL);

            if (result.data.requestSent) {
                setRequestPreviewData(result.data.requestSent);
            }

            // Display response
            setResponse(JSON.stringify(result.data, null, 2));
        } catch (err: unknown) {
            let errorMessage = 'Failed to fetch user details';
            let errorDetails: Record<string, unknown> = {};

            if (axios.isAxiosError(err) && err.response) {
                if (err.response.data?.requestSent) {
                    setRequestPreviewData(err.response.data.requestSent);
                }
                errorMessage = `HTTP ${err.response.status}: ${err.response.statusText}`;
                errorDetails = {
                    status: err.response.status,
                    data: err.response.data
                };
            } else {
                errorMessage = err instanceof Error ? err.message : 'Unknown error';
                errorDetails = { error: String(err) };
            }

            setError(errorMessage);
            setResponse(JSON.stringify(errorDetails, null, 2));
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="min-h-screen bg-gradient-to-br from-slate-50 to-slate-100 p-6">
            <div className="max-w-7xl mx-auto space-y-6">
                {/* Header */}
                <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
                    <div className="flex items-center justify-between">
                        <div>
                            <h1 className="text-2xl font-black text-slate-900">API Tester</h1>
                            <p className="text-sm text-slate-500 mt-1">Test Shoonya API endpoints with automatic jKey injection</p>
                        </div>
                        <button
                            onClick={handleClearAll}
                            className="flex items-center gap-2 px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-semibold transition-colors"
                        >
                            <Trash2 size={16} />
                            Clear All
                        </button>
                    </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    {/* Request Section */}
                    <div className="space-y-6">
                        {/* API URL */}
                        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
                            <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-3">
                                API URL
                            </label>
                            <input
                                type="text"
                                value={apiUrl}
                                onChange={(e) => setApiUrl(e.target.value)}
                                placeholder="https://api.shoonya.com/NorenWClientTP/..."
                                className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
                            />
                        </div>

                        {/* Request Body */}
                        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6 flex-1">
                            <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-3">
                                Request Body (JSON)
                            </label>
                            <textarea
                                value={requestBody}
                                onChange={(e) => setRequestBody(e.target.value)}
                                placeholder={`{\n  "uid": "USER123",\n  "exch": "NSE",\n  "token": "26000"\n}`}
                                className="w-full h-64 px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all resize-none"
                            />
                            <p className="text-xs text-slate-400 mt-2">
                                ℹ️ jKey will be automatically added from your session
                            </p>
                        </div>

                        {/* Send Button */}
                        <div className="flex gap-3">
                            <button
                                onClick={handleSendRequest}
                                disabled={loading || !apiUrl}
                                className="flex-1 bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 text-white font-bold py-4 rounded-xl shadow-lg shadow-blue-600/20 transition-all active:scale-[0.98] disabled:active:scale-100 flex items-center justify-center gap-2"
                            >
                                {loading ? (
                                    <>
                                        <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                                        Sending...
                                    </>
                                ) : (
                                    <>
                                        <Send size={18} />
                                        Send Request
                                    </>
                                )}
                            </button>
                            <button
                                onClick={handleTestUserDetails}
                                disabled={loading}
                                className="bg-purple-600 hover:bg-purple-700 disabled:bg-slate-300 text-white font-bold py-4 px-6 rounded-xl shadow-lg shadow-purple-600/20 transition-all active:scale-[0.98] disabled:active:scale-100 flex items-center justify-center gap-2"
                            >
                                <User size={18} />
                                Test User
                            </button>
                        </div>
                    </div>

                    {/* Response Section */}
                    <div className="space-y-6">
                        {/* Request Preview */}
                        {requestPreview && (
                            <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
                                <div className="flex items-center justify-between mb-3">
                                    <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest">
                                        📤 Shoonya Request Sent
                                    </label>
                                    <div className="flex gap-2">
                                        <button
                                            type="button"
                                            onClick={() => setShowJKey(value => !value)}
                                            disabled={!sessionToken}
                                            title={sessionToken ? 'Revealing the session key is sensitive' : 'Log in again to reveal the in-memory session key'}
                                            className="flex items-center gap-1 px-3 py-1.5 bg-amber-50 hover:bg-amber-100 disabled:opacity-50 text-amber-800 rounded-lg text-xs font-semibold transition-colors"
                                        >
                                            {showJKey ? <EyeOff size={14} /> : <Eye size={14} />}
                                            {showJKey ? 'Hide jKey' : 'Reveal jKey'}
                                        </button>
                                        <button
                                            onClick={() => navigator.clipboard.writeText(requestPreview)}
                                            className="flex items-center gap-1 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold transition-colors"
                                        >
                                            <Copy size={14} />
                                            Copy
                                        </button>
                                    </div>
                                </div>
                                {showJKey && (
                                    <p className="mb-2 text-xs font-semibold text-amber-700">
                                        The Shoonya session key is visible in this preview and clipboard. Don’t share screenshots or copied requests.
                                    </p>
                                )}
                                <div className="bg-slate-900 rounded-xl p-4 max-h-[300px] overflow-auto">
                                    <pre className="text-xs text-cyan-400 font-mono whitespace-pre-wrap">
                                        {requestPreview}
                                    </pre>
                                </div>
                            </div>
                        )}

                        {/* Error Display */}
                        {error && (
                            <div className="bg-red-50 border border-red-200 rounded-2xl p-4 flex items-start gap-3">
                                <AlertCircle size={20} className="text-red-600 flex-shrink-0 mt-0.5" />
                                <div className="flex-1">
                                    <p className="text-sm font-bold text-red-900">Error</p>
                                    <p className="text-sm text-red-700 mt-1">{error}</p>
                                </div>
                            </div>
                        )}

                        {/* Response Display */}
                        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6 flex-1">
                            <div className="flex items-center justify-between mb-3">
                                <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest">
                                    📥 Response
                                </label>
                                {response && (
                                    <button
                                        onClick={handleCopyResponse}
                                        className="flex items-center gap-1 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold transition-colors"
                                    >
                                        <Copy size={14} />
                                        Copy
                                    </button>
                                )}
                            </div>
                            <div className="bg-slate-900 rounded-xl p-4 min-h-[400px] max-h-[600px] overflow-auto">
                                <pre className="text-sm text-green-400 font-mono whitespace-pre-wrap">
                                    {response || '// Response will appear here...'}
                                </pre>
                            </div>
                        </div>
                    </div>
                </div>

                {/* Quick Examples */}
                <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
                    <h3 className="text-sm font-bold text-slate-900 mb-4">Quick Examples</h3>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <button
                            onClick={() => {
                                setApiUrl('https://api.shoonya.com/NorenWClientAPI/GetQuotes');
                                setRequestBody(JSON.stringify({ exch: 'NSE', token: '26000' }, null, 2));
                            }}
                            className="text-left p-4 bg-slate-50 hover:bg-slate-100 rounded-xl border border-slate-200 transition-colors"
                        >
                            <p className="text-xs font-bold text-blue-600 mb-1">Get Quotes</p>
                            <p className="text-xs text-slate-500">Fetch live quotes for Nifty 50 (uid auto-added)</p>
                        </button>
                        <button
                            onClick={() => {
                                setApiUrl('https://api.shoonya.com/NorenWClientAPI/PositionBook');
                                setRequestBody(JSON.stringify({ actid: 'YOUR_ACTID' }, null, 2));
                            }}
                            className="text-left p-4 bg-slate-50 hover:bg-slate-100 rounded-xl border border-slate-200 transition-colors"
                        >
                            <p className="text-xs font-bold text-blue-600 mb-1">Position Book</p>
                            <p className="text-xs text-slate-500">Get current positions (uid auto-added)</p>
                        </button>
                        <button
                            onClick={() => {
                                setApiUrl('https://api.shoonya.com/NorenWClientAPI/OrderBook');
                                setRequestBody(JSON.stringify({}, null, 2));
                            }}
                            className="text-left p-4 bg-slate-50 hover:bg-slate-100 rounded-xl border border-slate-200 transition-colors"
                        >
                            <p className="text-xs font-bold text-blue-600 mb-1">Order Book</p>
                            <p className="text-xs text-slate-500">View all orders (uid auto-added)</p>
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default APITester;
