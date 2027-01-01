import { useEffect, useState, useMemo, useRef } from 'react';
import { calculateChargesForTrade, aggregateCharges } from '@/utils/chargesCalculator';
import { Activity, ListOrdered, History, Bell, LogOut, TrendingUp, TrendingDown, Clock, Play, Pause, Octagon, Search, Shield, Settings, Save, X, Menu, ChevronDown, BarChart3, CheckCircle2, Circle, RotateCcw, Code, Book, Droplet, Layers3 } from 'lucide-react';
import { socketService, type SocketStatus } from '@/services/socket.service';
import { strategyApi, authApi, niftyWeeklyApi, crudeBreakoutApi, crudeOptionsBreakoutApi } from '@/services/api.service';
import { formatTradingViewSymbol, getNiftySpotChartUrl, openTradingViewChart } from '@/utils/tradingview';
import { formatOptionSymbol } from '@/utils/formatters';
import { useAnimatedValue, useFlashOnChange } from '@/hooks/useAnimations';
import { PnlChart } from '../components/PnlChart';
import { CalendarHeatmap } from '@/components/CalendarHeatmap';
import { PositionDetailsModal } from '@/components/PositionDetailsModal';
import { OptionChain } from '@/components/OptionChain';
import { IndicesWidget } from '@/components/IndicesWidget';
import { NiftyWeeklyWorkspace } from '@/components/NiftyWeeklyWorkspace';
import { NiftyIronCondorWorkspace } from '@/components/NiftyIronCondorWorkspace';
import { CrudeBreakoutWorkspace } from '@/components/CrudeBreakoutWorkspace';
import { CrudeOptionsBreakoutWorkspace } from '@/components/CrudeOptionsBreakoutWorkspace';
import AllStrategiesPnl from '@/pages/AllStrategiesPnl';
import { useTheme } from '@/hooks/useTheme';
import { Sun, Moon } from 'lucide-react';
import APITester from './APITester';

// --- Types ---

interface LegState {
    token: string;
    symbol: string;
    type: 'CE' | 'PE';
    side: 'BUY' | 'SELL';
    strike: string;
    entryPrice: number;
    ltp: number;
    quantity: number;
    tier?: number;
}

const calculateLegPnL = (leg: LegState) => {
    if (!leg.entryPrice || leg.entryPrice <= 0) return 0;

    const currentPrice = leg.ltp && leg.ltp > 0 ? leg.ltp : leg.entryPrice;
    const multiplier = leg.side === 'BUY' ? 1 : -1;
    return (currentPrice - leg.entryPrice) * leg.quantity * multiplier;
};

const toPnlNumber = (value: unknown): number => {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
};

const formatHeaderPnl = (value: number): string => {
    const amount = Math.abs(value).toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });
    return `${value < 0 ? '-' : '+'}₹${amount}`;
};

interface CrudeOptionsPnlTrade {
    realizedPnl?: unknown;
    unrealizedPnl?: unknown;
}

interface CrudeOptionsPnlState {
    day?: {
        trades?: CrudeOptionsPnlTrade[];
        activeTrade?: CrudeOptionsPnlTrade | null;
    } | null;
}

const getCrudeOptionsCurrentPnl = (data: CrudeOptionsPnlState | null | undefined): number => {
    const day = data?.day;
    if (!day) return 0;
    if (Array.isArray(day.trades) && day.trades.length > 0) {
        return day.trades.reduce((total, trade) =>
            total + toPnlNumber(trade.realizedPnl) + toPnlNumber(trade.unrealizedPnl), 0);
    }
    return day.activeTrade
        ? toPnlNumber(day.activeTrade.realizedPnl) + toPnlNumber(day.activeTrade.unrealizedPnl)
        : 0;
};

function HeaderPnlBadge({ label, value }: { label: string; value: number }) {
    const previousValue = useRef(value);
    const [flashClass, setFlashClass] = useState('');
    const colorClass = value > 0
        ? 'text-emerald-600 dark:text-emerald-400'
        : value < 0
            ? 'text-rose-600 dark:text-rose-400'
            : 'text-slate-500 dark:text-slate-400';

    useEffect(() => {
        const previous = previousValue.current;
        previousValue.current = value;
        if (formatHeaderPnl(previous) === formatHeaderPnl(value)) return;

        setFlashClass(value > previous ? 'flash-positive' : 'flash-negative');
        const timer = window.setTimeout(() => setFlashClass(''), 300);
        return () => window.clearTimeout(timer);
    }, [value]);

    return (
        <div
            className={`min-w-[120px] rounded-lg border border-border bg-background/70 px-2.5 py-1.5 transition-colors ${flashClass}`}
            title={`${label} current gross P&L`}
            aria-label={`${label} current gross P&L ${formatHeaderPnl(value)}`}
        >
            <div className="text-[9px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</div>
            <div className={`mt-0.5 whitespace-nowrap font-mono text-xs font-bold ${colorClass}`}>{formatHeaderPnl(value)}</div>
        </div>
    );
}

const parseExpiryDate = (dateStr: string) => {
    if (!dateStr || dateStr === 'N/A') throw new Error('Invalid date');
    const [day, month, year] = dateStr.split('-');
    const months: any = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
    return new Date(2000 + parseInt(year), months[month.toUpperCase()], parseInt(day));
};

type Workspace = 'NIFTY' | 'NIFTY_FUTURES' | 'NIFTY_IRON_CONDOR' | 'CRUDE_BREAKOUT' | 'CRUDE_OPTIONS';
type WorkspacePreference = Workspace | 'CRUDE_AFTER_4PM';

const WORKSPACE_PREFERENCE_KEY = 'algotrades.defaultWorkspace';

function readWorkspacePreference(): WorkspacePreference {
    const saved = window.localStorage.getItem(WORKSPACE_PREFERENCE_KEY);
    if (saved === 'NIFTY' || saved === 'NIFTY_FUTURES' || saved === 'NIFTY_IRON_CONDOR' || saved === 'CRUDE_BREAKOUT'
        || saved === 'CRUDE_OPTIONS' || saved === 'CRUDE_AFTER_4PM') {
        return saved;
    }
    return 'NIFTY';
}

function getIstDateAndMinutes(date: Date): { date: string; minutes: number } {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return {
        date: `${values.year}-${values.month}-${values.day}`,
        minutes: Number(values.hour) * 60 + Number(values.minute)
    };
}

function getWorkspaceForPreference(preference: WorkspacePreference, now: Date): Workspace {
    if (preference !== 'CRUDE_AFTER_4PM') return preference;
    return getIstDateAndMinutes(now).minutes >= 16 * 60 ? 'CRUDE_BREAKOUT' : 'NIFTY';
}

// --- Animated Sub-components ---

const AnimatedValueText = ({ value, prefix = '₹', className = '', duration = 300, fractionDigits = 2 }: { value: number, prefix?: string, className?: string, duration?: number, fractionDigits?: number }) => {
    const { displayValue } = useAnimatedValue(value, duration);
    return (
        <span className={className}>
            {prefix}{displayValue.toLocaleString('en-IN', { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits })}
        </span>
    );
};

const AnimatedMetricCard = ({
    label,
    value,
    icon: Icon,
    isSignificant = false,
    type = 'neutral',
    className = '',
    valueSize = 'text-3xl'
}: {
    label: string,
    value: number,
    icon?: any,
    isSignificant?: boolean,
    type?: 'positive' | 'negative' | 'neutral',
    className?: string,
    valueSize?: string
}) => {
    const { displayValue } = useAnimatedValue(value, 500);
    const isFlashing = useFlashOnChange(value);

    let flashClass = '';
    if (isFlashing) {
        if (type === 'positive') flashClass = 'flash-positive';
        else if (type === 'negative') flashClass = 'flash-negative';
        else flashClass = 'flash-neutral';
    }

    const valueColor = type === 'positive' ? 'text-emerald-600 dark:text-emerald-400' : type === 'negative' ? 'text-rose-600 dark:text-rose-400' : 'text-foreground';

    return (
        <div className={`bg-card border border-border rounded-xl p-4 space-y-1 shadow-sm relative overflow-hidden group transition-all duration-300 ${flashClass} ${isSignificant && isFlashing ? 'pulse-update' : ''} ${className}`}>
            <div className="flex items-center justify-between text-slate-400 dark:text-slate-500">
                <span className="text-[10px] font-bold uppercase tracking-wider">{label}</span>
                {Icon && <Icon className={`w-3.5 h-3.5 transition-colors duration-300 ${type === 'positive' ? 'text-emerald-500' : type === 'negative' ? 'text-rose-500' : 'text-blue-500'}`} />}
            </div>
            <div className={`${valueSize} font-black tracking-tighter transition-colors duration-300 ${valueColor}`}>
                ₹{displayValue.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
        </div>
    );
};


const PositionRow = ({ leg }: { leg: LegState }) => {
    const { displayValue: animatedLtp } = useAnimatedValue(leg.ltp, 300);
    const isFlashing = useFlashOnChange(leg.ltp);
    const legPnL = calculateLegPnL(leg);

    return (
        <tr className={`hover:bg-slate-50/50 dark:hover:bg-slate-800/50 transition-all duration-200 ${isFlashing ? 'flash-neutral' : ''}`}>
            <td className="min-w-max whitespace-nowrap px-3 py-4 sm:px-6">
                <div className="whitespace-nowrap font-bold text-sm text-foreground">{formatOptionSymbol(leg.symbol)}</div>
                <div className="whitespace-nowrap text-[10px] text-slate-400 dark:text-slate-500 font-medium">{leg.token}</div>
            </td>
            <td className="px-6 py-4 text-center">
                <span className={`whitespace-nowrap rounded px-2 py-0.5 text-[10px] font-bold ${leg.tier === 1
                    ? 'bg-blue-50 text-blue-700 dark:bg-blue-900/20 dark:text-blue-400'
                    : leg.tier === 2
                        ? 'bg-purple-50 text-purple-700 dark:bg-purple-900/20 dark:text-purple-400'
                        : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                    }`}>
                    {leg.tier ? `Tier ${leg.tier}` : '—'}
                </span>
            </td>
            <td className="px-6 py-4 text-center">
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${leg.side === 'BUY' ? 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-400 border border-blue-100 dark:border-blue-800' : 'bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400 border border-amber-100 dark:border-amber-800'}`}>
                    {leg.side}
                </span>
            </td>
            <td className="px-6 py-4 text-center font-mono text-sm text-slate-600 dark:text-slate-400">{leg.strike}</td>
            <td className="px-6 py-4 text-center font-mono text-sm font-bold text-slate-700 dark:text-slate-300">{leg.quantity}</td>
            <td className="px-6 py-4 text-center font-mono text-sm text-slate-800 dark:text-slate-300">₹{leg.entryPrice || '0.00'}</td>
            <td className={`px-6 py-4 text-right font-mono text-sm font-bold tracking-tight transition-colors duration-300 ${legPnL >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                ₹{animatedLtp.toFixed(2)}
            </td>
            <td className={`px-6 py-4 text-right font-mono text-sm font-bold ${legPnL >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                ₹{legPnL.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </td>
            <td className="px-6 py-4 text-center">
                <button
                    onClick={() => {
                        const tvSymbol = formatTradingViewSymbol(leg.symbol);
                        if (tvSymbol) {
                            openTradingViewChart(tvSymbol);
                        }
                    }}
                    className="p-1.5 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20 text-slate-400 hover:text-blue-600 transition-colors"
                    title="View Chart"
                >
                    <BarChart3 className="w-4 h-4" />
                </button>
            </td>
        </tr>
    );
};

const EngineWorkflow = ({ status, activity }: { status: string, activity: string }) => {
    const steps = [
        { id: 'EVAL', label: 'Daily Evaluation', desc: '9:00 AM Check', icon: '🔍', color: 'blue' },
        { id: 'WAIT', label: 'Waiting for Expiry', desc: 'Non-expiry Day', icon: '⏳', color: 'amber' },
        { id: 'EXIT', label: 'Square-off', desc: 'Exit Time', icon: '🚪', color: 'orange' },
        { id: 'SELECT', label: 'Strike Selection', desc: 'Strike Picker', icon: '🎯', color: 'purple' },
        { id: 'ENTRY', label: 'Strategy Entry', desc: 'Order Placement', icon: '📝', color: 'indigo' },
        { id: 'ACTIVE', label: 'Monitoring PnL', desc: 'Active Trade', icon: '📊', color: 'green' },
    ];

    let currentStepIndex = -1;
    const lowerActivity = activity.toLowerCase();

    if (lowerActivity.includes('9 am') || lowerActivity.includes('evaluat')) currentStepIndex = 0;
    else if (status === 'IDLE' && lowerActivity.includes('waiting for expiry')) currentStepIndex = 1;
    else if (status === 'WAITING_FOR_EXPIRY') currentStepIndex = 1;
    else if (status === 'EXIT_DONE' || lowerActivity.includes('exting') || lowerActivity.includes('square-off')) currentStepIndex = 2;
    else if (lowerActivity.includes('select') || lowerActivity.includes('picker')) currentStepIndex = 3;
    else if (status === 'ENTRY_DONE' || lowerActivity.includes('plac') || lowerActivity.includes('entry')) {
        if (status === 'ACTIVE') currentStepIndex = 5;
        else currentStepIndex = 4;
    }
    else if (status === 'ACTIVE') currentStepIndex = 5;

    const getStepColor = (color: string, type: 'bg' | 'border' | 'text' | 'ring') => {
        const colors: any = {
            blue: { bg: 'bg-blue-500', border: 'border-blue-500', text: 'text-blue-600', ring: 'ring-blue-100' },
            amber: { bg: 'bg-amber-500', border: 'border-amber-500', text: 'text-amber-600', ring: 'ring-amber-100' },
            orange: { bg: 'bg-orange-500', border: 'border-orange-500', text: 'text-orange-600', ring: 'ring-orange-100' },
            purple: { bg: 'bg-purple-500', border: 'border-purple-500', text: 'text-purple-600', ring: 'ring-purple-100' },
            indigo: { bg: 'bg-indigo-500', border: 'border-indigo-500', text: 'text-indigo-600', ring: 'ring-indigo-100' },
            green: { bg: 'bg-green-500', border: 'border-green-500', text: 'text-green-600', ring: 'ring-green-100' },
        };
        return colors[color]?.[type] || colors.blue[type];
    };

    return (
        <div className="bg-gradient-to-br from-card to-background border border-border rounded-xl p-6 shadow-sm flex flex-col transition-colors duration-300">
            <div className="flex items-center justify-between mb-6 border-b border-border pb-3">
                <h3 className="text-xs font-bold text-foreground uppercase tracking-wider flex items-center gap-2">
                    <div className="w-2 h-2 rounded-full bg-blue-500 animate-pulse"></div>
                    Engine Workflow
                </h3>
                <div className="text-[9px] font-bold px-2 py-1 rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 uppercase tracking-wide">
                    {status}
                </div>
            </div>

            <div className="space-y-5 flex-1">
                {steps.map((step, idx) => {
                    const isDone = idx < currentStepIndex;
                    const isCurrent = idx === currentStepIndex;
                    const isPending = idx > currentStepIndex;

                    return (
                        <div key={step.id} className={`flex items-start gap-3 relative transition-all duration-300 ${isCurrent ? 'scale-105' : ''}`}>
                            {idx !== steps.length - 1 && (
                                <div className={`absolute left-[13px] top-7 w-[2px] h-5 transition-all duration-500 ${isDone ? 'bg-gradient-to-b from-emerald-500 to-emerald-400' :
                                    isCurrent ? 'bg-gradient-to-b from-blue-500 to-blue-300' :
                                        'bg-slate-200 dark:bg-slate-800'
                                    }`} />
                            )}

                            <div className={`mt-0.5 w-7 h-7 rounded-full border-2 flex items-center justify-center z-10 transition-all duration-500 text-sm ${isDone ? 'bg-emerald-500 border-emerald-500 shadow-md shadow-emerald-200 dark:shadow-none' :
                                isCurrent ? `bg-background dark:bg-card ${getStepColor(step.color, 'border')} ring-4 ${getStepColor(step.color, 'ring')} shadow-md` :
                                    'bg-background dark:bg-card border-slate-200 dark:border-slate-800'
                                }`}>
                                {isDone ? (
                                    <CheckCircle2 className="w-4 h-4 text-white" />
                                ) : isCurrent ? (
                                    <span className="animate-pulse">{step.icon}</span>
                                ) : (
                                    <span className="opacity-30">{step.icon}</span>
                                )}
                            </div>

                            <div className="flex-1 pt-0.5">
                                <div className={`text-xs font-bold leading-tight transition-colors duration-300 ${isCurrent ? getStepColor(step.color, 'text') :
                                    isDone ? 'text-foreground' :
                                        'text-slate-400 dark:text-slate-500'
                                    }`}>
                                    {step.label}
                                </div>

                                <div className={`text-[10px] font-medium mt-1 leading-tight ${isCurrent ? 'text-slate-600 dark:text-slate-400' : 'text-slate-400 dark:text-slate-500'
                                    }`}>
                                    {isCurrent ? (
                                        <div className="flex items-center gap-1">
                                            <div className="w-1 h-1 rounded-full bg-blue-500 animate-ping"></div>
                                            <span className="font-semibold">{activity}</span>
                                        </div>
                                    ) : (
                                        step.desc
                                    )}
                                </div>

                                {isCurrent && (
                                    <div className="mt-2">
                                        <div className="h-1 bg-slate-200 rounded-full overflow-hidden">
                                            <div className={`h-full ${getStepColor(step.color, 'bg')} animate-pulse`} style={{ width: '60%' }}></div>
                                        </div>
                                    </div>
                                )}

                                {isDone && (
                                    <div className="mt-1 text-[9px] text-emerald-600 font-semibold flex items-center gap-1">
                                        <CheckCircle2 className="w-3 h-3" />
                                        Completed
                                    </div>
                                )}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

const TaskTimer = ({ taskText }: { taskText: string }) => {
    const [timeLeft, setTimeLeft] = useState<string | null>(null);

    useEffect(() => {
        const parseTaskTime = (text: string) => {
            const match = text.match(/(\d{1,2}):(\d{2})\s?(AM|PM)/i);
            if (!match) return null;

            let [_, hours, minutes, ampm] = match;
            let h = parseInt(hours);
            const m = parseInt(minutes);

            if (ampm.toUpperCase() === 'PM' && h < 12) h += 12;
            if (ampm.toUpperCase() === 'AM' && h === 12) h = 0;

            const target = new Date();
            target.setHours(h, m, 0, 0);

            // If target time has already passed today, assume it's for tomorrow? 
            // In trading context, usually we just show it's passed or it refers to today's schedule.
            // For 12:45 PM, if it's 1:00 PM, it's passed.
            return target;
        };

        const updateTimer = () => {
            const target = parseTaskTime(taskText);
            if (!target) {
                setTimeLeft(null);
                return;
            }

            const now = new Date();
            const diff = target.getTime() - now.getTime();

            if (diff <= 0) {
                setTimeLeft('Due');
                return;
            }

            const h = Math.floor(diff / (1000 * 60 * 60));
            const m = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
            const s = Math.floor((diff % (1000 * 60)) / 1000);

            setTimeLeft(
                `${h > 0 ? h + ':' : ''}${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
            );
        };

        updateTimer();
        const interval = setInterval(updateTimer, 1000);
        return () => clearInterval(interval);
    }, [taskText]);

    if (!timeLeft) return null;

    return (
        <span className={`ml-2 px-1.5 py-0.5 rounded text-[10px] font-mono font-bold border animate-pulse ${timeLeft === 'Due'
            ? 'bg-rose-50 text-rose-600 border-rose-100'
            : 'bg-blue-50 text-blue-600 border-blue-100'
            }`}>
            {timeLeft !== 'Due' ? `[${timeLeft}]` : timeLeft}
        </span>
    );
};

const Dashboard = ({ onLogout, onShowApiDocs }: { onLogout: () => void, onShowApiDocs: () => void }) => {
    const { theme, toggleTheme } = useTheme();
    const [pnl, setPnl] = useState(0);
    const [niftyFuturesPnl, setNiftyFuturesPnl] = useState(0);
    const [crudePnl, setCrudePnl] = useState(0);
    const [crudeOptionsPnl, setCrudeOptionsPnl] = useState(0);

    useEffect(() => {
        const formattedPnl = Math.abs(pnl).toLocaleString('en-IN', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        });
        document.title = `${pnl < 0 ? '-' : '+'}₹${formattedPnl} | AlgoTrades`;
    }, [pnl]);

    useEffect(() => () => {
        document.title = 'AlgoTrades';
    }, []);

    const [peakProfit, setPeakProfit] = useState(0);
    const [peakLoss, setPeakLoss] = useState(0);
    const [requiredMargin, setRequiredMargin] = useState(0);
    const [availableMargin, setAvailableMargin] = useState(0);
    const [testStrikes, setTestStrikes] = useState<any[]>([]);
    const [testing, setTesting] = useState(false);
    const [logs, setLogs] = useState<{ time: string, msg: string }[]>([]);
    const [orders, setOrders] = useState<any[]>([]); // New Order State
    const [alerts, setAlerts] = useState<any[]>([]); // Alerts State


    const [expiries, setExpiries] = useState<string[]>([]);
    const [selectedExpiry, setSelectedExpiry] = useState<string>('');
    const [expiryApproved, setExpiryApproved] = useState(false);
    const [currentWeekExpiry, setCurrentWeekExpiry] = useState<string>('');
    const [nextWeekExpiry, setNextWeekExpiry] = useState<string>('');
    const [isExpiryDay, setIsExpiryDay] = useState(false);

    const [activeTab, setActiveTab] = useState<'positions' | 'orders' | 'logs' | 'alerts' | 'pnl' | 'all-pnl' | 'api' | 'option-chain'>('positions');
    const [workspacePreference, setWorkspacePreference] = useState<WorkspacePreference>(readWorkspacePreference);
    const [selectedInstrument, setSelectedInstrument] = useState<Workspace>(() =>
        getWorkspaceForPreference(readWorkspacePreference(), new Date())
    );
    const [showWorkspacePreferences, setShowWorkspacePreferences] = useState(false);
    const [showMobileNav, setShowMobileNav] = useState(false);
    const [isOverviewExpanded, setIsOverviewExpanded] = useState(false);
    const [isWideOverview, setIsWideOverview] = useState(() =>
        typeof window !== 'undefined' && window.matchMedia('(min-width: 1280px)').matches
    );
    const [showPnlModal, setShowPnlModal] = useState(false);
    const [dailyPnL, setDailyPnL] = useState<any[]>([]);
    const [showPositionModal, setShowPositionModal] = useState(false);
    const [selectedDate, setSelectedDate] = useState('');

    const [selectedTradeIds, setSelectedTradeIds] = useState<string[]>([]);
    const [selectedPnL, setSelectedPnL] = useState(0);

    useEffect(() => {
        window.localStorage.setItem(WORKSPACE_PREFERENCE_KEY, workspacePreference);
    }, [workspacePreference]);

    useEffect(() => {
        if (workspacePreference !== 'CRUDE_AFTER_4PM') return;
        let switchedDate = '';
        const switchToCrudeAfterFour = () => {
            const now = getIstDateAndMinutes(new Date());
            if (now.minutes < 16 * 60 || switchedDate === now.date) return;
            switchedDate = now.date;
            setSelectedInstrument('CRUDE_BREAKOUT');
            setShowMobileNav(false);
        };
        switchToCrudeAfterFour();
        const timer = window.setInterval(switchToCrudeAfterFour, 30_000);
        return () => window.clearInterval(timer);
    }, [workspacePreference]);

    // Date filter state - default to last 4 months
    const [startDate, setStartDate] = useState(() => {
        const d = new Date();
        d.setMonth(d.getMonth() - 4);
        return d.toISOString().split('T')[0];
    });
    const [endDate, setEndDate] = useState(() => new Date().toISOString().split('T')[0]);

    // Summary metrics state
    const [intradayPnl, setIntradayPnl] = useState<{ time: string; pnl: number }[]>([]);
    const [pnlSummary, setPnlSummary] = useState({
        totalPnl: 0,
        charges: 0,
        credits: 0,
        netPnl: 0
    });

    const intradayChartData = useMemo(() => {
        const map = new Map<string, number>();
        intradayPnl.forEach(point => {
            map.set(point.time, point.pnl);
        });

        const result: { time: string; pnl: number | null }[] = [];
        const start = { hour: 9, minute: 15 };
        const end = { hour: 15, minute: 30 };
        let currHour = start.hour;
        let currMinute = start.minute;

        while (currHour < end.hour || (currHour === end.hour && currMinute <= end.minute)) {
            const time = `${String(currHour).padStart(2, '0')}:${String(currMinute).padStart(2, '0')}`;
            result.push({ time, pnl: map.has(time) ? map.get(time)! : null });

            currMinute += 1;
            if (currMinute === 60) {
                currMinute = 0;
                currHour += 1;
            }
        }

        return result;
    }, [intradayPnl]);

    const [showSettings, setShowSettings] = useState(false);
    useEffect(() => {
        const mediaQuery = window.matchMedia('(min-width: 1280px)');
        const syncWideLayout = (isWide: boolean) => {
            setIsWideOverview(isWide);
            if (isWide) setIsOverviewExpanded(false);
        };
        const updateWideLayout = (event: MediaQueryListEvent) => syncWideLayout(event.matches);

        syncWideLayout(mediaQuery.matches);
        mediaQuery.addEventListener('change', updateWideLayout);
        return () => mediaQuery.removeEventListener('change', updateWideLayout);
    }, []);

    const handleInstrumentChange = (instrument: Workspace) => {
        setSelectedInstrument(instrument);
        setActiveTab('positions');
        setShowMobileNav(false);
        setIsOverviewExpanded(false);
        setShowSettings(false);
        setShowWorkspacePreferences(false);
        setShowPnlModal(false);
        setShowPositionModal(false);
    };
    const [settings, setSettings] = useState({
        entryTime: '12:59',
        exitTime: '15:15',
        reEntryCutoffTime: '13:45',
        targetPnl: 2100,
        stopLossPnl: -1500,
        telegramToken: '',
        telegramChatId: '',
        isVirtual: true
    });
    const dashboardTabs = [
        { id: 'positions', label: 'Positions', icon: ListOrdered },
        { id: 'orders', label: 'Orders', icon: History },
        { id: 'pnl', label: 'P&L Analytics', icon: BarChart3 },
        { id: 'option-chain', label: 'Option Chain', icon: Search },
        { id: 'alerts', label: 'Alerts', icon: Bell },
        { id: 'logs', label: 'Logs', icon: Activity }
    ] as const;
    const [status, setStatus] = useState<string>('IDLE');
    const [reEntryState, setReEntryState] = useState<any>(null);
    const [engineActivity, setEngineActivity] = useState<string>('Initializing...');
    const [nextAction, setNextAction] = useState<string>('Waiting for data...');
    const [isPaused, setIsPaused] = useState(false);
    const [manualExpiriesText, setManualExpiriesText] = useState('');
    const [telegramTestStatus, setTelegramTestStatus] = useState<{ type: 'idle' | 'loading' | 'success' | 'error'; message: string }>({ type: 'idle', message: '' });
    // const [niftyData, setNiftyData] = useState<{ price: number, change: number, changePercent: number, prevClose?: number } | null>(null);
    const [clientName, setClientName] = useState('Trade User');
    const [clientDetails, setClientDetails] = useState<any>(null);
    const [userDetails, setUserDetails] = useState<any>(null);
    const [margins, setMargins] = useState<any>(null);
    const [showClientModal, setShowClientModal] = useState(false);
    const [socketStatus, setSocketStatus] = useState<SocketStatus>({ connected: false, subscribedCount: 0 });

    // Keep the UI's position-based PnL rules aligned with the engine.
    const realTimePnL = useMemo(() => {
        if (!testStrikes || testStrikes.length === 0) return pnl;
        return testStrikes.reduce((acc, leg) => acc + calculateLegPnL(leg), 0);
    }, [testStrikes, pnl]);
    const niftyOptionsCurrentPnl = ['ACTIVE', 'ENTRY_DONE'].includes(status) ? realTimePnL : 0;

    useEffect(() => {
        socketService.connect();
        const unmountStatus = socketService.onStatusUpdate((status) => {
            setSocketStatus(status);
        });

        const fetchData = async () => {
            try {
                // 1. Fetch Initial State
                const d = await strategyApi.getState();
                if (d) {
                    if (d.selectedStrikes) {
                        console.log('[Dashboard] Received positions:', d.selectedStrikes.length, d.selectedStrikes.map((s: any) => s.token));
                        setTestStrikes(d.selectedStrikes);
                    }
                    setPnl(d.pnl || 0);
                    setPeakProfit(d.peakProfit || 0);
                    setPeakLoss(d.peakLoss || 0);
                    setRequiredMargin(d.requiredMargin || 0);
                    setAvailableMargin(d.availableMargin || 0);
                    setSettings({
                        entryTime: d.entryTime || '12:59',
                        exitTime: d.exitTime || '15:15',
                        reEntryCutoffTime: d.reEntryCutoffTime || '13:45',
                        targetPnl: d.targetPnl || 2100,
                        stopLossPnl: d.stopLossPnl || -1500,
                        telegramToken: d.telegramToken || '',
                        telegramChatId: d.telegramChatId || '',
                        isVirtual: d.isVirtual !== undefined ? d.isVirtual : true
                    });
                    setStatus(d.status || (d.isActive ? 'ACTIVE' : 'IDLE'));
                    setEngineActivity(d.engineActivity || 'Engine Ready');
                    setNextAction(d.nextAction || 'Pending');
                    setIsPaused(d.isPaused || false);
                    if (d.isActive) setExpiryApproved(true);
                }

                // 2. Fetch Expiries
                const expiryRes = await strategyApi.getExpiries();
                if (expiryRes.status === 'success' && expiryRes.data) {
                    setExpiries(expiryRes.data);
                    if (expiryRes.data.length > 0) {
                        setCurrentWeekExpiry(expiryRes.data[0]);
                        setNextWeekExpiry(expiryRes.data[1] || 'N/A');
                        setSelectedExpiry(expiryRes.data[0]);

                        // Check if today is expiry day
                        try {
                            const today = new Date();
                            const expiryDate = parseExpiryDate(expiryRes.data[0]);
                            setIsExpiryDay(today.toDateString() === expiryDate.toDateString());
                        } catch (err) {
                            console.error('Failed to parse expiry date:', err);
                        }
                    }
                }

                // 3. Fetch Historical Logs
                // const logsRes = await strategyApi.getLogs();
                // if (logsRes) {
                //     setLogs(logsRes.map((l: any) => ({ time: l.time, msg: l.msg })));
                // }

                const logsRes = await strategyApi.getLogs();
                if (logsRes) {
                    setLogs(
                        logsRes.map((l: any) => ({
                            time: new Date(l.created_at).toLocaleString('en-GB', {
                                timeZone: 'Asia/Kolkata',
                                day: '2-digit',
                                month: '2-digit',
                                year: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit',
                                second: '2-digit',
                                hour12: false
                            }),
                            msg: l.msg
                        }))
                    );
                }

                // 4. Fetch NIFTY Spot - Moved to IndicesWidget
                /*
                try {
                    const niftyRes = await strategyApi.getNiftySpot();
                    if (niftyRes.status === 'success' && niftyRes.data) {
                        setNiftyData(niftyRes.data);
                        // Subscribe to NIFTY token (26000)
                        socketService.subscribe(['26000']);
                    }
                } catch (err) {
                    console.error('Failed to fetch NIFTY spot:', err);
                }
                */

                // Fetch Account & Client Info
                try {
                    const [cRes, uRes, mRes] = await Promise.all([
                        authApi.getClient(),
                        authApi.getUser(),
                        authApi.getMargins()
                    ]);

                    if (cRes.status === 'success' && cRes.data) {
                        setClientName(cRes.data.cliname || cRes.data.uname || cRes.data.mname || 'Trade User');
                        setClientDetails(cRes.data);
                    }
                    if (uRes.status === 'success' && uRes.data) {
                        setUserDetails(uRes.data);
                    }
                    if (mRes.status === 'success' && mRes.data) {
                        setMargins(mRes.data);
                    }
                } catch (err) {
                    console.error('Failed to fetch account info:', err);
                }

                // 5. Fetch Orders
                try {
                    const ordersRes = await strategyApi.getOrders();
                    if (ordersRes.status === 'success') {
                        setOrders(ordersRes.data);
                    }
                } catch (err) {
                    console.error('Failed to fetch orders:', err);
                }

                // 6. Fetch Alerts
                try {
                    const alertsRes = await strategyApi.getAlerts();
                    if (alertsRes.status === 'success') {
                        setAlerts(alertsRes.data);
                    }
                } catch (err) {
                    console.error('Failed to fetch alerts:', err);
                }

            } catch (err) {
                console.error('Failed to fetch data:', err);
            }
        };
        fetchData();

        let receivedNiftyWeeklyUpdate = false;
        const handleNiftyWeeklyState = (data: any) => {
            receivedNiftyWeeklyUpdate = true;
            const run = data?.activeRun;
            const hasActiveRun = run && ['ENTERING', 'ACTIVE', 'EXITING'].includes(data.status);
            setNiftyFuturesPnl(hasActiveRun
                ? toPnlNumber(run.realizedPnl) + toPnlNumber(run.unrealizedPnl)
                : 0);
        };
        const handleNiftyWeeklyPrice = (data: any) => {
            receivedNiftyWeeklyUpdate = true;
            setNiftyFuturesPnl(toPnlNumber(data?.realizedPnl) + toPnlNumber(data?.unrealizedPnl));
        };
        let receivedCrudeUpdate = false;
        const handleCrudeState = (data: any) => {
            receivedCrudeUpdate = true;
            setCrudePnl(toPnlNumber(data?.day?.realizedPnl) + toPnlNumber(data?.day?.unrealizedPnl));
        };
        let receivedCrudeOptionsUpdate = false;
        const handleCrudeOptionsState = (data: CrudeOptionsPnlState) => {
            receivedCrudeOptionsUpdate = true;
            setCrudeOptionsPnl(getCrudeOptionsCurrentPnl(data));
        };

        socketService.on('nifty_weekly_state', handleNiftyWeeklyState);
        socketService.on('nifty_weekly_price', handleNiftyWeeklyPrice);
        socketService.on('crude_breakout_state', handleCrudeState);
        socketService.on('crude_options_breakout_state', handleCrudeOptionsState);

        niftyWeeklyApi.getState()
            .then((data: any) => {
                if (!receivedNiftyWeeklyUpdate) handleNiftyWeeklyState(data);
            })
            .catch(error => console.error('Failed to fetch NIFTY futures P&L state:', error));
        crudeBreakoutApi.getState()
            .then((data: any) => {
                if (!receivedCrudeUpdate) handleCrudeState(data);
            })
            .catch(error => console.error('Failed to fetch Crude P&L state:', error));
        crudeOptionsBreakoutApi.getState()
            .then((data: CrudeOptionsPnlState) => {
                if (!receivedCrudeOptionsUpdate) handleCrudeOptionsState(data);
            })
            .catch(error => console.error('Failed to fetch Crude Options P&L state:', error));

        socketService.on('price_update', (data: any) => {
            // Check for NIFTY update - Handled in IndicesWidget now
            if (data.token === '26000') return;

            //console.log('[Dashboard] Price Update:', data);
            // Update individual leg LTP in the table
            setTestStrikes(prev => prev.map(leg =>
                leg.token === data.token ? { ...leg, ltp: data.ltp } : leg
            ));

            // System updates PnL as well
            if (data.pnl !== undefined) {
                setPnl(data.pnl);
                if (data.peakProfit !== undefined) setPeakProfit(data.peakProfit);
                if (data.peakLoss !== undefined) setPeakLoss(data.peakLoss);
            }
        });
        socketService.on('system_log', (data: any) => {
            setLogs(prev => [{ time: data.time, msg: data.msg }, ...prev].slice(0, 75));
        });

        // Real-time alerts listener
        socketService.on('new_alert', (data: any) => {
            setAlerts(prev => [data, ...prev].slice(0, 50));
        });

        // Real-time orders listener
        socketService.on('new_order', (data: any) => {
            setOrders(prev => [data, ...prev].slice(0, 100));
        });

        // Real-time positions listener
        socketService.on('positions_updated', (data: any) => {
            if (Array.isArray(data)) {
                setTestStrikes(data);
            }
        });

        // Real-time engine state listener
        socketService.on('state_updated', (data: any) => {
            if (data.status) setStatus(data.status);
            if (data.engineActivity) setEngineActivity(data.engineActivity);
            if (data.nextAction) setNextAction(data.nextAction);
            if (data.isPaused !== undefined) setIsPaused(data.isPaused);
        });

        socketService.on('strategy_exit', (data: any) => {
            addLog(`Strategy Exit: ${data.reason}`);
            setTestStrikes([]);
            setPnl(0);
        });

        socketService.on('strategy_state', (data: any) => {
            if (data.status) setStatus(data.status);
            if (data.engineActivity) setEngineActivity(data.engineActivity);
            if (data.nextAction) setNextAction(data.nextAction);
            if (data.pnl !== undefined) setPnl(data.pnl);
            if (data.peakProfit !== undefined) setPeakProfit(data.peakProfit);
            if (data.peakLoss !== undefined) setPeakLoss(data.peakLoss);
            if (data.requiredMargin !== undefined) setRequiredMargin(data.requiredMargin);
            if (data.availableMargin !== undefined) setAvailableMargin(data.availableMargin);
            if (data.isPaused !== undefined) setIsPaused(data.isPaused);
            if (data.reEntry) setReEntryState(data.reEntry);
        });

        return () => {
            unmountStatus();
            socketService.off('nifty_weekly_state', handleNiftyWeeklyState);
            socketService.off('nifty_weekly_price', handleNiftyWeeklyPrice);
            socketService.off('crude_breakout_state', handleCrudeState);
            socketService.off('crude_options_breakout_state', handleCrudeOptionsState);
            // Cleanup socket listeners if needed
            socketService.off('system_log');
            socketService.off('strategy_state');
        };
    }, []);

    // Fetch daily P&L data when pnl tab is active or date filter changes
    useEffect(() => {
        const fetchIntradayPnl = async () => {
            try {
                const response = await strategyApi.getIntradayPnl();
                if (response.status === 'success') {
                    setIntradayPnl(response.data);
                }
            } catch (err) {
                console.error('Failed to fetch intraday PnL', err);
            }
        };

        fetchIntradayPnl();
        const interval = setInterval(fetchIntradayPnl, 60000);
        return () => clearInterval(interval);
    }, []);

    // Fetch daily P&L data when pnl tab is active or date filter changes
    useEffect(() => {
        if (activeTab === 'pnl') {
            const fetchDailyPnL = async () => {
                try {
                    const API_URL = import.meta.env.VITE_API_BASE_URL || 'https://algotradesservice.onrender.com/api';

                    // Fetch daily P&L and trade history (with position_history_log) in parallel
                    const [dailyRes, historyRes] = await Promise.all([
                        fetch(`${API_URL}/analytics/daily-pnl?startDate=${startDate}&endDate=${endDate}&strategy=NIFTY_OPTIONS`),
                        fetch(`${API_URL}/analytics/trade-history?startDate=${startDate}&endDate=${endDate}&strategy=NIFTY_OPTIONS`)
                    ]);

                    const [dailyData, historyData] = await Promise.all([
                        dailyRes.json(),
                        historyRes.json()
                    ]);

                    if (dailyData.status === 'success') {
                        setDailyPnL(dailyData.data || []);
                        const totalPnl = (dailyData.data || []).reduce((sum: number, day: any) => sum + (day.pnl || 0), 0);
                        console.log('💰 Total P&L for date range:', totalPnl);

                        // Calculate real charges from position_history_log
                        let totalCharges = 0;
                        if (historyData.status === 'success' && historyData.data?.length > 0) {
                            const tradesWithPositions = (historyData.data as any[]).filter(
                                (t: any) => t.position_history_log?.length > 0
                            );
                            if (tradesWithPositions.length > 0) {
                                const breakdowns = tradesWithPositions.map((t: any) =>
                                    calculateChargesForTrade(t.position_history_log)
                                );
                                const aggregated = aggregateCharges(breakdowns);
                                totalCharges = aggregated.total;
                                console.log('📊 Total charges calculated:', totalCharges, 'across', tradesWithPositions.length, 'trades');
                            }
                        }

                        setPnlSummary({
                            totalPnl,
                            charges: totalCharges,
                            credits: 0,
                            netPnl: totalPnl - totalCharges
                        });
                    }
                } catch (err) {
                    console.error('Failed to fetch daily P&L:', err);
                }
            };
            fetchDailyPnL();
        }
    }, [activeTab, startDate, endDate]);

    // Handle calendar date click to show position details
    const handleDateClick = async (date: string, tradeIds: string[], pnl: number) => {
        console.log('📅 Date clicked:', date, 'Trade IDs:', tradeIds, 'P&L:', pnl);
        try {
            if (tradeIds.length > 0) {
                console.log('✅ Opening modal with trade IDs:', tradeIds);
                setSelectedDate(date);
                setSelectedTradeIds(tradeIds);
                setSelectedPnL(pnl);
                setShowPositionModal(true);
            } else {
                console.warn('⚠️ No trade IDs provided');
            }
        } catch (err) {
            console.error('❌ Failed to fetch positions:', err);
        }
    };

    const handleLogout = () => {
        onLogout();
    };

    useEffect(() => {
        const fetchExpiries = async () => {
            try {
                const res = await strategyApi.getExpiries();
                if (res.status === 'success' && res.data.length > 0) {
                    setExpiries(res.data);
                    setSelectedExpiry(res.data[0]);
                }
            } catch (err) {
                console.error('Failed to fetch expiries:', err);
            }
        };
        fetchExpiries();
    }, []);

    const addLog = (msg: string) => {
        const time = new Date().toLocaleTimeString('en-GB', { hour12: false }).split(' ')[0];
        setLogs(prev => [{ time, msg }, ...prev].slice(0, 75));
    };

    // Helper: Parse expiry date string (e.g., "09-JAN-2026") to Date
    const parseExpiryDate = (dateStr: string): Date => {
        const months: { [key: string]: number } = {
            'JAN': 0, 'FEB': 1, 'MAR': 2, 'APR': 3, 'MAY': 4, 'JUN': 5,
            'JUL': 6, 'AUG': 7, 'SEP': 8, 'OCT': 9, 'NOV': 10, 'DEC': 11
        };
        const parts = dateStr.split('-');
        const day = parseInt(parts[0]);
        const month = months[parts[1]];
        const year = parseInt(parts[2]);
        return new Date(year, month, day);
    };

    const handleTestStrategy = async () => {
        if (!expiryApproved) {
            addLog('Please approve the selected expiry first.');
            return;
        }
        setTesting(true);
        addLog(`Manual strike selection triggered for expiry: ${selectedExpiry}...`);
        try {
            const res = await strategyApi.testSelection(selectedExpiry);
            if (res.status === 'success') {
                setTestStrikes(res.data);
                addLog(`Success: Found ${res.data.length} potential strikes for ${selectedExpiry}.`);
            }
        } catch (err: any) {
            addLog(`Error: ${err.message || 'Failed to select strikes'}`);
        } finally {
            setTesting(false);
        }
    };

    const handleSaveSettings = async () => {
        try {
            await strategyApi.updateSettings(settings);

            // Save manual expiries if provided
            if (manualExpiriesText.trim()) {
                try {
                    const parsed = JSON.parse(manualExpiriesText);

                    // Check if it's NSE format with expiryDates field
                    let expiries: string[];
                    if (parsed.expiryDates && Array.isArray(parsed.expiryDates)) {
                        // NSE format: {"expiryDates": ["13-Jan-2026", ...]}
                        expiries = parsed.expiryDates.map((date: string) => date.toUpperCase());
                    } else if (Array.isArray(parsed)) {
                        // Direct array format: ["13-JAN-2026", ...]
                        expiries = parsed.map((date: string) => date.toUpperCase());
                    } else {
                        addLog('Error: Invalid format. Use NSE JSON or array of dates');
                        return;
                    }

                    await strategyApi.saveManualExpiries(expiries);
                    addLog(`✅ Manual expiries saved: ${expiries.length} dates`);
                } catch (err) {
                    addLog('❌ Error: Invalid JSON format for manual expiries');
                }
            }

            addLog('Settings saved successfully.');
            setShowSettings(false);
        } catch (err: any) {
            addLog(`Error saving settings: ${err.message}`);
        }
    };

    const handleTestTelegram = async () => {
        if (!settings.telegramToken.trim() || !settings.telegramChatId.trim()) {
            setTelegramTestStatus({ type: 'error', message: 'Please enter both Token and Chat ID first.' });
            return;
        }
        setTelegramTestStatus({ type: 'loading', message: 'Sending test message...' });
        try {
            const res = await strategyApi.testTelegram(settings.telegramToken.trim(), settings.telegramChatId.trim());
            if (res.status === 'success') {
                setTelegramTestStatus({ type: 'success', message: res.message || 'Test message sent! Check your Telegram.' });
            } else {
                setTelegramTestStatus({ type: 'error', message: res.message || 'Failed to send test message.' });
            }
        } catch (err: any) {
            const msg = err?.response?.data?.message || err.message || 'Failed to send test message.';
            setTelegramTestStatus({ type: 'error', message: msg });
        }
        setTimeout(() => setTelegramTestStatus({ type: 'idle', message: '' }), 5000);
    };

    const handleExecuteOrders = async () => {
        setTesting(true);
        addLog('Executing orders in sequence (Longs -> Shorts)...');
        try {
            const res = await strategyApi.placeOrder();
            if (res.status === 'success') {
                addLog('Success: All legs executing virtually.');
                // Refresh state to show positions
                const state = await strategyApi.getState();
                if (state && state.selectedStrikes) {
                    setTestStrikes(state.selectedStrikes);
                    addLog('System monitoring active.');
                }
            }
        } catch (err: any) {
            addLog(`Execution Error: ${err.message || 'Failed to place orders'}`);
        } finally {
            setTesting(false);
        }
    };

    return (
        <div className="min-h-screen bg-background text-foreground flex flex-col pl-0 lg:pl-16 font-sans transition-colors duration-300">
            <aside aria-label="Primary navigation" className="fixed inset-y-0 left-0 z-[60] hidden w-16 flex-col items-center gap-2 border-r border-border bg-card py-3 lg:flex">
                <button
                    type="button"
                    onClick={() => handleInstrumentChange('NIFTY')}
                    aria-label="NIFTY Options workspace"
                    aria-current={selectedInstrument === 'NIFTY' ? 'page' : undefined}
                    title="NIFTY Options (NO)"
                    className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${selectedInstrument === 'NIFTY'
                        ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/20'
                        : 'text-slate-500 hover:bg-slate-100 hover:text-foreground dark:hover:bg-slate-800'
                        }`}
                >
                    <span aria-hidden="true" className="text-[11px] font-black tracking-tight">NO</span>
                </button>
                <button
                    type="button"
                    onClick={() => handleInstrumentChange('NIFTY_FUTURES')}
                    aria-label="NIFTY Futures workspace"
                    aria-current={selectedInstrument === 'NIFTY_FUTURES' ? 'page' : undefined}
                    title="NIFTY Futures (NF)"
                    className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${selectedInstrument === 'NIFTY_FUTURES'
                        ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/20'
                        : 'text-slate-500 hover:bg-slate-100 hover:text-foreground dark:hover:bg-slate-800'
                        }`}
                >
                    <span aria-hidden="true" className="text-[11px] font-black tracking-tight">NF</span>
                </button>
                <button
                    type="button"
                    onClick={() => handleInstrumentChange('NIFTY_IRON_CONDOR')}
                    aria-label="NIFTY Iron Condor workspace"
                    aria-current={selectedInstrument === 'NIFTY_IRON_CONDOR' ? 'page' : undefined}
                    title="NIFTY Iron Condor (IC)"
                    className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${selectedInstrument === 'NIFTY_IRON_CONDOR'
                        ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/20'
                        : 'text-slate-500 hover:bg-slate-100 hover:text-foreground dark:hover:bg-slate-800'
                        }`}
                >
                    <span aria-hidden="true" className="text-[11px] font-black tracking-tight">IC</span>
                </button>
                <button
                    type="button"
                    onClick={() => handleInstrumentChange('CRUDE_BREAKOUT')}
                    aria-label="Crude Futures workspace"
                    aria-current={selectedInstrument === 'CRUDE_BREAKOUT' ? 'page' : undefined}
                    title="Crude Futures (CF)"
                    className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${selectedInstrument === 'CRUDE_BREAKOUT'
                        ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/20'
                        : 'text-slate-500 hover:bg-slate-100 hover:text-foreground dark:hover:bg-slate-800'
                        }`}
                >
                    <span aria-hidden="true" className="text-[11px] font-black tracking-tight">CF</span>
                </button>
                <button
                    type="button"
                    onClick={() => handleInstrumentChange('CRUDE_OPTIONS')}
                    aria-label="Crude Options workspace"
                    aria-current={selectedInstrument === 'CRUDE_OPTIONS' ? 'page' : undefined}
                    title="Crude Options (CO)"
                    className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${selectedInstrument === 'CRUDE_OPTIONS'
                        ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/20'
                        : 'text-slate-500 hover:bg-slate-100 hover:text-foreground dark:hover:bg-slate-800'
                        }`}
                >
                    <span aria-hidden="true" className="text-[11px] font-black tracking-tight">CO</span>
                </button>
                <button
                    type="button"
                    onClick={() => {
                        setActiveTab('all-pnl');
                        setShowMobileNav(false);
                    }}
                    aria-label="All strategies P&L analytics"
                    aria-current={activeTab === 'all-pnl' ? 'page' : undefined}
                    title="All strategies P&L"
                    className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${activeTab === 'all-pnl'
                        ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/20'
                        : 'text-slate-500 hover:bg-slate-100 hover:text-foreground dark:hover:bg-slate-800'
                        }`}
                >
                    <Layers3 className="h-5 w-5" />
                </button>
                <button
                    type="button"
                    onClick={() => setShowWorkspacePreferences(true)}
                    aria-label="Workspace preference"
                    aria-expanded={showWorkspacePreferences}
                    title="Preference"
                    className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${showWorkspacePreferences
                        ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/20'
                        : 'text-slate-500 hover:bg-slate-100 hover:text-foreground dark:hover:bg-slate-800'
                        }`}
                >
                    <Settings className="h-5 w-5" />
                </button>
                <button
                style={{ display: 'none'}}
                    type="button"
                    onClick={handleLogout}
                    aria-label="Logout"
                    title="Logout"
                    className="flex h-10 w-10 items-center justify-center rounded-xl text-slate-500 transition-colors hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/30 dark:hover:text-rose-400"
                >
                    <LogOut className="h-5 w-5" />
                </button>
            </aside>
            {/* Minimalist Top Navigation */}
            <nav className="sticky top-0 z-50 bg-card/80 backdrop-blur-md border-b border-border transition-colors duration-300">
                <div className="max-w-[1800px] mx-auto px-3 sm:px-6 min-h-16 py-2 sm:py-0 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 xl:gap-8 min-w-0">
                        <div className="flex items-center gap-2.5">
                            <div className="p-1 bg-card border border-border rounded-lg shadow-sm overflow-hidden transition-colors">
                                <img src="/logo.png" alt="Logo" className="w-7 h-7 object-contain" />
                            </div>
                            <span className="hidden sm:inline text-lg font-bold tracking-tight text-foreground">
                                AlgoTrades
                            </span>
                        </div>

                        {/* Global Status Badge */}
                        {selectedInstrument === 'NIFTY' && <div className={`hidden xl:flex items-center gap-2 px-3 py-1.5 rounded-full border text-[10px] font-black tracking-widest transition-all duration-300 ${status === 'ACTIVE' ? 'bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-600 dark:text-emerald-400 shadow-sm' :
                            status === 'ENTRY_DONE' ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-400' :
                                status === 'EXIT_DONE' ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-400' :
                                    status === 'FORCE_EXITED' ? 'bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-400' :
                                        'bg-slate-50 dark:bg-slate-800/50 border-border text-slate-600 dark:text-slate-400'
                            }`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${status === 'ACTIVE' ? 'bg-emerald-500' : 'bg-slate-400'}`} />
                            {status.replace(/_/g, ' ')}
                        </div>}
                    </div>
                    <div className="hidden 2xl:flex items-center gap-2" aria-label="Current strategy P&L">
                        <HeaderPnlBadge label="NIFTY Options" value={niftyOptionsCurrentPnl} />
                        <HeaderPnlBadge label="NIFTY Futures" value={niftyFuturesPnl} />
                        <HeaderPnlBadge label="Crude Futures" value={crudePnl} />
                        <HeaderPnlBadge label="Crude Options" value={crudeOptionsPnl} />
                    </div>
                    <div className="flex items-center gap-1 sm:gap-2 xl:gap-6">
                        {selectedInstrument === 'NIFTY' && (
                            <div className="hidden xl:flex items-center gap-4">
                            {/* Control Center */}
                            <div className="flex items-center gap-2 bg-background/50 p-1 rounded-lg border border-border transition-colors">
                                {/* Pause/Resume */}
                                <button
                                    onClick={async () => {
                                        try {
                                            if (isPaused) {
                                                await strategyApi.resume();
                                                addLog('▶️ Sent RESUME command.');
                                                setIsPaused(false);
                                            } else {
                                                await strategyApi.pause();
                                                addLog('⏸️ Sent PAUSE command.');
                                                setIsPaused(true);
                                            }
                                        } catch (e: any) { addLog(`Error: ${e.message}`); }
                                    }}
                                    className={`flex items-center gap-2 px-3 py-1.5 rounded-md text-[10px] font-bold transition-all ${isPaused
                                        ? 'bg-amber-100 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400 border border-amber-200 dark:border-amber-800 shadow-sm'
                                        : 'bg-card text-slate-600 dark:text-slate-400 border border-border hover:bg-slate-50 dark:hover:bg-slate-800'
                                        }`}
                                >
                                    {isPaused ? <Play className="w-3.5 h-3.5 fill-current" /> : <Pause className="w-3.5 h-3.5" />}
                                    {isPaused ? 'RESUME' : 'PAUSE'}
                                </button>

                                {/* Kill Switch */}
                                <button
                                    onClick={async () => {
                                        if (!confirm('🛑 FORCE EXIT all positions?')) return;
                                        try {
                                            await strategyApi.manualExit();
                                            setIsPaused(true);
                                            setStatus('FORCE_EXITED');
                                            addLog('✅ Kill Switch Executed.');
                                        } catch (e: any) { addLog(`❌ failed: ${e.message}`); }
                                    }}
                                    className="flex items-center gap-2 px-3 py-1.5 rounded-md bg-rose-50 dark:bg-rose-900/20 text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-800 hover:bg-rose-100 dark:hover:bg-rose-900/30 transition-all text-[10px] font-bold"
                                >
                                    <Octagon className="w-3.5 h-3.5" />
                                    KILL SWITCH
                                </button>

                                {/* Reset Engine - Only show when manual reset required */}
                                {status === 'FORCE_EXITED' && nextAction === 'Manual Reset Required' && (
                                    <button
                                        onClick={async () => {
                                            if (!confirm('🔄 Reset engine to IDLE state?\n\nThis will clear the FORCE_EXITED status and allow the strategy to resume normal operation.')) return;
                                            try {
                                                await strategyApi.resetEngine();
                                                addLog('✅ Engine reset successfully');
                                                // Refresh state
                                                const d = await strategyApi.getState();
                                                if (d) {
                                                    setStatus(d.status || 'IDLE');
                                                    setEngineActivity(d.engineActivity || 'Engine Ready');
                                                    setNextAction(d.nextAction || 'Pending');
                                                    setIsPaused(d.isPaused || false);
                                                }
                                            } catch (e: any) {
                                                addLog(`❌ Reset failed: ${e.message}`);
                                            }
                                        }}
                                        className="flex items-center gap-2 px-3 py-1.5 rounded-md bg-blue-50 text-blue-600 border border-blue-200 hover:bg-blue-100 transition-all text-[10px] font-bold"
                                    >
                                        <RotateCcw className="w-3.5 h-3.5" />
                                        RESET ENGINE
                                    </button>
                                )}
                            </div>

                            {/* Navigation Tabs */}
                            <div className="flex items-center gap-1 bg-background dark:bg-slate-900/50 p-1.5 rounded-xl border border-border mt-1 shadow-inner">
                                {dashboardTabs.map((tab) => (
                                    <button
                                        key={tab.id}
                                        onClick={() => setActiveTab(tab.id)}
                                        className={`px-4 py-2 rounded-lg text-[10px] font-black transition-all duration-300 tracking-wider uppercase ${activeTab === tab.id
                                            ? 'bg-blue-600 text-white shadow-lg border-blue-500 scale-[1.02]'
                                            : 'text-slate-500 dark:text-slate-500 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-200/50 dark:hover:bg-slate-800/50'
                                            }`}
                                    >
                                        <div className="flex items-center gap-1.5">
                                            {tab.icon && <tab.icon className="w-3 h-3" />}
                                            {tab.label}
                                        </div>
                                    </button>
                                ))}
                            </div>

                            <div className="w-px h-6 bg-border" />
                            </div>
                        )}

                        <div className="flex items-center gap-1 sm:gap-2">
                            <button
                                type="button"
                                onClick={() => setShowMobileNav(open => !open)}
                                aria-label={showMobileNav ? 'Close navigation menu' : 'Open navigation menu'}
                                aria-expanded={showMobileNav}
                                aria-controls="mobile-strategy-navigation"
                                className="xl:hidden p-2 rounded-lg border border-border bg-card text-slate-600 dark:text-slate-300"
                            >
                                {showMobileNav ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
                            </button>
                                <button
                                    onClick={toggleTheme}
                                    className="p-1.5 sm:p-2 rounded-lg border bg-card border-border text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all"
                                    title={theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode'}
                                >
                                    {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
                                </button>
                                <button
                                    onClick={() => setShowClientModal(true)}
                                    className="p-1.5 sm:p-2 rounded-lg border bg-card border-border text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all"
                                    title="Account Details"
                                >
                                    <Shield className="w-4 h-4" />
                                </button>
                                {selectedInstrument === 'NIFTY' && (
                                    <button
                                        onClick={() => setShowSettings(!showSettings)}
                                        className={`p-1.5 sm:p-2 rounded-lg border transition-all ${showSettings
                                            ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800 text-blue-600 dark:text-blue-400'
                                            : 'bg-card border-border text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                                            }`}
                                    >
                                        <Settings className="w-4 h-4" />
                                    </button>
                                )}
                                <button
                                    onClick={onShowApiDocs}
                                    className="p-1.5 sm:p-2 rounded-lg border bg-card border-border text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all"
                                    title="API Documentation"
                                >
                                    <Book className="w-4 h-4" />
                                </button>
                        </div>
                    </div>
                </div>
                {showMobileNav && (
                    <div id="mobile-strategy-navigation" className="xl:hidden absolute left-3 right-3 top-full mt-2 rounded-xl border border-border bg-card p-2 shadow-xl">
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:hidden">
                            <button
                                type="button"
                                onClick={() => handleInstrumentChange('NIFTY')}
                                aria-current={selectedInstrument === 'NIFTY' ? 'page' : undefined}
                                className={`flex flex-col items-center gap-1 rounded-lg px-2 py-3 text-xs font-bold ${selectedInstrument === 'NIFTY' ? 'bg-blue-600 text-white' : 'bg-background text-slate-600 dark:text-slate-300'}`}
                            >
                                <BarChart3 className="h-4 w-4" />NIFTY Options
                            </button>
                            <button
                                type="button"
                                onClick={() => handleInstrumentChange('NIFTY_FUTURES')}
                                aria-current={selectedInstrument === 'NIFTY_FUTURES' ? 'page' : undefined}
                                className={`flex flex-col items-center gap-1 rounded-lg px-2 py-3 text-xs font-bold ${selectedInstrument === 'NIFTY_FUTURES' ? 'bg-blue-600 text-white' : 'bg-background text-slate-600 dark:text-slate-300'}`}
                            >
                                <Activity className="h-4 w-4" />NIFTY Futures
                            </button>
                            <button
                                type="button"
                                onClick={() => handleInstrumentChange('NIFTY_IRON_CONDOR')}
                                aria-current={selectedInstrument === 'NIFTY_IRON_CONDOR' ? 'page' : undefined}
                                className={`flex flex-col items-center gap-1 rounded-lg px-2 py-3 text-xs font-bold ${selectedInstrument === 'NIFTY_IRON_CONDOR' ? 'bg-blue-600 text-white' : 'bg-background text-slate-600 dark:text-slate-300'}`}
                            >
                                <Shield className="h-4 w-4" />Iron Condor
                            </button>
                            <button
                                type="button"
                                onClick={() => handleInstrumentChange('CRUDE_BREAKOUT')}
                                aria-current={selectedInstrument === 'CRUDE_BREAKOUT' ? 'page' : undefined}
                                className={`flex flex-col items-center gap-1 rounded-lg px-2 py-3 text-xs font-bold ${selectedInstrument === 'CRUDE_BREAKOUT' ? 'bg-blue-600 text-white' : 'bg-background text-slate-600 dark:text-slate-300'}`}
                            >
                                <Droplet className="h-4 w-4" />Crude Futures
                            </button>
                            <button
                                type="button"
                                onClick={() => handleInstrumentChange('CRUDE_OPTIONS')}
                                aria-current={selectedInstrument === 'CRUDE_OPTIONS' ? 'page' : undefined}
                                className={`flex flex-col items-center gap-1 rounded-lg px-2 py-3 text-xs font-bold ${selectedInstrument === 'CRUDE_OPTIONS' ? 'bg-blue-600 text-white' : 'bg-background text-slate-600 dark:text-slate-300'}`}
                            >
                                <Activity className="h-4 w-4" />Crude Options
                            </button>
                        </div>
                        <div className="mt-2 grid grid-cols-2 gap-2 lg:hidden">
                            <button
                                type="button"
                                onClick={() => {
                                    setShowWorkspacePreferences(true);
                                    setShowMobileNav(false);
                                }}
                                className="flex items-center justify-center gap-2 rounded-lg bg-background px-3 py-3 text-xs font-bold text-slate-600 dark:text-slate-300"
                            >
                                <Settings className="h-4 w-4" />Preference
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    setShowMobileNav(false);
                                    handleLogout();
                                }}
                                className="flex items-center justify-center gap-2 rounded-lg bg-background px-3 py-3 text-xs font-bold text-slate-600 hover:text-rose-600 dark:text-slate-300"
                            >
                                <LogOut className="h-4 w-4" />Logout
                            </button>
                        </div>
                        <button
                            type="button"
                            onClick={() => {
                                setActiveTab('all-pnl');
                                setShowMobileNav(false);
                            }}
                            aria-current={activeTab === 'all-pnl' ? 'page' : undefined}
                            className={`mt-2 flex w-full items-center justify-center gap-2 rounded-lg px-3 py-3 text-xs font-bold ${activeTab === 'all-pnl' ? 'bg-blue-600 text-white' : 'bg-background text-slate-600 dark:text-slate-300'}`}
                        >
                            <Layers3 className="h-4 w-4" />All Strategies P&amp;L
                        </button>
                        {selectedInstrument === 'NIFTY' && (
                            <div className="mt-2 grid grid-cols-2 gap-2">
                                {dashboardTabs.map((tab) => (
                                    <button
                                        key={tab.id}
                                        type="button"
                                        onClick={() => {
                                            setActiveTab(tab.id);
                                            setShowMobileNav(false);
                                        }}
                                        aria-current={activeTab === tab.id ? 'page' : undefined}
                                        className={`flex items-center gap-2 rounded-lg px-3 py-3 text-left text-xs font-bold transition-colors ${activeTab === tab.id
                                            ? 'bg-blue-600 text-white'
                                            : 'bg-background text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                                            }`}
                                    >
                                        <tab.icon className="h-4 w-4 shrink-0" />
                                        {tab.label}
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </nav >

            {/* Settings Overlay */}
            {selectedInstrument === 'NIFTY' && showSettings && (
                <div className="fixed inset-0 z-[100] flex items-center justify-center p-6 bg-slate-900/40 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-card border border-border w-full max-w-md rounded-2xl shadow-2xl p-8 space-y-8 animate-in zoom-in-95 duration-200 max-h-[85vh] overflow-y-auto transition-colors">
                        <div className="flex items-center justify-between">
                            <h2 className="text-xl font-bold flex items-center gap-3 text-foreground">
                                <Settings className="text-blue-600" />
                                Strategy Settings
                            </h2>
                            <button onClick={() => setShowSettings(false)} className="text-slate-400 hover:text-foreground transition-colors">
                                <X className="w-6 h-6" />
                            </button>
                        </div>

                        <div className="space-y-6">
                            <div className="grid grid-cols-2 gap-4">
                                <div className="space-y-2">
                                    <label className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">Entry Time</label>
                                    <input
                                        type="time"
                                        value={settings.entryTime}
                                        onChange={e => setSettings({ ...settings, entryTime: e.target.value })}
                                        className="w-full bg-background dark:bg-slate-900/50 border border-border rounded-lg px-4 py-2.5 text-sm font-bold text-blue-600 dark:text-blue-400 outline-none focus:border-blue-500 transition-colors"
                                    />
                                </div>
                                <div className="space-y-2">
                                    <label className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">Exit Time</label>
                                    <input
                                        type="time"
                                        value={settings.exitTime}
                                        onChange={e => setSettings({ ...settings, exitTime: e.target.value })}
                                        className="w-full bg-background dark:bg-slate-900/50 border border-border rounded-lg px-4 py-2.5 text-sm font-bold text-blue-600 dark:text-blue-400 outline-none focus:border-blue-500 transition-colors"
                                    />
                                </div>
                            </div>

                            <div className="space-y-2">
                                <label className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">
                                    Re-Entry Cutoff Time
                                    <span className="ml-2 text-[9px] normal-case text-slate-400">(Positions closed before this time are eligible for re-entry)</span>
                                </label>
                                <input
                                    type="time"
                                    value={settings.reEntryCutoffTime || '13:45'}
                                    onChange={e => setSettings({ ...settings, reEntryCutoffTime: e.target.value })}
                                    className="w-full bg-background dark:bg-slate-900/50 border border-border rounded-lg px-4 py-2.5 text-sm font-bold text-purple-600 dark:text-purple-400 outline-none focus:border-purple-500 transition-colors"
                                />
                            </div>

                            <div className="space-y-2">
                                <label className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">Target Profit (₹)</label>
                                <input
                                    type="number"
                                    value={settings.targetPnl}
                                    onChange={e => setSettings({ ...settings, targetPnl: parseInt(e.target.value) })}
                                    className="w-full bg-background dark:bg-slate-900/50 border border-border rounded-lg px-4 py-2.5 text-sm font-bold text-emerald-600 dark:text-emerald-400 outline-none focus:border-emerald-500 transition-colors"
                                />
                            </div>

                            <div className="space-y-2">
                                <label className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">Stop Loss (₹)</label>
                                <input
                                    type="number"
                                    value={settings.stopLossPnl}
                                    onChange={e => setSettings({ ...settings, stopLossPnl: parseInt(e.target.value) })}
                                    className="w-full bg-background dark:bg-slate-900/50 border border-border rounded-lg px-4 py-2.5 text-sm font-bold text-rose-600 dark:text-rose-400 outline-none focus:border-rose-500 transition-colors"
                                />
                            </div>

                            <div className="h-px bg-border my-2" />

                            <div className="space-y-2">
                                <label className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">Trading Mode</label>
                                <div className="grid grid-cols-2 gap-3">
                                    <button
                                        onClick={() => setSettings({ ...settings, isVirtual: true })}
                                        className={`py-2.5 px-4 rounded-lg font-bold text-xs transition-all ${settings.isVirtual
                                            ? 'bg-blue-600 text-white shadow-md'
                                            : 'bg-background dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-border hover:bg-slate-50 dark:hover:bg-slate-700'
                                            }`}
                                    >
                                        🧪 Virtual
                                    </button>
                                    <button
                                        onClick={() => setSettings({ ...settings, isVirtual: false })}
                                        className={`py-2.5 px-4 rounded-lg font-bold text-xs transition-all ${!settings.isVirtual
                                            ? 'bg-rose-600 text-white shadow-md'
                                            : 'bg-background dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-border hover:bg-slate-50 dark:hover:bg-slate-700'
                                            }`}
                                    >
                                        💰 Live
                                    </button>
                                </div>
                            </div>

                            <div className="space-y-4">
                                <div className="space-y-2">
                                    <label className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">Telegram Bot Token</label>
                                    <input
                                        type="text"
                                        value={settings.telegramToken}
                                        onChange={e => { setSettings({ ...settings, telegramToken: e.target.value }); setTelegramTestStatus({ type: 'idle', message: '' }); }}
                                        placeholder="e.g. 123456:ABC-DEF..."
                                        className="w-full bg-background dark:bg-slate-900/50 border border-border rounded-lg px-4 py-2.5 text-xs font-mono text-slate-700 dark:text-slate-300 outline-none focus:border-blue-500 transition-colors"
                                    />
                                </div>
                                <div className="space-y-2">
                                    <label className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">Telegram Chat ID</label>
                                    <div className="flex gap-2">
                                        <input
                                            type="text"
                                            value={settings.telegramChatId}
                                            onChange={e => { setSettings({ ...settings, telegramChatId: e.target.value }); setTelegramTestStatus({ type: 'idle', message: '' }); }}
                                            placeholder="e.g. 5177480141"
                                            className="flex-1 bg-background dark:bg-slate-900/50 border border-border rounded-lg px-4 py-2.5 text-xs font-mono text-slate-700 dark:text-slate-300 outline-none focus:border-blue-500 transition-colors"
                                        />
                                        <button
                                            id="btn-test-telegram"
                                            onClick={handleTestTelegram}
                                            disabled={telegramTestStatus.type === 'loading'}
                                            className={`flex-shrink-0 px-4 py-2.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 border ${telegramTestStatus.type === 'success'
                                                ? 'bg-emerald-50 dark:bg-emerald-900/20 border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-400'
                                                : telegramTestStatus.type === 'error'
                                                    ? 'bg-rose-50 dark:bg-rose-900/20 border-rose-300 dark:border-rose-700 text-rose-700 dark:text-rose-400'
                                                    : telegramTestStatus.type === 'loading'
                                                        ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-300 dark:border-blue-700 text-blue-600 dark:text-blue-400 cursor-not-allowed opacity-80'
                                                        : 'bg-background dark:bg-slate-800 border-border text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-700 hover:border-blue-400 hover:text-blue-600'
                                                }`}
                                            title="Send a test Telegram message to verify credentials"
                                        >
                                            {telegramTestStatus.type === 'loading' ? (
                                                <>
                                                    <svg className="w-3 h-3 animate-spin" viewBox="0 0 24 24" fill="none">
                                                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                                                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                                                    </svg>
                                                    Testing…
                                                </>
                                            ) : telegramTestStatus.type === 'success' ? (
                                                <>✅ Sent!</>
                                            ) : telegramTestStatus.type === 'error' ? (
                                                <>❌ Failed</>
                                            ) : (
                                                <>📨 Test</>
                                            )}
                                        </button>
                                    </div>
                                    {telegramTestStatus.message && (
                                        <p className={`text-[10px] font-medium mt-1 px-1 ${telegramTestStatus.type === 'success' ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                                            }`}>
                                            {telegramTestStatus.message}
                                        </p>
                                    )}
                                </div>
                            </div>

                            <label className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider flex items-center gap-2">
                                📅 Manual Expiry Dates
                            </label>
                            <textarea
                                value={manualExpiriesText}
                                onChange={e => setManualExpiriesText(e.target.value)}
                                placeholder='{"expiryDates":["13-Jan-2026","20-Jan-2026", "27-Jan-2026"]}'
                                rows={4}
                                className="w-full bg-background dark:bg-slate-900/50 border border-border rounded-lg px-4 py-3 text-xs font-mono text-slate-700 dark:text-slate-300 outline-none focus:border-blue-500 transition-colors resize-none"
                            />
                        </div>

                        <button
                            onClick={handleSaveSettings}
                            className="w-full bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-700 text-white font-bold py-3 rounded-lg flex items-center justify-center gap-2 transition-all shadow-lg dark:shadow-blue-900/20 active:scale-[0.98]"
                        >
                            <Save className="w-4 h-4" />
                            Save Configuration
                        </button>
                    </div>
                </div>
            )}

            {showWorkspacePreferences && (
                <div
                    className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm"
                    onClick={() => setShowWorkspacePreferences(false)}
                >
                    <div
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="workspace-preference-title"
                        className="w-full max-w-md space-y-5 rounded-2xl border border-border bg-card p-6 shadow-2xl"
                        onClick={event => event.stopPropagation()}
                    >
                        <div className="flex items-center justify-between">
                            <h2 id="workspace-preference-title" className="text-lg font-bold text-foreground">Workspace preference</h2>
                            <button
                                type="button"
                                onClick={() => setShowWorkspacePreferences(false)}
                                aria-label="Close workspace preferences"
                                className="rounded-lg p-2 text-slate-500 transition-colors hover:bg-background hover:text-foreground"
                            >
                                <X className="h-5 w-5" />
                            </button>
                        </div>
                        <label className="block space-y-2 text-xs font-semibold text-slate-500 dark:text-slate-400">
                            <span>Default workspace</span>
                            <select
                                aria-label="Default workspace preference"
                                value={workspacePreference}
                                onChange={event => {
                                    const preference = event.target.value as WorkspacePreference;
                                    setWorkspacePreference(preference);
                                    setSelectedInstrument(getWorkspaceForPreference(preference, new Date()));
                                    setShowWorkspacePreferences(false);
                                }}
                                className="w-full rounded-lg border border-border bg-background px-3 py-2.5 text-sm font-semibold text-foreground outline-none focus:border-blue-500"
                            >
                                <option value="NIFTY">NIFTY by default</option>
                                <option value="NIFTY_FUTURES">NIFTY Futures by default</option>
                                <option value="NIFTY_IRON_CONDOR">NIFTY Iron Condor by default</option>
                                <option value="CRUDE_BREAKOUT">Crude Futures by default</option>
                                <option value="CRUDE_OPTIONS">Crude Options by default</option>
                                <option value="CRUDE_AFTER_4PM">Crude after 4 PM IST</option>
                            </select>
                        </label>
                    </div>
                </div>
            )}

            <main className="flex-1 max-w-[1800px] mx-auto w-full p-3 sm:p-6 space-y-6 relative z-10">
                {activeTab === 'all-pnl' ? (
                    <AllStrategiesPnl />
                ) : selectedInstrument === 'NIFTY' ? (
                    <div className="space-y-6">
                {/* Header Info Row with Metrics */}
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                    <div className="flex flex-col">
                        <div className="flex items-center gap-3 mb-1">
                            <div className="w-8 h-8 rounded-lg bg-blue-600 flex items-center justify-center text-white text-xs font-black shadow-lg dark:shadow-blue-900/20">
                                {(clientName || 'U').charAt(0).toUpperCase()}
                            </div>
                            <h1 className="text-2xl font-black text-foreground tracking-tight leading-none uppercase">
                                Welcome, {clientName}
                            </h1>
                        </div>
                        <div className="flex items-center gap-2 mt-1">
                            <span className="text-slate-500 dark:text-slate-400 text-xs font-medium">Monitoring</span>
                            <span className="px-2 py-0.5 bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300 rounded text-[10px] font-bold border border-blue-100 dark:border-blue-900/30 uppercase">Iron Condor</span>
                            <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${settings.isVirtual
                                ? 'bg-sky-50 dark:bg-sky-900/20 text-sky-700 dark:text-sky-300 border-sky-100 dark:border-sky-900/30'
                                : 'bg-rose-50 dark:bg-rose-900/20 text-rose-700 dark:text-rose-300 border-rose-100 dark:border-rose-900/30'
                                } uppercase`}>
                                {settings.isVirtual ? 'Virtual' : 'LIVE'} Mode
                            </span>
                        </div>
                    </div>

                    {/* Header Metrics Row */}
                    <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-3 sm:gap-4">
                        {/* Total PnL */}
                        <div className={`bg-card shadow-sm rounded-xl p-3 border w-full sm:w-48 min-w-0 transition-all duration-300 ${realTimePnL >= 0
                            ? 'border-emerald-500/30 dark:border-emerald-500/20'
                            : 'border-rose-500/30 dark:border-rose-500/20'
                            }`}>
                            <div className="flex flex-col items-start">
                                <div className="flex items-center gap-2 mb-1">
                                    <span className="text-[10px] font-bold tracking-wider text-slate-500 dark:text-slate-400 uppercase">Total PnL</span>
                                    {realTimePnL >= 0 ?
                                        <TrendingUp className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> :
                                        <TrendingDown className="w-3 h-3 text-rose-600 dark:text-rose-400" />
                                    }
                                </div>
                                <div className={`text-xl sm:text-2xl font-black tracking-tight ${realTimePnL >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}`}>
                                    <AnimatedValueText value={realTimePnL} className="" fractionDigits={2} />
                                </div>
                            </div>
                        </div>

                        {/* Peak Profit */}
                        <div className="bg-card shadow-sm rounded-xl p-3 border border-emerald-500/30 dark:border-emerald-500/20 w-full sm:w-48 min-w-0 transition-colors">
                            <div className="flex flex-col items-start">
                                <div className="flex items-center gap-2 mb-1">
                                    <span className="text-[10px] font-bold tracking-wider text-slate-500 dark:text-slate-400 uppercase">Peak Profit</span>
                                    <TrendingUp className="w-3 h-3 text-emerald-500" />
                                </div>
                                <div className="text-xl sm:text-2xl font-black tracking-tight text-emerald-700 dark:text-emerald-400">
                                    <AnimatedValueText value={peakProfit} className="" fractionDigits={2} />
                                </div>
                            </div>
                        </div>

                        {/* Peak Loss */}
                        <div className="bg-card shadow-sm rounded-xl p-3 border border-rose-500/30 dark:border-rose-500/20 w-full sm:w-48 min-w-0 transition-colors">
                            <div className="flex flex-col items-start">
                                <div className="flex items-center gap-2 mb-1">
                                    <span className="text-[10px] font-bold tracking-wider text-slate-500 dark:text-slate-400 uppercase">Peak Loss</span>
                                    <TrendingDown className="w-3 h-3 text-rose-500" />
                                </div>
                                <div className="text-xl sm:text-2xl font-black tracking-tight text-rose-700 dark:text-rose-400">
                                    <AnimatedValueText value={peakLoss} className="" fractionDigits={2} />
                                </div>
                            </div>
                        </div>

                        {/* Next Expiry */}
                        {/* <div className="bg-card shadow-sm rounded-xl p-3 border border-blue-500/30 dark:border-blue-500/20 w-48 transition-colors">
                            <div className="flex flex-col items-start">
                                <div className="flex items-center gap-2 mb-1">
                                    <span className="text-[10px] font-bold tracking-wider text-slate-500 dark:text-slate-400 uppercase">Next Expiry</span>
                                    <Clock className="w-3 h-3 text-blue-500" />
                                </div>
                                <div className="text-lg font-black tracking-tight text-blue-500 dark:text-blue-400 whitespace-nowrap">
                                    {nextWeekExpiry && nextWeekExpiry !== 'N/A' ? (
                                        (() => {
                                            try {
                                                const date = parseExpiryDate(nextWeekExpiry);
                                                const day = date.toLocaleDateString('en-US', { weekday: 'short' });
                                                const dateNum = date.getDate();
                                                const month = date.toLocaleDateString('en-US', { month: 'short' });
                                                return `${day}, ${dateNum}-${month}`;
                                            } catch {
                                                return nextWeekExpiry;
                                            }
                                        })()
                                    ) : 'N/A'}
                                </div>
                            </div>
                        </div> */}

                        {/* Current Week / Re-entry Info */}
                        <div className={`bg-card shadow-sm rounded-xl p-3 border w-full sm:w-48 min-w-0 transition-colors ${isExpiryDay ? 'border-rose-300 dark:border-rose-800 bg-rose-50/30 dark:bg-rose-900/10' : 'border-border'}`}>
                            <div className="flex flex-col items-start w-full">
                                {reEntryState && reEntryState.isEligible && reEntryState.scheduledReEntryTime && new Date(reEntryState.scheduledReEntryTime) > new Date() ? (
                                    <>
                                        <span className="text-[10px] font-bold tracking-wider text-amber-500 uppercase mb-1 animate-pulse flex items-center gap-1">
                                            <RotateCcw className="w-3 h-3" /> Re-Entry Pending
                                        </span>
                                        <div className="text-xs font-bold font-mono text-slate-700 flex flex-col leading-tight whitespace-nowrap w-full">
                                            <span className="text-blue-600">Dynamic (Spot-Based)</span>
                                            <span className="text-[9px] text-slate-400 font-medium">Strikes selected at entry</span>
                                        </div>
                                    </>
                                ) : (
                                    <>
                                        <span className="text-[10px] font-black tracking-wider text-slate-500 dark:text-slate-500 uppercase mb-1">Current Week</span>
                                        <div className={`text-sm font-black font-mono ${isExpiryDay ? 'text-rose-500 dark:text-rose-400' : 'text-slate-700 dark:text-slate-300'}`}>
                                            {currentWeekExpiry || 'N/A'}
                                            {isExpiryDay && ' 🔔'}
                                        </div>
                                    </>
                                )}
                            </div>
                        </div>

                        {/* Target Expiry */}
                        <div className="bg-card shadow-sm rounded-xl p-3 border border-blue-500/20 dark:border-blue-500/30 w-full sm:w-48 min-w-0 transition-colors">
                            <div className="flex flex-col items-start">
                                <span className="text-[10px] font-black tracking-wider text-blue-500 dark:text-blue-500 uppercase mb-1">Target Expiry</span>
                                <div className="text-sm font-black font-mono text-blue-500 dark:text-blue-400">
                                    {nextWeekExpiry || 'N/A'}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                <details
                    open={isWideOverview || isOverviewExpanded}
                    onToggle={(event) => {
                        if (!isWideOverview) setIsOverviewExpanded(event.currentTarget.open);
                    }}
                    className="space-y-4 xl:space-y-0"
                >
                    <summary className="xl:hidden flex cursor-pointer list-none items-center justify-between rounded-xl border border-border bg-card p-4 shadow-sm [&::-webkit-details-marker]:hidden">
                        <div>
                            <div className="text-sm font-bold text-foreground">Engine &amp; market overview</div>
                            <div className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">6 live status and market metrics</div>
                        </div>
                        <ChevronDown className={`h-5 w-5 text-slate-500 transition-transform ${isOverviewExpanded ? 'rotate-180' : ''}`} />
                    </summary>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4">
                    <div className="min-w-0 min-h-[80px] bg-card border border-border rounded-xl p-4 shadow-sm flex flex-col justify-center">
                        <div className="flex items-center justify-between mb-1">
                            <div className="flex items-center gap-2 min-w-0">
                                <Activity className="w-3.5 h-3.5 shrink-0 text-blue-500" />
                                <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider">Engine Activity</span>
                            </div>
                            <div className={`flex shrink-0 items-center gap-1 px-1.5 py-0.5 rounded-md border border-border ${socketStatus.connected ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-600 dark:text-emerald-400' : 'bg-rose-50 dark:bg-rose-900/20 text-rose-600 dark:text-rose-400'}`}>
                                <div className={`w-1 h-1 rounded-full ${socketStatus.connected ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500'}`} />
                                <span className="text-[8px] font-black uppercase tracking-tighter">
                                    {socketStatus.connected ? `${socketStatus.subscribedCount} LIVE` : 'OFFLINE'}
                                </span>
                            </div>
                        </div>
                        <div className="truncate text-sm font-bold text-slate-700 dark:text-slate-300" title={engineActivity}>{engineActivity || 'Ready'}</div>
                    </div>

                    <div className="min-w-0 min-h-[80px] bg-card border border-border rounded-xl p-4 shadow-sm flex flex-col justify-center">
                        <div className="flex items-center gap-2 mb-1">
                            <Clock className="w-3.5 h-3.5 shrink-0 text-slate-400 dark:text-slate-500" />
                            <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider">Next Task</span>
                        </div>
                        <div className="flex min-w-0 items-center gap-2 text-sm font-bold text-slate-700 dark:text-slate-300">
                            <span className="truncate" title={nextAction}>{nextAction || 'Pending'}</span>
                            <TaskTimer taskText={nextAction} />
                        </div>
                    </div>

                    <div className="min-w-0 min-h-[80px] bg-card border border-border rounded-xl p-4 shadow-sm flex flex-col justify-center">
                        <div className="flex items-center justify-between mb-1">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">Required Margin</span>
                            <Shield className="w-3.5 h-3.5 shrink-0 text-blue-500" />
                        </div>
                        <div className="text-xl xl:text-2xl font-black tracking-tighter text-foreground">
                            <AnimatedValueText value={requiredMargin} className="" fractionDigits={2} />
                        </div>
                    </div>

                    <div className="min-w-0 min-h-[80px] bg-card border border-border rounded-xl p-4 shadow-sm flex flex-col justify-center">
                        <div className="flex items-center justify-between mb-1">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">Original Margin</span>
                            <CheckCircle2 className={`w-3.5 h-3.5 shrink-0 ${availableMargin < requiredMargin ? 'text-rose-500' : 'text-emerald-500'}`} />
                        </div>
                        <div className={`text-xl xl:text-2xl font-black tracking-tighter ${availableMargin < requiredMargin ? 'text-rose-600 dark:text-rose-400' : 'text-foreground'}`}>
                            <AnimatedValueText value={availableMargin} className="" fractionDigits={2} />
                        </div>
                    </div>

                        <IndicesWidget />
                    </div>
                </details>


                {/* Cumulative P&L Chart Modal */}
                {showPnlModal && (
                    <div
                        className="fixed inset-0 z-[200] flex items-center justify-center p-4 sm:p-8 bg-slate-950/80 backdrop-blur-md"
                        style={{ animation: 'fadeIn 0.2s ease-out' }}
                        onClick={(e) => { if (e.target === e.currentTarget) setShowPnlModal(false); }}
                    >
                        <div
                            className="relative bg-card border border-border rounded-2xl shadow-2xl w-full max-w-5xl overflow-hidden flex flex-col"
                            style={{ animation: 'zoomIn 0.22s cubic-bezier(0.34,1.56,0.64,1)' }}
                        >
                            {/* Modal Header */}
                            <div className="flex items-center justify-between px-6 py-4 border-b border-border bg-background/60 backdrop-blur-sm">
                                <div className="flex items-center gap-3">
                                    <div className="w-8 h-8 rounded-lg bg-blue-600/10 dark:bg-blue-500/20 border border-blue-500/20 flex items-center justify-center">
                                        <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-blue-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
                                            <polyline points="16 7 22 7 22 13" />
                                        </svg>
                                    </div>
                                    <div>
                                        <h2 className="text-sm font-black text-foreground uppercase tracking-wider">Cumulative P&amp;L</h2>
                                        <p className="text-[10px] text-slate-400 dark:text-slate-500 mt-0.5">Intraday performance curve · Today's session</p>
                                    </div>
                                </div>
                                <button
                                    onClick={() => setShowPnlModal(false)}
                                    className="flex items-center justify-center w-8 h-8 rounded-lg border border-border text-slate-400 hover:text-foreground hover:bg-slate-100 dark:hover:bg-slate-800 transition-all"
                                    title="Close"
                                >
                                    <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                        <line x1="18" y1="6" x2="6" y2="18" />
                                        <line x1="6" y1="6" x2="18" y2="18" />
                                    </svg>
                                </button>
                            </div>

                            {/* Modal Chart Body */}
                            <div className="p-6 flex-1">
                                <PnlChart data={intradayChartData} className="h-[420px] w-full" />
                            </div>

                            {/* Modal Footer */}
                            <div className="px-6 py-3 border-t border-border bg-background/40 flex items-center justify-between">
                                <span className="text-[10px] text-slate-400 dark:text-slate-500 font-mono">
                                    {intradayChartData.filter(d => d.pnl !== null).length} data points · Updated every 60s
                                </span>
                                <button
                                    onClick={() => setShowPnlModal(false)}
                                    className="px-4 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-700 text-white text-[10px] font-bold uppercase tracking-wider hover:bg-slate-800 dark:hover:bg-slate-600 transition-all active:scale-95"
                                >
                                    Close
                                </button>
                            </div>
                        </div>

                        <style>{`
                            @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
                            @keyframes zoomIn { from { opacity: 0; transform: scale(0.94) translateY(8px); } to { opacity: 1; transform: scale(1) translateY(0); } }
                        `}</style>
                    </div>
                )}

                {/* Main Content Grid */}
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                    {/* Main Content Area */}
                    <div className="lg:col-span-2 space-y-6">
                        <div className="bg-card border border-border rounded-xl shadow-sm overflow-hidden transition-colors">
                            <div className="p-4 border-b border-border flex items-center justify-between bg-background/50">
                                <h2 className="font-bold text-xs uppercase tracking-wider flex items-center gap-2 text-foreground">
                                    {activeTab === 'option-chain' && <Search className="w-4 h-4 text-blue-600 dark:text-blue-400" />}
                                    {activeTab === 'positions' ? 'Active Positions' : activeTab === 'orders' ? 'Order History' : activeTab === 'alerts' ? 'System Alerts' : activeTab === 'pnl' ? 'P&L Analytics' : activeTab === 'option-chain' ? 'Option Chain' : 'Engine Logs'}
                                </h2>
                                {activeTab === 'logs' && (
                                    <button
                                        onClick={() => setLogs([])}
                                        className="text-[10px] font-bold text-slate-400 dark:text-slate-500 hover:text-rose-500 transition-colors uppercase tracking-widest"
                                    >
                                        Clear Logs
                                    </button>
                                )}
                            </div>

                            {activeTab === 'positions' ? (
                                testStrikes.length > 0 ? (
                                    <div className="max-w-full overflow-x-auto">
                                        <table className="w-full min-w-max text-left">
                                            <thead>
                                                <tr className="border-b border-border bg-background/50">
                                                    <th className="min-w-max whitespace-nowrap px-3 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest sm:px-6">Symbol</th>
                                                    <th className="whitespace-nowrap px-6 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Tier</th>
                                                    <th className="px-6 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Side</th>
                                                    <th className="px-6 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Strike</th>
                                                    <th className="px-6 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Qty</th>
                                                    <th className="px-6 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Avg Price</th>
                                                    <th className="px-6 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-right">LTP</th>
                                                    <th className="px-6 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-right">PnL</th>
                                                    <th className="px-6 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Chart</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-border">
                                                {testStrikes.map((leg, i) => (
                                                    <PositionRow key={leg.token || i} leg={leg} />
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                ) : (
                                    <div className="p-20 text-center space-y-4">
                                        <div className="flex justify-center flex-col items-center gap-4 opacity-20">
                                            <Shield className="w-12 h-12 text-slate-400" />
                                            <span className="text-[10px] font-bold tracking-widest uppercase text-slate-500">No active positions</span>
                                        </div>
                                    </div>
                                )
                            ) : activeTab === 'orders' ? (
                                orders.length > 0 ? (
                                    <div className="max-w-full overflow-x-auto">
                                        <table className="w-full min-w-max text-left">
                                            <thead>
                                                <tr className="border-b border-border bg-background/50">
                                                    <th className="min-w-max whitespace-nowrap px-3 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest sm:px-5">Symbol</th>
                                                    <th className="px-5 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Side</th>
                                                    <th className="px-5 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Entry Price</th>
                                                    <th className="px-5 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Entry Time</th>
                                                    <th className="px-5 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Exit Price</th>
                                                    <th className="px-5 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Exit Time</th>
                                                    <th className="px-5 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-center">Qty</th>
                                                    <th className="px-5 py-3 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest text-right">P&amp;L</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-border">
                                                {(() => {
                                                    // Sort oldest-first so ENTRY always appears before EXIT
                                                    const sorted = [...orders].sort(
                                                        (a: any, b: any) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
                                                    );

                                                    // Group by token (or symbol), pairing ENTRY → EXIT
                                                    const groupMap = new Map<string, { entry: any; exit: any | null }[]>();
                                                    sorted.forEach((order: any) => {
                                                        const key = order.token || order.instrument_token || order.symbol;
                                                        if (!groupMap.has(key)) groupMap.set(key, []);
                                                        const legs = groupMap.get(key)!;
                                                        const action = (order.action || 'ENTRY').toUpperCase();
                                                        if (action === 'ENTRY') {
                                                            legs.push({ entry: order, exit: null });
                                                        } else {
                                                            const unmatched = [...legs].reverse().find(l => l.exit === null);
                                                            if (unmatched) unmatched.exit = order;
                                                            else legs.push({ entry: null, exit: order });
                                                        }
                                                    });

                                                    // Flatten + sort newest-first for display
                                                    const rows: { entry: any; exit: any; symbol: string; token: string }[] = [];
                                                    groupMap.forEach((legs: any[], key: string) => {
                                                        legs.forEach(leg => {
                                                            const ref = leg.entry || leg.exit;
                                                            rows.push({ entry: leg.entry, exit: leg.exit, symbol: ref?.symbol || '', token: key });
                                                        });
                                                    });
                                                    rows.sort((a, b) => {
                                                        const aT = a.entry?.created_at || a.exit?.created_at || '';
                                                        const bT = b.entry?.created_at || b.exit?.created_at || '';
                                                        return new Date(bT).getTime() - new Date(aT).getTime();
                                                    });

                                                    return rows.map((row: any, i: number) => {
                                                        const side = row.entry?.side || row.exit?.side || '—';
                                                        const entryPrice = row.entry ? Number(row.entry.price) : null;
                                                        const exitPrice = row.exit ? Number(row.exit.price) : null;
                                                        const qty = row.entry?.quantity || row.exit?.quantity || 0;
                                                        let legPnl: number | null = null;
                                                        if (entryPrice !== null && exitPrice !== null) {
                                                            legPnl = side === 'BUY' ? (exitPrice - entryPrice) * qty : (entryPrice - exitPrice) * qty;
                                                        }
                                                        const isComplete = row.entry && row.exit;
                                                        return (
                                                            <tr key={i} className={`hover:bg-slate-50/50 dark:hover:bg-slate-800/50 transition-colors ${!isComplete ? 'opacity-60' : ''}`}>
                                                                <td className="min-w-max whitespace-nowrap px-3 py-3 sm:px-5">
                                                                    <div className="whitespace-nowrap font-bold text-sm text-foreground">{formatOptionSymbol(row.symbol)}</div>
                                                                    <div className="whitespace-nowrap text-[10px] text-slate-400 dark:text-slate-500 font-mono mt-0.5">{row.token}</div>
                                                                </td>
                                                                <td className="px-5 py-3 text-center">
                                                                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${side === 'BUY' ? 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-400 border border-blue-100 dark:border-blue-800' : 'bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400 border border-amber-100 dark:border-amber-800'}`}>
                                                                        {side}
                                                                    </span>
                                                                </td>
                                                                <td className="px-5 py-3 text-center">
                                                                    {entryPrice !== null
                                                                        ? <span className="font-mono text-sm font-bold text-emerald-600 dark:text-emerald-400">₹{entryPrice.toFixed(2)}</span>
                                                                        : <span className="text-slate-300 dark:text-slate-700 text-xs">—</span>}
                                                                </td>
                                                                <td className="px-5 py-3 text-center font-mono text-xs text-slate-500 dark:text-slate-400">
                                                                    {row.entry ? (
                                                                        <div className="flex flex-col items-center">
                                                                            <span className="font-bold">{new Date(row.entry.created_at).toLocaleTimeString('en-IN', { hour12: false })}</span>
                                                                            <span className="text-[10px] opacity-60">{new Date(row.entry.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}</span>
                                                                        </div>
                                                                    ) : <span className="text-slate-300 dark:text-slate-700">—</span>}
                                                                </td>
                                                                <td className="px-5 py-3 text-center">
                                                                    {exitPrice !== null
                                                                        ? <span className="font-mono text-sm font-bold text-rose-600 dark:text-rose-400">₹{exitPrice.toFixed(2)}</span>
                                                                        : <span className="inline-flex items-center gap-1 text-[10px] text-amber-500 font-bold"><span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></span>Open</span>}
                                                                </td>
                                                                <td className="px-5 py-3 text-center font-mono text-xs text-slate-500 dark:text-slate-400">
                                                                    {row.exit ? (
                                                                        <div className="flex flex-col items-center">
                                                                            <span className="font-bold">{new Date(row.exit.created_at).toLocaleTimeString('en-IN', { hour12: false })}</span>
                                                                            <span className="text-[10px] opacity-60">{new Date(row.exit.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}</span>
                                                                        </div>
                                                                    ) : <span className="text-slate-300 dark:text-slate-700">—</span>}
                                                                </td>
                                                                <td className="px-5 py-3 text-center font-mono text-sm text-slate-600 dark:text-slate-400">{qty}</td>
                                                                <td className="px-5 py-3 text-right">
                                                                    {legPnl !== null
                                                                        ? <span className={`font-mono text-sm font-black ${legPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>{legPnl >= 0 ? '+' : ''}₹{legPnl.toFixed(2)}</span>
                                                                        : <span className="text-[10px] font-bold text-amber-500 px-2 py-0.5 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded">OPEN</span>}
                                                                </td>
                                                            </tr>
                                                        );
                                                    });
                                                })()}
                                            </tbody>
                                        </table>
                                    </div>
                                ) : (
                                    <div className="p-20 text-center space-y-4">
                                        <div className="flex justify-center flex-col items-center gap-4 opacity-20">
                                            <Shield className="w-12 h-12 text-slate-400" />
                                            <span className="text-[10px] font-bold tracking-widest uppercase text-slate-500">No orders placed today.</span>
                                        </div>
                                    </div>
                                )
                            ) : activeTab === 'alerts' ? (
                                alerts.length > 0 ? (
                                    <div className="overflow-y-auto max-h-[600px] p-4 space-y-2">
                                        {alerts.map((alert, i) => {
                                            const severityStyles = {
                                                SUCCESS: 'bg-emerald-500/5 dark:bg-emerald-500/10 border-emerald-500/20 text-emerald-600 dark:text-emerald-400',
                                                ERROR: 'bg-rose-500/5 dark:bg-rose-500/10 border-rose-500/20 text-rose-600 dark:text-rose-400',
                                                WARNING: 'bg-amber-500/5 dark:bg-amber-500/10 border-amber-500/20 text-amber-600 dark:text-amber-400',
                                                INFO: 'bg-blue-500/5 dark:bg-blue-500/10 border-blue-500/20 text-blue-600 dark:text-blue-400'
                                            };
                                            const colorClass = severityStyles[alert.severity as keyof typeof severityStyles] || severityStyles.INFO;

                                            return (
                                                <div key={i} className={`border rounded-lg px-3 py-2 ${colorClass} transition-all hover:bg-opacity-20 flex items-center justify-between gap-4 outline-none`}>
                                                    <div className="flex items-center gap-3 min-w-0">
                                                        <span className="text-lg flex-shrink-0">{alert.icon}</span>
                                                        <div className="flex flex-row items-baseline gap-2 min-w-0">
                                                            <div className="font-black text-[10px] uppercase tracking-widest whitespace-nowrap">{alert.title}</div>
                                                            <div className="text-[11px] opacity-70 truncate font-medium">{alert.message}</div>
                                                        </div>
                                                    </div>
                                                    <div className="text-[9px] font-mono opacity-50 whitespace-nowrap tabular-nums">
                                                        {new Date(alert.created_at).toLocaleString('en-IN', {
                                                                day: '2-digit',
                                                                month: '2-digit',
                                                                year: 'numeric',
                                                                hour: '2-digit',
                                                                minute: '2-digit',
                                                                second: '2-digit',
                                                                hour12: false
                                                                })}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                ) : (
                                    <div className="p-20 text-center space-y-4">
                                        <div className="flex justify-center flex-col items-center gap-4 opacity-20">
                                            <Bell className="w-12 h-12 text-slate-400" />
                                            <span className="text-[10px] font-bold tracking-widest uppercase text-slate-500">No alerts yet</span>
                                        </div>
                                    </div>
                                )
                            ) : activeTab === 'pnl' ? (
                                <div className="p-3 sm:p-6 space-y-6">
                                    {/* Date Filter */}
                                    <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4 bg-background dark:bg-slate-900/50 p-4 rounded-xl border border-border transition-colors">
                                        <div className="flex flex-col sm:flex-row sm:items-center gap-2 min-w-0">
                                            <label className="text-sm font-bold text-slate-600 dark:text-slate-400">Date from:</label>
                                            <input
                                                type="date"
                                                value={startDate}
                                                onChange={(e) => setStartDate(e.target.value)}
                                                className="w-full sm:w-auto px-3 py-2 bg-background border border-border rounded-lg text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-blue-500"
                                            />
                                        </div>
                                        <span className="hidden sm:inline text-slate-400 dark:text-slate-600">-</span>
                                        <div className="flex min-w-0">
                                            <input
                                                type="date"
                                                value={endDate}
                                                onChange={(e) => setEndDate(e.target.value)}
                                                className="w-full sm:w-auto px-3 py-2 bg-background border border-border rounded-lg text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-blue-500"
                                            />
                                        </div>
                                    </div>

                                    {/* Summary Metrics */}
                                    {(() => {
                                        // Show full amount below ₹10,00,000; abbreviate above
                                        const fmtPnl = (v: number) => {
                                            const abs = Math.abs(v);
                                            if (abs >= 10_00_000) return `₹${(abs / 1_00_000).toFixed(2)}L`;
                                            if (abs >= 10_000) return `₹${(abs / 1_000).toFixed(2)}k`;
                                            return `₹${abs.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
                                        };
                                        return (
                                        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                                            <div className="bg-card border border-emerald-500/30 dark:border-emerald-500/20 rounded-xl p-4 shadow-sm">
                                                <div className="text-[10px] font-black text-emerald-600 dark:text-emerald-400 uppercase tracking-widest mb-1">Realized P&L</div>
                                                <div className={`text-2xl font-black tracking-tight tabular-nums ${pnlSummary.totalPnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                                                    {pnlSummary.totalPnl >= 0 ? '+' : '-'}{fmtPnl(pnlSummary.totalPnl)}
                                                </div>
                                            </div>
                                            <div className="bg-card border border-orange-500/30 dark:border-orange-500/20 rounded-xl p-4 shadow-sm">
                                                <div className="text-[10px] font-black text-orange-600 dark:text-orange-400 uppercase tracking-widest mb-1">Charges &amp; Taxes</div>
                                                <div className="text-2xl font-black tracking-tight tabular-nums text-orange-600 dark:text-orange-400">
                                                    -{fmtPnl(pnlSummary.charges)}
                                                </div>
                                            </div>
                                            <div className="bg-card border border-purple-500/30 dark:border-purple-500/20 rounded-xl p-4 shadow-sm">
                                                <div className="text-[10px] font-black text-purple-600 dark:text-purple-400 uppercase tracking-widest mb-1">Other Credits &amp; Debits</div>
                                                <div className="text-2xl font-black tracking-tight tabular-nums text-purple-600 dark:text-purple-400">
                                                    {pnlSummary.credits >= 0 ? '+' : '-'}{fmtPnl(pnlSummary.credits)}
                                                </div>
                                            </div>
                                            <div className="bg-card border border-blue-500/30 dark:border-blue-500/20 rounded-xl p-4 shadow-sm">
                                                <div className="text-[10px] font-black text-blue-600 dark:text-blue-400 uppercase tracking-widest mb-1">Net Realized P&L</div>
                                                <div className={`text-2xl font-black tracking-tight tabular-nums ${pnlSummary.netPnl >= 0 ? 'text-blue-600 dark:text-blue-400' : 'text-rose-600 dark:text-rose-400'}`}>
                                                    {pnlSummary.netPnl >= 0 ? '+' : '-'}{fmtPnl(pnlSummary.netPnl)}
                                                </div>
                                            </div>
                                        </div>
                                        );
                                    })()}

                                    {/* Calendar */}
                                    <CalendarHeatmap
                                        data={dailyPnL}
                                        startDate={startDate}
                                        endDate={endDate}
                                        onDateClick={handleDateClick}
                                    />
                                </div>
                            ) : activeTab === 'logs' ? (
                                <div className="flex-1 overflow-y-auto p-6 space-y-2 font-mono custom-scrollbar max-h-[600px]">
                                    {logs.length > 0 ? (
                                        logs.map((log, i) => {
                                            const logMsg = typeof log === 'object' && log !== null ? (log as any).msg || JSON.stringify(log) : String(log);
                                            const logTime = typeof log === 'object' && log !== null ? (log as any).time || new Date().toLocaleTimeString() : new Date().toLocaleTimeString();

                                            return (
                                                <div key={i} className="text-[11px] leading-relaxed animate-in slide-in-from-left-2 duration-300 py-1 border-b border-border/50 last:border-0 transition-colors">
                                                    <span className="text-blue-600 dark:text-blue-400 font-bold mr-2">[{logTime}]</span>
                                                    <span className="text-slate-600 dark:text-slate-400">{logMsg}</span>
                                                </div>
                                            );
                                        })
                                    ) : (
                                        <div className="py-20 flex items-center justify-center text-[10px] font-bold text-slate-300 dark:text-slate-700 uppercase tracking-widest">
                                            No recent activity detected
                                        </div>
                                    )}
                                </div>
                            ) : activeTab === 'option-chain' ? (
                                <div className="h-[600px]">
                                    <OptionChain />
                                </div>
                            ) : null}
                        </div>
                    </div>

                    {/* Sidebar: Workflow & Logs */}
                    <div className="lg:col-span-1 space-y-4">

                        <button
                            onClick={() => setShowPnlModal(true)}
                            className="w-full group flex items-center justify-between bg-card border border-border hover:border-blue-500/40 dark:hover:border-blue-500/30 rounded-xl px-5 py-4 shadow-sm transition-all duration-200 hover:shadow-md hover:bg-blue-50/30 dark:hover:bg-blue-900/10 active:scale-[0.995]"
                        >
                            <div className="flex items-center gap-3">
                                <div className="w-9 h-9 rounded-lg bg-blue-600/10 dark:bg-blue-500/20 border border-blue-500/20 flex items-center justify-center flex-shrink-0">
                                    <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-blue-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
                                        <polyline points="16 7 22 7 22 13" />
                                    </svg>
                                </div>
                                <div className="text-left">
                                    <div className="text-xs font-black text-foreground uppercase tracking-wider">Cumulative P&amp;L</div>
                                    <div className="text-[10px] text-slate-400 dark:text-slate-500 mt-0.5">
                                        {intradayChartData.filter(d => d.pnl !== null).length} data points · Today's intraday curve
                                    </div>
                                </div>
                            </div>
                            <div className="flex items-center gap-3">
                                {/* Live PnL value preview */}
                                <span className={`text-sm font-black tabular-nums ${realTimePnL >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                                    {realTimePnL >= 0 ? '+' : ''}₹{realTimePnL.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </span>
                                <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600/10 dark:bg-blue-500/20 border border-blue-500/20 text-blue-600 dark:text-blue-400 text-[10px] font-bold uppercase tracking-wider group-hover:bg-blue-600 group-hover:text-white group-hover:border-blue-600 transition-all duration-200">
                                    <svg xmlns="http://www.w3.org/2000/svg" className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                                    </svg>
                                    View Chart
                                </div>
                            </div>
                        </button>

                        <EngineWorkflow status={status} activity={engineActivity} />
                    </div>
                </div>
                    </div>
                ) : selectedInstrument === 'NIFTY_FUTURES' ? (
                    <NiftyWeeklyWorkspace />
                ) : selectedInstrument === 'NIFTY_IRON_CONDOR' ? (
                    <NiftyIronCondorWorkspace />
                ) : selectedInstrument === 'CRUDE_BREAKOUT' ? (
                    <CrudeBreakoutWorkspace />
                ) : (
                    <CrudeOptionsBreakoutWorkspace />
                )}
            </main >

            {/* Client Details Modal */}
            {
                showClientModal && (
                    <div className="fixed inset-0 bg-background/60 dark:bg-slate-950/80 backdrop-blur-sm z-[100] flex items-center justify-center p-4 transition-all">
                        <div className="bg-card rounded-3xl w-full max-w-2xl overflow-hidden shadow-2xl border border-border animate-in fade-in zoom-in duration-300 flex flex-col">
                            {/* Modal Header */}
                            <div className="bg-slate-900 border-b border-white/5 p-8 flex justify-between items-center text-white relative">
                                <div className="absolute top-0 right-0 p-8 opacity-10 pointer-events-none">
                                    <Shield size={120} />
                                </div>
                                <div className="relative z-10">
                                    <h2 className="text-2xl font-black tracking-tighter italic uppercase leading-tight">Account Intelligence</h2>
                                    <p className="text-[10px] text-blue-400 font-black uppercase tracking-[0.2em] mt-1">Institutional Grade Trading Console</p>
                                </div>
                                <button onClick={() => setShowClientModal(false)} className="p-3 hover:bg-white/10 rounded-2xl transition-all relative z-10 active:scale-95">
                                    <X size={24} />
                                </button>
                            </div>

                            <div className="p-10 space-y-10 max-h-[70vh] overflow-y-auto custom-scrollbar">
                                {/* Personal & Broker Info */}
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-10">
                                    <div className="space-y-6">
                                        <div className="flex items-center gap-3 border-b border-border pb-2 transition-colors">
                                            <div className="w-2 h-4 bg-blue-600 rounded-full" />
                                            <h3 className="text-[10px] font-black uppercase tracking-widest text-slate-400 dark:text-slate-500">Identity & Broker</h3>
                                        </div>
                                        <div className="grid grid-cols-2 gap-6">
                                            <div>
                                                <label className="text-[9px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider block mb-1">Client ID</label>
                                                <p className="font-black text-foreground text-lg tabular-nums transition-colors">{(clientDetails || userDetails)?.actid || 'N/A'}</p>
                                            </div>
                                            <div>
                                                <label className="text-[9px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider block mb-1">User Name</label>
                                                <p className="font-black text-foreground text-lg uppercase transition-colors">{(userDetails || clientDetails)?.uname || 'CLIENT'}</p>
                                            </div>
                                            <div>
                                                <label className="text-[9px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider block mb-1">Brokerage</label>
                                                <p className="font-black text-blue-600 dark:text-blue-400 text-lg italic">FINVASIA</p>
                                            </div>
                                            <div>
                                                <label className="text-[9px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider block mb-1">PAN Card</label>
                                                <p className="font-black text-foreground text-lg uppercase transition-colors">{userDetails?.pan || 'VERIFIED'}</p>
                                            </div>
                                        </div>
                                    </div>

                                    <div className="space-y-6">
                                        <div className="flex items-center gap-3 border-b border-border pb-2 transition-colors">
                                            <div className="w-2 h-4 bg-emerald-500 rounded-full" />
                                            <h3 className="text-[10px] font-black uppercase tracking-widest text-slate-400 dark:text-slate-500">Banking Interface</h3>
                                        </div>
                                        <div className="space-y-4">
                                            <div className="bg-background dark:bg-slate-900/50 p-4 rounded-2xl border border-border transition-colors">
                                                <label className="text-[9px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider block mb-1">Bank Name</label>
                                                <p className="font-black text-foreground text-sm italic transition-colors">{clientDetails?.bnk || 'HDFC BANK'}</p>
                                                <div className="mt-2 flex justify-between items-center">
                                                    <div className="space-y-0.5">
                                                        <label className="text-[8px] font-bold text-slate-300 dark:text-slate-600 uppercase tracking-tighter transition-colors">Account</label>
                                                        <p className="font-mono text-xs text-slate-600 dark:text-slate-400 transition-colors">****{clientDetails?.accno?.slice(-4) || '8842'}</p>
                                                    </div>
                                                    <div className="space-y-0.5 text-right">
                                                        <label className="text-[8px] font-bold text-slate-300 dark:text-slate-600 uppercase tracking-tighter transition-colors">IFSC</label>
                                                        <p className="font-mono text-xs text-slate-600 dark:text-slate-400 transition-colors">{clientDetails?.ifsc || 'HDFC0000001'}</p>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                </div>

                                {/* Margins & Balances */}
                                <div className="space-y-6">
                                    <div className="flex items-center gap-3 border-b border-border pb-2 transition-colors">
                                        <div className="w-2 h-4 bg-amber-500 rounded-full" />
                                        <h3 className="text-[10px] font-black uppercase tracking-widest text-slate-400 dark:text-slate-500">Financial Liquidity</h3>
                                    </div>
                                    <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                                        <div className="bg-gradient-to-br from-blue-50 to-background dark:from-blue-900/20 dark:to-card p-5 rounded-2xl border border-blue-100/50 dark:border-blue-900/30 shadow-sm transition-colors">
                                            <label className="text-[9px] font-bold text-blue-400 dark:text-blue-500 uppercase tracking-widest block mb-2">Cash Available</label>
                                            <p className="text-2xl font-black text-blue-700 dark:text-blue-400 tabular-nums transition-colors">
                                                ₹{parseFloat(margins?.cash || '0').toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                                            </p>
                                        </div>
                                        <div className="bg-gradient-to-br from-emerald-50 to-background dark:from-emerald-900/20 dark:to-card p-5 rounded-2xl border border-emerald-100/50 dark:border-emerald-900/30 shadow-sm transition-colors">
                                            <label className="text-[9px] font-bold text-emerald-400 uppercase tracking-widest block mb-2">Total Margin</label>
                                            <p className="text-2xl font-black text-emerald-700 dark:text-emerald-400 tabular-nums transition-colors">
                                                ₹{parseFloat(margins?.marginused || '0').toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                                            </p>
                                        </div>
                                        <div className="bg-gradient-to-br from-amber-50 to-background dark:from-amber-900/20 dark:to-card p-5 rounded-2xl border border-amber-100/50 dark:border-amber-900/30 shadow-sm transition-colors">
                                            <label className="text-[9px] font-bold text-amber-500 uppercase tracking-widest block mb-2">Pay-in Today</label>
                                            <p className="text-2xl font-black text-amber-700 dark:text-amber-500 tabular-nums transition-colors">
                                                ₹{parseFloat(margins?.payin || '0').toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                                            </p>
                                        </div>
                                    </div>
                                </div>

                                {/* Footer / Dismiss */}
                                <div className="pt-8 border-t border-border flex justify-between items-center transition-colors">
                                    <div className="flex items-center gap-2 text-[10px] text-slate-400 dark:text-slate-500 font-bold uppercase tracking-tight">
                                        <div className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                                        Account Status: Secure & Synchronized
                                    </div>
                                    <button
                                        onClick={() => setShowClientModal(false)}
                                        className="px-10 py-4 bg-slate-900 dark:bg-blue-600 text-white text-xs font-black uppercase tracking-[0.2em] rounded-2xl hover:bg-slate-800 dark:hover:bg-blue-700 transition-all shadow-xl dark:shadow-blue-900/20 active:scale-95 flex items-center gap-2"
                                    >
                                        Dismiss Module
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                )
            }

            {/* Position Details Modal */}
            <PositionDetailsModal
                isOpen={showPositionModal}
                onClose={() => setShowPositionModal(false)}
                date={selectedDate}
                tradeIds={selectedTradeIds}
            />
        </div >
    );
};

export default Dashboard;