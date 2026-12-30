# AlgoTrades Backend Engine — Complete Technical Documentation

**Document date:** 7 December 2026  
**System:** NewAlgoTrades  
**Scope:** Backend services, REST APIs, broker integration, scheduler, strategy execution, persistence, real-time updates, alerts and analytics  
**Runtime:** Node.js, TypeScript, Fastify, Socket.IO, Supabase, Shoonya/Finvasia APIs and NSE public APIs

---

## 1. Purpose and Responsibility

The backend is a single-process automated trading application for NIFTY option strategies. It performs the following functions:

- Authenticates with Shoonya/Finvasia.
- Restores a saved broker session and engine state after restart.
- Fetches NIFTY expiry dates from NSE.
- Loads or stores manual expiry dates.
- Detects the earliest/current expiry and the next weekly expiry.
- Selects an eight-leg NIFTY Iron Condor based on live market premiums.
- Executes live or virtual entry and exit orders.
- Checks available and required margin.
- Receives live LTP updates through the Shoonya WebSocket.
- Calculates live mark-to-market P&L.
- Automatically executes profit, loss, expiry, adjustment and re-entry logic.
- Records orders, positions, trade history, logs, alerts and P&L snapshots in Supabase.
- Exposes REST and Socket.IO APIs to the web and mobile applications.
- Sends operational notifications through Telegram and stores matching in-app alerts.

The backend does not include a portfolio-wide risk engine or exchange-level native strategy service. All strategy decisions are implemented in application code running on the backend host.

---

## 2. Technology and Infrastructure

### 2.1 Runtime

- Node.js
- TypeScript targeting ES2020
- CommonJS modules
- Fastify HTTP server
- Socket.IO real-time server
- Node-Cron schedulers
- Supabase JavaScript client
- Axios and CookieJar for NSE HTTP requests
- `ws` for the Shoonya WebSocket
- Telegram Bot HTTP API

Relevant sources:

- `backend/src/index.ts`
- `backend/src/services/*`
- `backend/src/routes/*`
- `backend/src/lib/*`
- `backend/package.json`
- `backend/tsconfig.json`

### 2.2 Server Configuration

- `process.env.TZ` is set to `Asia/Kolkata`.
- Default HTTP port is `3001`.
- The server listens on `0.0.0.0`.
- The Fastify server exposes REST APIs.
- Socket.IO attaches to the Fastify HTTP server.
- CORS accepts all origins.
- The backend does not enforce application authentication on every REST route.

### 2.3 External Services

| Service | Use |
|---|---|
| Shoonya/Finvasia REST API | Login, session, quotes, option chain, margin, order placement and order book |
| Shoonya WebSocket | Live market ticks and order updates |
| NSE public APIs | Expiry dates, option chains and NIFTY underlying value |
| Supabase | State, positions, orders, logs, alerts, history and P&L persistence |
| Telegram Bot API | Optional delivery of operational notifications |
| Socket.IO | Real-time UI updates |

---

## 3. Backend Module Map

| Module | Main responsibility |
|---|---|
| `strategy.engine.ts` | Core strategy state machine, schedulers, entry, exit, P&L, adjustments, re-entry and trade lifecycle |
| `nifty.weekly.engine.ts` | Isolated NIFTY monthly futures + weekly PE strategy |
| `crude.oil.breakout.engine.ts` | Isolated CRUDEOIL/CRUDEOILM evening breakout strategy |
| `crude.oil.breakout.strategy.ts` | Crude contract, reference candle, crossing, risk and P&L helpers |
| `shoonya.service.ts` | Shoonya authentication, session restoration, REST calls, market WebSocket lifecycle and subscriptions |
| `nse.service.ts` | NSE browser-like session warm-up, expiry cache, option chain and spot retrieval |
| `supabase.service.ts` | Supabase database operations and real-time event emission through Socket.IO |
| `telegram.service.ts` | Alert classification, database alert persistence, Socket.IO alert publication and Telegram delivery |
| `socket.service.ts` | Socket.IO server wrapper |
| `strategy.expiry.ts` | Ascending expiry sorting and earliest/next expiry selection |
| `RestApi.js` | Low-level Shoonya/Finvasia HTTP wrapper |
| `WebSocket.js` | Low-level Shoonya WebSocket connection, heartbeats and reconnect logic |
| `index.ts` | Server startup, route registration, public IP detection and Socket.IO setup |

---

## 4. Server Startup Sequence

On server startup:

1. Fastify is created and the timezone is set to `Asia/Kolkata`.
2. CORS is registered for all origins and standard HTTP methods.
3. Authentication, strategy, analytics, proxy, NIFTY weekly and Crude breakout routes are registered.
4. Fastify starts listening on port `3001`, or `PORT` if configured.
5. The server attempts to detect its public outbound IP through `api.ipify.org` and caches it.
6. Socket.IO starts and is attached to the Fastify HTTP server.
7. Socket.IO client subscriptions are converted into NFO/NSE subscription strings.
8. The strategy engine calls `resume()`.
9. The strategy engine loads the saved Supabase state and positions.
10. The Shoonya service attempts to restore its broker session.
11. The strategy engine initializes or refreshes its schedulers.
12. The isolated NIFTY weekly and Crude breakout engines load their own configuration and recover their own state.

If startup fails, Fastify logs the error and the process exits with status `1`.

---

## 5. Public IP Handling

The backend detects and caches the server public IP for Shoonya IP-whitelist operations.

Detection sources are:

1. Cached startup IP.
2. `OUTBOUND_IP` environment variable.
3. `PUBLIC_IP` environment variable.
4. `SERVER_IP` environment variable.
5. `api.ipify.org`.
6. `checkip.amazonaws.com`.
7. `ifconfig.me/ip`.
8. `ipinfo.io/json`.
9. `seeip.org/jsonip`.

Each external request has a seven-second timeout. If every provider fails, the engine returns `Unable to detect`.

The startup endpoint is logged for operators but is not stored as a persistent strategy setting.

---

## 6. Strategy State Model

The engine maintains the following main state:

| Field | Meaning |
|---|---|
| `status` | `IDLE`, `WAITING_FOR_EXPIRY`, `EXIT_DONE`, `ENTRY_DONE`, `ACTIVE` or `FORCE_EXITED` |
| `isActive` | Legacy or derived indication that strategy is active |
| `isPaused` | Pause state requested in the engine |
| `isVirtual` | Virtual mode instead of live broker execution |
| `isTradePlaced` | A trade entry has been initiated or completed |
| `selectedStrikes` | Current legs, their entry prices, live LTP, quantity and tier |
| `pnl` | Current mark-to-market P&L |
| `peakProfit` | Highest observed P&L during the trade |
| `peakLoss` | Lowest observed P&L during the trade |
| `entryTime` | Configurable entry/rollover time |
| `exitTime` | Configurable expiry-day exit time |
| `reEntryCutoffTime` | Latest time at which an exit can trigger re-entry |
| `targetPnl` | Profit threshold |
| `stopLossPnl` | Negative-loss threshold |
| `telegramToken` | Telegram bot token |
| `telegramChatId` | Telegram chat identifier |
| `requiredMargin` | Latest calculated required margin |
| `availableMargin` | Latest calculated available margin |
| `monitoring` | Profit timer, loss timer and adjustment timers |
| `nextAction` | User-facing next action |
| `engineActivity` | User-facing engine activity |
| `lastHeartbeat` | Latest persistence heartbeat |
| `positionEntryDate` | ISO date of the current position entry |
| `reEntry` | Eligibility, scheduling and original-leg re-entry state |

Default values:

- Entry time: `12:59`.
- Initial in-memory exit time: `12:45`.
- Settings fallback exit time: `15:15`.
- Re-entry cutoff: `13:45`.
- Target P&L: `2100`.
- Stop loss: `-1500`.
- Virtual mode: enabled by default.
- Status: `IDLE`.

The initial exit-time value is inconsistent with the settings fallback value. As a result, the actual exit value may depend on whether the state is loaded from Supabase or initialized in memory.

---

## 7. Supabase Persistence Model

Supabase is the primary application database. The current implementation is largely single-row/single-tenant-oriented.

### 7.1 `strategy_state`

One fixed row is used:

```text
id = 1
```

The payload persists:

- Status
- Active and trade-placed flags
- Virtual mode
- P&L and peaks
- Entry, exit and re-entry cutoff times
- Target and stop-loss P&L
- Telegram credentials
- Required and available margin
- Re-entry state
- Position entry date
- Next action and engine activity
- UID
- Update timestamp

The `updateState()` method does not persist `isPaused`, despite the engine state containing `isPaused` and emitting some pause-related values.

### 7.2 `positions`

The positions table stores the currently selected legs:

- Instrument token
- Symbol
- CE/PE type
- BUY/SELL side
- Strike
- Entry price
- Current LTP
- Quantity
- Tier
- Adjustment flag
- UID
- Created timestamp

Before inserting new legs, the engine deletes all rows where `id != 0`. Existing `created_at` values are preserved when the same instrument token is present.

This is a global current-position replacement. It is not scoped by UID in every operation.

### 7.3 `order_book`

Each entry stores:

- UID
- Instrument token
- Symbol
- BUY/SELL side
- Price
- Quantity
- Status
- Virtual or real order
- `ENTRY` or `EXIT` action

Virtual orders are saved as complete virtual entries. Live fill, rejection and exit attempts are recorded locally as well.

### 7.4 `system_logs`

System logs are limited to the latest 75 records for API retrieval. Every engine log call inserts a row with:

- UID
- Message
- Display time
- UTC creation timestamp

The table is cleaned after 30 days.

### 7.5 `broker_session`

One fixed row is used:

```text
id = 1
```

It stores:

- UID
- Shoonya access token
- Account ID
- Updated timestamp

A session is restored only if `updated_at` is from the current calendar date.

### 7.6 `trade_history`

A trade-history row is created at trade close. It stores:

- Virtual/live mode
- P&L
- Peak profit
- Peak loss
- Final status
- Exit reason
- Entry time
- Exit timestamp
- UID

### 7.7 `position_history_log`

A closed trade stores a leg-level snapshot containing:

- History ID
- UID
- Instrument token
- Symbol
- CE/PE
- Side
- Strike
- Entry price
- Exit price
- Quantity
- Tier
- Adjustment status

If a stored exit LTP is above ₹5,000, the engine replaces it with the entry price to prevent spot-price contamination or invalid exit history.

### 7.8 `alerts`

Every call to the Telegram service saves an alert before delivery. An alert contains:

- UID
- Type
- Severity
- Title
- Message
- Icon
- Creation timestamp

### 7.9 `manual_expiry_settings`

Stores active manual expiry dates. `getManualExpiries()`:

- Reads active records.
- Excludes past expiry dates.
- Sorts them ascending.

Setting manual expiries can delete existing records and replace them with the supplied list.

If no UID is supplied, the delete operation removes every row with `id != 0`.

### 7.10 `pnl_snapshots`

Stores periodic mark-to-market P&L points together with UID and UTC creation timestamp.

Snapshots are logged while market P&L monitoring is active and only until 3:30 PM IST. A snapshot is inserted only when the P&L value changes from the last stored P&L value.

### 7.11 Data Cleanup

A 9 AM reset deletes:

- System logs older than 30 days.
- Alerts older than 30 days.
- P&L snapshots older than 30 days.

Trade history and position history are retained.

---

## 8. Shoonya Authentication and Session Management

### 8.1 Password/QuickAuth Login

The `/api/auth/login` route calls Shoonya `QuickAuth`.

The QuickAuth sequence:

- Password is hashed with SHA-256.
- App key is computed as SHA-256 of `userid|api_secret`.
- It sends the UID, password hash, app key, vendor code, factor2, IMEI and source fields.
- On success, the session is saved in Supabase.
- Market lifecycle scheduling is restarted.
- The WebSocket starts if the request occurs during weekday market hours.

Password-expiry and authentication failures are returned through the auth route.

### 8.2 GenAcsTok OAuth Login

The `/api/auth/exchange-token` route accepts:

- Authorization code
- App key
- Secret key

The service:

- Normalizes the app key.
- Appends `_U` if absent.
- Computes SHA-256 of app key, secret key and authorization code.
- Exchanges the code for `access_token`.
- Maps `access_token` to `susertoken`.
- Normalizes UID and account ID.
- Saves the session to Supabase.
- Restarts the market lifecycle.
- Starts the WebSocket during weekday market hours.

### 8.3 Session Resume

On startup:

- The session is read from `broker_session`.
- It is restored only if `updated_at` is from today.
- UID and account details are assigned to the Shoonya REST API wrapper.
- A stale session is ignored.

### 8.4 Logout

Logout performs:

1. Warns if an ACTIVE or ENTRY_DONE strategy exists.
2. Stops the Shoonya WebSocket intentionally.
3. Clears lifecycle timers.
4. Calls the Shoonya logout API.
5. Clears the in-memory session.
6. Clears the Supabase broker session token.

Intentional logout prevents low-level reconnect attempts.

---

## 9. Shoonya REST API Wrapper

The low-level wrapper uses:

- `jData=<JSON payload>`
- `jKey=<susertoken>`
- Form URL-encoded POST requests
- A 7-second default Axios timeout
- Axios request/response/error interceptors

Every request and response is written to `shoonya_api.log` in the backend working directory.

The wrapper supports:

- Search Scrip
- Get Option Chain
- Get Quotes
- Get Security Info
- Place Order
- Modify Order
- Cancel Order
- Exit SNO Order
- Order Book
- Trade Book
- Time/Price Series
- Limits
- Positions
- Basket Margin
- User Details
- Client Details
- Index List
- Logout

### 9.1 Broker Order Format

Existing NIFTY live strategy entry, adjustment and exit orders use:

- Exchange: `NFO`
- Product: `M`
- Quantity: leg quantity
- Price type: `LMT`
- Price: fresh Shoonya LTP plus ₹0.20 for BUY, or minus ₹0.20 for SELL, rounded to the quote's tick size
- Retention: `DAY`
- Source: `API`
- Remark: `STRATEGY_ENTRY`, or `EXIT_...`, or test-specific remarks

The return value is checked for `stat === 'Ok'`. A successful placement provides `norenordno`; actual execution prices are reconciled from broker fills. Virtual orders are unchanged.

### 9.2 Fill Price Handling

For a live entry leg:

1. The engine reads `avgprc` from the broker result.
2. If it is missing or above ₹5,000, it fetches a fresh Shoonya quote.
3. A fresh valid quote updates the leg entry price.
4. If quote recovery fails, the fill price remains `0`.
5. The entry order is saved with the actual or recovered price.

A rejected or exception leg is saved to `order_book` with status `REJECTED` and entry action.

---

## 10. NSE Public-Data Service

### 10.1 Session Warm-Up

The NSE service maintains a cookie jar and browser-like headers.

Before a public API call, it initializes by:

1. Opening `https://www.nseindia.com/`.
2. Waiting 800–1,200 ms.
3. Opening `/option-chain`.
4. Waiting 600–1,000 ms.
5. Touching `/api/option-chain-contract-info?symbol=NIFTY`.
6. Waiting 300 ms.

The warm-up session is considered stale after 25 minutes.

### 10.2 HTML and Block Detection

Any response beginning with `<!` is treated as an HTML session-expired or bot-block response rather than JSON.

### 10.3 Expiry Retrieval

Primary endpoint:

```text
/api/option-chain-contract-info?symbol=NIFTY
```

The engine accepts expiries from:

- Top-level `expiryDates`
- `records.expiryDates` as fallback

Expiry retrieval has:

- Per-day in-memory cache
- Two retries
- 2-second retry delay
- Stale-cache fallback
- Empty-array final fallback

### 10.4 Option-Chain Retrieval

Index symbols use:

```text
/api/option-chain-indices
```

Equity symbols use:

```text
/api/option-chain-equities
```

The option-chain service:

- Retries three times.
- Reinitializes its NSE session between retries.
- Waits 3 seconds before the first retry and 5 seconds before the second retry.
- Requires a `records` field.
- Throws after the final failure.

### 10.5 Spot Retrieval

The spot retrieval method reads:

- `records.underlyingValue`
- `data.underlyingValue` as fallback

It returns `null` if the NSE request fails.

---

## 11. Expiry Selection Logic

### 11.1 Sorting

Every supplied expiry is normalized and sorted ascending by parsed calendar date.

Supported format:

```text
DD-MMM-YYYY
```

Examples:

```text
07-DEC-2026
10-DEC-2026
```

### 11.2 Earliest Expiry

`getCurrentWeekExpiry()` returns the earliest sorted expiry.

This value is used for:

- “Is today expiry day?” checks.
- Expiry-day scheduler activation.
- Re-entry fallback when original expiry cannot be detected.

### 11.3 Next Weekly Expiry

`getNextWeeklyExpiry()` returns:

- The second sorted expiry when at least two exist.
- The only or earliest expiry if fewer than two exist.

This is the default target for normal rollover and strike selection.

### 11.4 Position Symbol Parsing

The engine identifies expiry from the option symbol using:

```text
DDMMMYY
```

For example:

```text
NIFTY10DEC26C24000
```

becomes:

```text
10-DEC-2026
```

### 11.5 Expiry Sources

`getAvailableExpiries()` checks sources in this order:

1. Live NSE expiry list.
2. Active Supabase manual expiry list.
3. Empty array if both sources fail.

Live NSE is the primary source.

### 11.6 Manual Expiry Sync

`triggerExpirySync()` synchronizes NSE expiry dates into Supabase.

Before synchronization, it applies a stale-data guard:

- Reads active manual expiries.
- Compares today with the earliest stored expiry.
- Skips if the earliest stored expiry is still in the future.
- Proceeds if no manual expiries exist or the earliest expiry has arrived/passed.

Synchronization:

- Uses three attempts.
- Waits five seconds between failed attempts.
- Stores the result with the current UID.
- Never throws on final cron failure.

A 9:15 AM sync runs every day; a separate 9:08–15:08 hourly cron refresh runs within that same broad time range.

---

## 12. Daily Schedulers

All strategy cron timers use `Asia/Kolkata`.

### 12.1 9:00 AM Daily Reset

Cron:

```text
0 9 * * *
```

Actions:

1. Detects whether today is the earliest expiry day.
2. Clears re-entry eligibility and scheduled re-entry details.
3. Preserves `isReEntryTrade` across the midnight boundary.
4. Clears any pending re-entry timer.
5. Runs database cleanup for logs, alerts and P&L snapshots.
6. If current positions exist, preserves or forces ACTIVE status and continues monitoring.
7. If no positions exist and today is expiry day, sets `WAITING_FOR_EXPIRY`.
8. If no positions exist and today is not expiry day, sets `IDLE`.
9. Sends an expiry or idle Telegram notification.
10. Synchronizes state to Supabase.
11. Reinitializes the expiry schedulers.

### 12.2 9:15 AM NSE Expiry Sync

Cron:

```text
15 9 * * *
```

Fetches and stores live NSE expiry dates.

### 12.3 Hourly NSE Expiry Refresh

Cron:

```text
8 9-15 * * *
```

Runs at minute 8 for each hour from 9 AM through 3 PM.

### 12.4 Minute P&L and Margin Monitor

Cron:

```text
*/1 9-15 * * 1-5
```

Runs every minute on weekdays from 9:00 AM through 15:59.

Each minute:

1. Checks whether status is `ACTIVE` or `ENTRY_DONE`.
2. Refreshes account limits and available margin.
3. Refreshes required margin for current positions.
4. Recalculates P&L.
5. Checks target and stop-loss timers.
6. Synchronizes P&L state when the five-minute P&L update interval allows it.
7. Logs P&L snapshots if P&L changed and market time is before 3:31 PM.

Despite comments referring to 9:10–3:35, the actual cron expression starts at 9:00 and extends through 15:59.

### 12.5 Expiry-Day Exit

At configured `exitTime`, but only on the earliest expiry day:

- If positions exist, it checks whether their expiry is today.
- Later-expiry positions are not exited by this scheduler.
- Today-expiry positions are squared off.

### 12.6 Expiry-Day Entry/Rollover

At configured `entryTime`, only on expiry day:

1. Exits current positions if present.
2. Selects new strikes.
3. Places new orders.
4. Changes `ENTRY_DONE` to `ACTIVE` after five seconds.

### 12.7 Hourly Position Sync

An independent JavaScript interval runs every hour:

- Synchronizes current positions to Supabase.
- Synchronizes state.

It is separate from the cron schedulers.

---

## 13. WebSocket Lifecycle

### 13.1 Market-Hours Rule

The Shoonya WebSocket is normally permitted only:

- Monday through Friday.
- IST 9:00 AM inclusive.
- IST before 4:00 PM.

It is not active on weekends or from 4:00 PM onward.

The Crude breakout engine opts into its configured MCX session through a provider registered with `shoonya.service.ts`, including while the strategy is disabled so the workspace can show a read-only live price. Outside that configured session, and when no other strategy requires the connection, the existing weekday 9:00 AM–4:00 PM rule remains in effect.

### 13.2 9 AM Start

A lifecycle timer schedules the next weekday 9:00 AM start.

If the server starts during market hours:

- The existing Shoonya session is restored.
- `startWebSocket()` starts the broker WebSocket.

If no broker session exists, WebSocket startup resolves without rejection and defers until login.

### 13.3 4 PM Stop

A lifecycle timer schedules the next weekday 4:00 PM stop.

At 4 PM:

- The WebSocket is explicitly stopped.
- Reconnect timers are cancelled.
- The connection is marked intentional.
- Low-level reconnection is suppressed.

### 13.4 Authentication Packet

Once the underlying WebSocket opens, it sends:

```json
{
  "t": "a",
  "uid": "...",
  "actid": "...",
  "accesstoken": "...",
  "source": "API"
}
```

The high-level `socket_open` callback is triggered by the acknowledgement packet.

### 13.5 Heartbeat

Every 3 seconds, the low-level WebSocket sends:

```text
{"t":"h"}
```

The heartbeat is cleared when the socket closes or is intentionally stopped.

### 13.6 Message Types

| Message type | Meaning |
|---|---|
| `ck` / `ak` | Connection acknowledged |
| `tk` / `tf` | Quote/tick update |
| `dk` / `df` | Quote/tick update variant |
| `om` | Order update |

### 13.7 Nifty and Position Subscriptions

On successful connection:

- Shoonya is subscribed to NSE Nifty spot token `26000`.
- Pending position subscriptions are flushed.
- Existing active subscriptions are restored.

The strategy subscribes positions using:

```text
NFO|<instrument-token>
```

Socket.IO client requests can also convert index tokens to NSE subscriptions:

- `26000`
- `26009`
- `26017`

Everything else is formatted as `NFO|<token>`.

### 13.8 Automatic Reconnection

If the WebSocket closes unexpectedly during weekday market hours:

- The close handler triggers the reconnect guard.
- The first retry occurs after one second.
- Delay increases by 1.5×.
- Maximum retry delay is 30 seconds.
- Successful acknowledgement resets reconnect state at low level.
- Active and pending subscription tokens are restored after reconnect.

An intentional close, logout or 4 PM stop prevents reconnection.

### 13.9 Remaining WebSocket Operational Points

- Low-level `close` is handled in addition to low-level `error`.
- Active subscriptions are tracked in a set.
- `unsubscribe()` currently sends the unsubscribe request but does not remove the instrument from the active-subscription set.
- At 4 PM, active subscriptions are not proactively cleared from the set, but intentional stop prevents restart until the next market lifecycle permits it.

---

## 14. Strategy Resume and Startup Recovery

On `strategyEngine.resume()`:

### 14.1 State Restoration

The engine loads:

- Engine state.
- Entry/exit/re-entry settings.
- Position entry date.
- Re-entry JSON state.
- Stored positions.

### 14.2 Position Price Refresh

For every stored position:

- The engine calls Shoonya `GetQuotes`.
- Valid LTP updates are assigned.
- Missing or failed prices leave the last stored LTP.
- P&L is recalculated after refresh.
- Positions are synchronized back to Supabase.

### 14.3 Position Recovery on Expiry Day

The engine determines whether stored positions expire today.

Cases:

- Past entry and exit time:
  - Today-expiry positions are squared off.
  - Later-expiry positions remain active.
- Past entry but before exit:
  - Active or entry-done positions remain active.
  - Today-expiry positions with no valid active status trigger rollover.
  - Later-expiry positions remain active and are not rerolled.
- Before entry time:
  - Later-expiry positions continue to be monitored.
  - The engine waits for entry if no active today-expiry positions are present.

### 14.4 Position Recovery on Normal Day

If positions exist:

- Status is restored to `ACTIVE`.
- P&L is recalculated.
- The engine starts monitoring.

### 14.5 No-Position Recovery

If no positions exist:

- On expiry day past entry time, the engine executes rollover.
- On expiry day before entry time, it waits for entry.
- On normal day, it sets `IDLE`.

### 14.6 Pending Re-entry Recovery

If `reEntry.isEligible` is saved:

- A future schedule restores the timer.
- An already elapsed schedule executes re-entry immediately.
- A missing schedule performs immediate execution as a manual/recovered override.

### 14.7 Resume Failure

If startup recovery throws:

- Engine status becomes `IDLE`.
- Activity becomes `Resume Failed`.
- Next action becomes `Manual Intervention Required`.
- The error is synchronized to Supabase.

---

## 15. Strike and Leg Selection

### 15.1 Target Expiry

For normal selection:

- The default target is the next weekly expiry.
- An explicit expiry may override the default.
- Re-entry supplies the original expiry when recoverable.

### 15.2 Nifty Spot and ATM Anchor

The selection process:

1. Reads Shoonya Nifty spot token `26000`.
2. Converts `lp` to a number.
3. Rounds spot to the nearest ₹50.
4. Formats target expiry as `DDMMMYY`.
5. Constructs an ATM anchor trading symbol.

Example:

```text
NIFTY10DEC26C24000
```

### 15.3 Option Chain

Shoonya `GetOptionChain` receives:

- Exchange `NFO`
- Anchor trading symbol
- ATM strike price
- Count `50`

Each chain item is queried for a live quote. Quotes above ₹5,000 are rejected as suspicious spot-price contamination.

### 15.4 Eight-Leg Structure

| Leg | Option type | Selection rule | Side | Tier |
|---|---|---|---|---|
| 1 | CE | Closest live premium to ₹150 | BUY | 1 |
| 2 | CE | Immediate higher strike than CE150 leg | SELL | 1 |
| 3 | PE | Closest live premium to ₹150 | BUY | 1 |
| 4 | PE | Immediate lower strike than PE150 leg | SELL | 1 |
| 5 | CE | Closest live premium to ₹75 | SELL | 2 |
| 6 | CE | Closest live premium to ₹10 | BUY | 2 hedge |
| 7 | PE | Closest live premium to ₹75 | SELL | 2 |
| 8 | PE | Closest live premium to ₹10 | BUY | 2 hedge |

This forms a four-spread structure:

- Tier-1 CE spread.
- Tier-1 PE spread.
- Tier-2 CE sell plus hedge.
- Tier-2 PE sell plus hedge.

The implementation targets ₹10 hedge premiums. Inline comments refer to ₹7 in some places, but code selects against `10`.

### 15.5 Token and Quantity Selection

The engine excludes already used tokens in subsequent premium matches.

For each leg:

- `ls` is used as lot size if available.
- The in-memory fallback is `75`.
- The quantity is refreshed from quotes during test and verification flows.
- Adjustment legs use a live lot size or fallback `65`.

### 15.6 Entry-Price Verification

After selection:

- A second quote call is made for every leg.
- Valid LTPs update both `ltp` and `entryPrice`.
- P&L is recalculated.
- WebSocket monitoring starts.
- The position list is saved to Supabase.
- A strike-selection notification is sent.

---

## 16. Margin and Order Placement

### 16.1 Margin Check

Before a live or virtual entry, the engine:

- Builds a primary order.
- Adds every remaining leg to `basketlists`.
- Uses exchange `NFO`.
- Uses product `M`.
- Uses market price and leg quantity.

If the basket margin API responds:

- Required margin is read from `basket_margin` or `margin_used`.
- Available margin is read from cash, payin and collateral.

Required margin and available margin are saved in state.

If available margin is insufficient:

- A margin-shortfall log and Telegram alert are generated.
- The live entry is aborted.
- Virtual mode ignores the shortfall and allows execution.

If margin API calls fail:

- Virtual mode allows execution.
- Live mode blocks execution.

### 16.2 Entry Guard

The entry path blocks placement if:

- The engine is paused.
- Status is already `ACTIVE` or `ENTRY_DONE`.
- `isTradePlaced` is already true.
- Margin is insufficient in live mode.

### 16.3 Entry Sequencing

The engine executes:

1. All BUY legs sequentially.
2. All SELL legs sequentially.

This differs from the physical leg order in the selected-leg array.

### 16.4 Virtual Entry

Virtual entry:

- Adds a 100-ms delay per leg.
- Saves an order with status `COMPLETE`.
- Sets order type to `VIRTUAL`.
- Uses the selected entry price.
- Does not call the broker.

### 16.5 Live Entry

Live entry:

- Calls Shoonya market-order placement.
- Logs a complete entry order when broker status is `Ok`.
- Stores the broker order ID.
- Updates the leg entry price if a valid fill price is received.
- Stores a rejected order if placement fails.

### 16.6 Entry State Transition

After all entries complete:

- `isTradePlaced=true`.
- `isActive=true`.
- Status becomes `ENTRY_DONE`.
- The current position entry date is recorded as today.
- WebSocket monitoring starts.
- Positions are persisted.
- State is synchronized.
- After five seconds, status becomes `ACTIVE`.

The re-entry flag is deliberately not reset during normal `placeOrder()`. It is set before re-entry placement by the re-entry method.

### 16.7 Test Entry

The dry-run entry test:

- Refreshes live quantities.
- Builds the same entry payload.
- Writes payloads to `test_orders.log`.
- Does not call the broker or change normal live state.

### 16.8 Test Selection

The test-selection route:

- Is blocked if status is `ACTIVE` or `ENTRY_DONE`.
- Selects strikes for an explicit expiry.
- Activates the engine in virtual mode.
- Records today as position entry date.
- Persists positions.
- Starts WebSocket monitoring.
- Does not place real or virtual broker orders.

---

## 17. Live Price Updates and P&L

### 17.1 Tick Reception

Every Shoonya tick is sent to each registered tick listener and emitted as Socket.IO `tick`.

If `tick.tk` matches a position token:

1. The token is matched by string value.
2. Tick LTP is parsed as a number.
3. LTP greater than ₹5,000 is ignored as invalid.
4. The matching leg LTP is updated.
5. P&L is recalculated.
6. Adjustments and exits run if status is `ACTIVE` and not paused.
7. A consolidated `price_update` event is emitted.

### 17.2 P&L Formula

For every leg:

```text
BUY P&L  = (LTP - entryPrice) × quantity
SELL P&L = (entryPrice - LTP) × quantity
```

Combined formula:

```text
(LTP - entryPrice) × quantity × multiplier
```

Where:

- `BUY` multiplier = `1`
- `SELL` multiplier = `-1`

### 17.3 P&L Rules

- A leg with no valid entry price is excluded.
- If LTP is zero or missing, entry price is used as the current price.
- P&L values above ±₹5,00,000 are discarded rather than applied.
- P&L is committed while status is `ACTIVE` and not placing an order.
- Peaks are tracked only in `ACTIVE` mode.
- During entry/adjustment, temporary mismatches are guarded where possible.

### 17.4 P&L Update Frequency

The WebSocket immediately recalculates P&L when a matching tick arrives.

Supabase state synchronization is throttled through `PNL_UPDATE_INTERVAL`, currently five minutes, unless `syncToDb(true)` forces an update.

Socket.IO `price_update` includes:

- Token
- LTP
- Symbol
- Current P&L
- Peak profit
- Peak loss

### 17.5 P&L Snapshots

The minute cron:

- Recalculates P&L.
- Checks exits.
- Synchronizes state.
- Inserts a P&L snapshot when P&L has changed.
- Stops snapshot logging after 3:30 PM IST.

---

## 18. Profit and Loss Exits

### 18.1 Profit Threshold

Default target: ₹2,100.

The engine requires:

```text
current P&L > targetPnl
```

A profit timer starts on the first exceeding tick. The P&L must remain above target for 10 seconds before exit.

### 18.2 Loss Threshold

Default stop loss: `-1500`.

The engine requires:

```text
current P&L < -abs(stopLossPnl)
```

A loss timer starts on the first below-threshold tick. The P&L must remain below stop loss for 10 seconds before exit.

### 18.3 Timer Reset

Both timers reset immediately when P&L returns inside the threshold or to the other side of a profit/loss condition.

The timer is also blocked if:

- Pause is effective.
- An exit is already in progress.
- The engine status is not suitable for monitoring.

### 18.4 10-Second Confirmation

The 10-second confirmation prevents a transient one-tick P&L spike from immediately closing the trade.

---

## 19. Tier-2 Adjustment Logic

### 19.1 Trigger

Adjustment monitoring applies only to:

- Tier-2 legs.
- Leg side `SELL`.
- Legs not already adjusted.

The trigger is:

```text
Tier-2 sell leg LTP > ₹100
```

The leg must remain above ₹100 for 10 seconds.

If LTP returns to ₹100 or below, the timer is cleared.

### 19.2 Adjustment Selection

The engine loads the option chain starting from the triggered leg strike.

- CE leg: next higher CE strike is selected.
- PE leg: next lower PE strike is selected.

The adjustment leg is:

- Side `BUY`.
- Tier `2`.
- Added dynamically.
- Marked P&L settling for 15 seconds.

### 19.3 Quantity

Adjustment quantity is read from the live quote `ls` field and falls back to 65 if unavailable.

### 19.4 Adjustment Margin

In live mode:

- Basket margin is checked for the new hedge leg.
- If margin is insufficient, the adjustment is cancelled and logged.

In virtual mode:

- Margin failure is ignored.

### 19.5 Adjustment Persistence

After a successful adjustment:

- The adjustment leg is marked executed and added to `selectedStrikes`.
- A fresh position sync is sent to Supabase.
- WebSocket subscriptions are refreshed.
- Telegram and in-app alerts are sent.

### 19.6 P&L Settling Period

New adjustment legs receive a 15-second peak-tracking grace period.

During the grace period:

- P&L is recalculated.
- Peak profit and peak loss are not updated.
- P&L still remains available for normal state use after the settling leg has stabilized.

---

## 20. Position Exit Logic

### 20.1 Exit Guard

`exitAllPositions(reason)` prevents a second exit if:

- `isExiting=true`.
- No positions remain.

### 20.2 Exit Sequence

Before exit:

1. Copy every current leg.
2. Sort SELL legs first and BUY legs second.
3. Clear `selectedStrikes` immediately.
4. Set `isActive=false`.
5. Set `isTradePlaced=false`.
6. Set status to `FORCE_EXITED` temporarily.

For each leg:

- BUY legs exit as SELL.
- SELL legs exit as BUY.

### 20.3 Live Exit

Live exit orders use:

- Exchange `NFO`.
- Product `M`.
- Market price.
- Retention `DAY`.
- A reason-prefixed remark.

A successful broker result is logged. A failed or exception exit is logged locally and the remaining legs continue processing.

### 20.4 Virtual Exit

Virtual exit:

- Uses the leg’s current LTP or entry price.
- Saves a completed virtual exit order.
- Does not call the broker.

### 20.5 Re-entry Detection

The engine passes the original legs to re-entry detection before clearing the data permanently.

### 20.6 Trade History

The engine saves:

- Trade history.
- Position history logs.
- P&L snapshots already maintained outside the function.

### 20.7 Final Exit State

Final status is selected as follows:

| Condition | Status |
|---|---|
| Eligible re-entry not yet used and reason is not manual | `IDLE`, waiting for re-entry |
| Manual kill switch | `FORCE_EXITED` |
| Profit/loss hit but no eligible re-entry | `FORCE_EXITED` |
| Other reason with no eligible re-entry | `IDLE` |

After completion:

- P&L peaks are reset.
- P&L is reset to zero.
- Database positions are cleared.
- `strategy_exit` is emitted.
- A close notification is sent.

### 20.8 Current Exit Notification Behavior

Trade history is saved before P&L and peaks are reset. The Telegram close message reads P&L after state reset and can therefore show a realized P&L of zero even though trade history holds the pre-reset P&L.

---

## 21. Re-entry Rules and Flow

Re-entry is a one-shot second-entry mechanism.

### 21.1 Rule 0 — One Re-entry Only

If the closing trade is already marked `isReEntryTrade=true`, another re-entry is blocked.

The 9 AM reset preserves this flag across midnight.

### 21.2 Rule 1 — Exit Time Before Cutoff

The exit must occur before the configurable cutoff time.

Default:

```text
13:45
```

An exit exactly at the cutoff is still not early unless the configured comparison logic is changed. The implemented check rejects times greater than or equal to the cutoff, while allowing earlier minutes.

### 21.3 Rule 2 — Entry Date Exists

`positionEntryDate` must exist.

The date is persisted separately from the position list.

### 21.4 Rule 3 — Position Age

The engine calculates:

```text
positionAge = exitDate - positionEntryDate
```

Valid ages:

- `0`: entered today.
- `1`: entered yesterday.

An age above 1 is rejected.

Malformed or negative values are not explicitly rejected before arithmetic, although the normal age calculation prevents most negative outcomes.

### 21.5 Rule 4 — Not an Expiry Rollover

If the exit reason contains `Expiry`, re-entry is not scheduled.

### 21.6 Manual Exits

Manual exits contain `MANUAL` in the exit reason path. Re-entry detection may still execute because only expiry, cutoff, age and re-entry-trade rules are checked before final status. The manual exit method sets pause after scheduling, so a subsequent timer may be blocked if pause state is effective.

### 21.7 Eligible Re-entry State

When all rules pass:

- `isEligible=true`.
- `hasReEntered=false`.
- Original exit timestamp is saved.
- Original exit reason is saved.
- Position age is saved.
- Original leg array is copied.
- Scheduled time is set to exit time plus two minutes.
- A timer is scheduled.
- Engine status becomes `IDLE`/waiting re-entry.

### 21.8 Re-entry Scheduling

Re-entry is always scheduled 2 minutes after the qualifying exit.

### 21.9 Re-entry Execution

Before execution:

- Eligibility is checked.
- `hasReEntered` is checked.
- Pause is checked.
- Status must be `EXIT_DONE`, `FORCE_EXITED` or `IDLE`.

It then:

1. Sets `hasReEntered=true`.
2. Sets `isReEntryTrade=true`.
3. Persists state.
4. Reads expiry from the original first leg symbol.
5. Converts `DDMMMYY` to `DD-MMM-YYYY`.
6. Falls back to the earliest current expiry if original expiry extraction fails.
7. Selects strikes with that expiry.
8. Places the entry orders.

### 21.10 Same-Expiry vs Fallback Expiry

The intended behavior is same-expiry re-entry.

The fallback behavior is:

- Current earliest expiry.

It is not guaranteed to be the original expiry if:

- `originalStrikes` is missing.
- Original legs were not persisted.
- The symbol does not match `NIFTYDDMMMYY`.
- A restored re-entry state is from an older or manually altered record.

Re-entry persistence uses the `re_entry` JSONB column.

---

## 22. Pause, Resume and Reset Controls

### 22.1 Pause

The pause route calls `strategyEngine.pause()`.

The method:

- Logs the pause.
- Sends Telegram and database alert notifications.
- Calls state synchronization.

Current implementation caveat:

- `pause()` does not set `this.state.isPaused=true`.
- `updateState()` does not persist `isPaused`.

Therefore a simple API pause is not reliably preserved across server restart or reflected consistently in all P&L/execution guards.

### 22.2 Resume Monitoring

The resume route calls `resumeMonitoring()`.

If `isPaused=false`, it returns immediately.

If `isPaused=true`, it:

- Clears pause.
- Sends resume notifications.
- Synchronizes state.
- Calls `checkExits()` once if active.

Because pause is not currently persisted reliably, resume behavior should be treated as state-dependent rather than guaranteed.

### 22.3 Manual Exit

Manual exit:

- Logs the kill switch.
- Sends a warning alert.
- Calls `exitAllPositions('MANUAL_KILL_SWITCH')`.
- Sets pause after the exit.
- Sets status `FORCE_EXITED`.

Manual exit is intended to disable re-entry and further automatic action.

### 22.4 Engine Reset

Reset is accepted only from `FORCE_EXITED`.

Reset clears:

- Remaining selected strikes.
- ACTIVE flag.
- Trade-placed flag.
- Pause flag.
- P&L and peaks.
- Profit/loss and adjustment timers.
- Engine activity and next action.

Reset does not clear:

- Entry, exit or cutoff settings.
- Target and stop-loss settings.
- Telegram settings.
- `positionEntryDate`.
- Re-entry state.
- Required or available margin.

---

## 23. Telegram and Alert Service

Every Telegram service call:

1. Parses the message title.
2. Classifies it as expiry, strike, margin, trade, adjustment, control or info.
3. Determines severity and icon.
4. Saves the alert to Supabase.
5. Emits `new_alert` over Socket.IO.
6. Sends to Telegram if both credentials exist.

A Telegram delivery failure does not block the engine or database alert.

Missing credentials leave the alert in the app database and emit it through Socket.IO but do not call Telegram.

### 23.1 Alert Classification

| Message content | Type |
|---|---|
| Contains `Expiry` | EXPIRY |
| Contains `Strike` | STRIKE |
| Contains `Margin` | MARGIN |
| Contains `Trade` or `Order` | TRADE |
| Contains `Adjustment` | ADJUSTMENT |
| Contains pause, resume, closed or kill | CONTROL |
| Everything else | INFO |

### 23.2 Telegram Test

The test-Telegram route calls the Telegram API directly. It does not use the normal alert persistence service or emit a normal alert record.

---

## 24. Socket.IO Real-Time Events

The backend emits the following events:

| Event | Meaning |
|---|---|
| `strategy_state` | Full strategy-state payload |
| `state_updated` | Lightweight status/activity update |
| `positions_updated` | Full current position array |
| `new_order` | New order-book row |
| `system_log` | New system log |
| `price_update` | Tick with optional P&L data |
| `tick` | Raw Shoonya tick |
| `new_alert` | New database alert |
| `strategy_exit` | Positions fully exited |

Events are broadcast to every connected Socket.IO client. The current implementation does not provide authenticated rooms or UID-scoped Socket.IO channels.

---

## 25. REST API Reference

Base prefixes:

- `/api/auth`
- `/api/strategy`
- `/api/analytics`
- `/api/nifty-weekly`
- `/api/crude-breakout`
- `/api/proxy`

### 25.1 System

| Method | Path | Function |
|---|---|---|
| GET | `/health` | Server status, timestamp and process uptime |

### 25.2 Authentication

| Method | Path | Function |
|---|---|---|
| GET | `/api/auth/server-ip` | Resolve server public IP |
| POST | `/api/auth/login` | Shoonya QuickAuth login |
| POST | `/api/auth/exchange-token` | Shoonya OAuth token exchange |
| GET | `/api/auth/session` | Check authentication |
| POST | `/api/auth/logout` | Logout and clear broker session |
| GET | `/api/auth/user` | User details |
| GET | `/api/auth/client` | Client details |
| GET | `/api/auth/margins` | Live broker limits |

### 25.3 Strategy

| Method | Path | Function |
|---|---|---|
| GET | `/api/strategy/expiries` | Available normalized expiries |
| GET | `/api/strategy/indices` | Broker index list |
| GET | `/api/strategy/nse/chain` | NSE option-chain data |
| POST | `/api/strategy/test-selection` | Select and activate virtual test positions |
| POST | `/api/strategy/mock-expiry` | Set or remove test date |
| POST | `/api/strategy/place-order` | Place normal live/virtual trade |
| GET | `/api/strategy/state` | In-memory engine state |
| GET | `/api/strategy/logs` | Latest system logs |
| POST | `/api/strategy/settings` | Update engine settings |
| POST | `/api/strategy/activity` | Override activity text |
| POST | `/api/strategy/status` | Override engine status |
| POST | `/api/strategy/manual-expiries` | Replace manual expiry list |
| POST | `/api/strategy/sync-expiries` | Trigger NSE expiry sync |
| GET | `/api/strategy/manual-expiries` | Read active manual expiries |
| GET | `/api/strategy/nifty-spot` | NIFTY quote and change |
| GET | `/api/strategy/vix-spot` | India VIX quote and change |
| GET | `/api/strategy/option-chain` | Shoonya option-chain request |
| GET | `/api/strategy/orders` | Virtual database or live broker orders |
| POST | `/api/strategy/exit` | Manual kill-switch exit |
| POST | `/api/strategy/pause` | Pause strategy |
| POST | `/api/strategy/resume` | Resume monitoring |
| POST | `/api/strategy/reset` | Reset force-exited engine |
| GET | `/api/strategy/alerts` | Recent alerts |
| POST | `/api/strategy/test/place-order` | Dry-run entry payload |
| POST | `/api/strategy/test/exit-order` | Dry-run exit payload |
| POST | `/api/strategy/test-telegram` | Direct Telegram test |

### 25.4 Analytics

| Method | Path | Function |
|---|---|---|
| GET | `/api/analytics/trade-history` | Closed trade history |
| GET | `/api/analytics/daily-pnl` | Aggregated P&L by date |
| GET | `/api/analytics/summary` | P&L summary metrics |
| GET | `/api/analytics/trade-positions/:tradeId` | Leg snapshot for one trade |
| GET | `/api/analytics/intraday-pnl` | Intraday P&L snapshots |

### 25.5 Proxy and Contracts

| Method | Path | Function |
|---|---|---|
| GET | `/api/nifty-contracts` | NSE option-chain data used as contract proxy |
| POST | `/api/proxy` | Generic Shoonya form POST proxy |

The `/api/proxy` endpoint injects the current UID where the payload is missing one and forwards `jData/jKey` to a caller-supplied URL.

### 25.6 API Error Behavior

Fastify uses a global 500 handler:

```json
{
  "status": "error",
  "message": "Internal Server Error",
  "detail": "..."
}
```

Route-specific handlers usually return local status 400, 401, 409 or 500 responses instead of the global handler.

### 25.7 Crude Breakout

| Method | Path | Function |
|---|---|---|
| GET | `/api/crude-breakout/state` | Engine status, daily reference, position, configuration and errors |
| GET | `/api/crude-breakout/logs` | Strategy-specific audit log |
| GET | `/api/crude-breakout/history` | Recent reference days and trades |
| PUT | `/api/crude-breakout/config` | Update settings before the current day's reference candle is locked |
| POST | `/api/crude-breakout/enable` | Arm the strategy |
| POST | `/api/crude-breakout/disable` | Prevent new entries while continuing to manage an open position |
| POST | `/api/crude-breakout/exit` | Request manual exit of an open position |

---

## 26. Analytics Calculations

### 26.1 Trade History

Trade history joins `position_history_log` and is ordered by latest exit time.

Optional filters:

- Start date.
- End date.
- Virtual/live mode.

### 26.2 Daily P&L

Daily P&L aggregates `trade_history.pnl` by exit date.

The current implementation uses the host process local date, which is generally UTC/IST-sensitive under the configured timezone. It returns:

- Date.
- Total P&L.
- Trade count.
- Trade IDs.

### 26.3 P&L Summary

The summary includes:

- Total realized P&L.
- Total trades.
- Winning trades.
- Losing trades.
- Win rate.
- Highest profit trade.
- Lowest loss trade.
- Average profit.
- Average loss.

### 26.4 Intraday P&L

Intraday P&L:

- Calculates the IST midnight boundary.
- Filters P&L snapshots at or after that boundary.
- Formats timestamps in IST.
- Returns no fake 9 AM point when no snapshots exist.

The chart API can return an empty/non-trade default separately.

---

## 27. Margin Refresh Behavior

Every minute while status is ACTIVE or ENTRY_DONE:

1. Verify Shoonya login.
2. Call GetLimits.
3. Read `cash` and update available margin.
4. If positions exist, build a basket margin payload.
5. Read `marginusedtrade` as required margin.
6. Read `marginused` as available margin.
7. Use `margin` as a fallback format.
8. If no positions exist, required margin becomes zero.

Basket-margin exceptions are silently ignored in the minute monitor.

---

## 28. Error and Fallback Behavior

### 28.1 Server Startup

Any fatal startup exception terminates the process.

### 28.2 Strategy Resume

Resume exceptions set the strategy to an error state and persist it instead of silently continuing.

### 28.3 NSE Expiries

- Retry twice.
- Use stale cache if available.
- Fall back to manual database expiries.
- Continue with no expiry if everything is unavailable.

### 28.4 NSE Option Chain

- Retry three times.
- Reinitialize session as needed.
- Throw after final failure.

### 28.5 Shoonya Quotes

- Return `Not_Ok` if session is missing.
- Reject API or network failures.
- Stored LTP is used on startup if a live quote fails.

### 28.6 Margin

- Live margin failure prevents entry.
- Virtual margin failure is ignored.
- Margin-monitor exceptions are not fatal to the process.

### 28.7 Live Orders

- Entry failure saves a rejected order and throws.
- Exit failure saves failed or exception orders and continues the remaining legs.
- Live order history can combine broker orders with locally persisted rejected orders.

### 28.8 P&L

- Missing entry/last LTP values fall back or are skipped.
- P&L greater than ±₹5 lakh is discarded.
- P&L only commits to state in ACTIVE mode.

### 28.9 WebSocket

- No startup outside market hours.
- No reconnect after 4 PM or logout.
- Unexpected close reconnects inside weekday market hours.
- Subscription state is restored after successful reconnect.

### 28.10 Telegram

- Missing credentials do not block alert storage.
- Telegram delivery failure does not block engine operations.

### 28.11 Database

Most database read failures return empty arrays.
Most database write failures are logged instead of terminating the trade process.
Trade-history failures do not automatically roll back position or order updates.

---

## 29. Known Implementation Risks and Limitations

The following items should be disclosed to clients or owners and should be reviewed before production funding:

1. **No route-level authentication.** REST and control routes rely on network/CORS rather than per-user authorization.
2. **All CORS origins are allowed.**
3. **Global Supabase state and positions.** State row `id=1`, position table clearing and broker session row `id=1` are not multi-user safe.
4. **Socket.IO events are global.** There are no UID-specific rooms.
5. **Pause persistence defect.** `pause()` does not set `isPaused=true`, and `updateState()` does not persist `isPaused`.
6. **Reset does not clear re-entry or position-entry state.**
7. **Re-entry fallback may use the earliest expiry.** The original expiry is not guaranteed to be restored.
8. **Telegram close notification P&L issue.** P&L is reset before the close Telegram message is composed.
9. **Supplied exit price above ₹5,000 is replaced in history.** This can hide or normalize an invalid but not necessarily harmless value.
10. **Daily P&L date aggregation depends on host local date behavior.**
11. **NIFTY strike selection uses live options but does not validate every leg exists.** It can produce fewer than eight legs when chain data is incomplete.
12. **Live order placement executes legs sequentially.** Partial fills or partial failures can leave an incomplete position.
13. **The margin check is advisory or blocking according to a snapshot.** It does not guarantee later broker fills or final exchange margin.
14. **No native exchange hedge-margin reconciliation exists.**
15. **Broker order events are not used to update strategy state.** `handleOrderReport()` is empty.
16. **Shoonya API interceptor writes full request payload and token-containing request logs.** `shoonya_api.log` is sensitive and should be secured or disabled in production.
17. **The generic proxy forwards to a caller-supplied URL and includes UID/token request context.** It should be restricted or disabled in production.
18. **No automatic retry is implemented for live entry or individual live exit after broker rejection.**
19. **No rollback is implemented for partial live execution.**
20. **P&L sanity cap discards P&L above ±₹5 lakh but does not log or persist the rejected value.**
21. **P&L is state-committed only while ACTIVE.** An ENTRY_DONE state may display stale P&L until five-second transition completion.
22. **Initial exit default differs from settings fallback.**
23. **Expiry sync guard uses manual expiry data and can skip refresh until earliest expiry arrives/passes.**
24. **NSE public endpoints can return HTML/bot-block responses and rely on cookie warm-up.**
25. **The 4 PM WebSocket stop is intentional.** It prevents live P&L after market close.
26. **The Nifty Contracts proxy calls full option-chain data rather than explicitly contract-info response.**
27. **Manual expiry setting without UID deletes all expiry rows.**
28. **Position sync globally deletes and reinserts all current positions.**
29. **Active-subscription unsubscribe does not remove values from the tracking set.**
30. **Low-level reconnect can continue with stale sessions if the broker access token expires.**
31. **Telegram test route bypasses normal database/Socket.IO alert handling.**
32. **The broker order book status depends on broker response and local rejection merge.**
33. **Adjustment leg margin insufficiency marks the trigger leg as adjusted and prevents automatic retry.**
34. **Virtual mode and live mode share state and position tables.**
35. **The engine constructor starts the hourly position sync timer immediately and not only after login.**

---

## 30. Operational Trading Sequence

For a complete normal cycle:

1. Server starts and sets Asia/Kolkata timezone.
2. Broker session is restored or user logs in.
3. Strategy state and positions are restored.
4. Available expiry dates are fetched from live NSE or Supabase.
5. Market WebSocket is active Monday–Friday, 9 AM–4 PM.
6. At 9 AM, strategy state resets and database cleanup runs.
7. 9:15 AM expiry sync runs.
8. Minute P&L/margin monitoring runs during market hours.
9. On expiry day at entry time, rollover begins.
10. Existing positions exit first.
11. Next weekly expiry is selected.
12. ATM option chain is fetched.
13. Four BUY/SELL pairs are selected as eight legs.
14. Margin is checked.
15. Orders execute sequentially.
16. Entry date is recorded.
17. Status becomes ENTRY_DONE and then ACTIVE after five seconds.
18. WebSocket ticks update LTP and P&L.
19. Tier-2 sell legs are adjusted if held above ₹100 for ten seconds.
20. Target P&L or stop loss starts a ten-second confirmation timer.
21. On expiry day, the configured exit time squares off only today-expiry positions.
22. Other exits trigger re-entry detection.
23. Eligible re-entry waits two minutes, restores original expiry where possible and places a new trade.
24. A re-entry trade cannot generate another re-entry.
25. Manual exit sets force-exited/paused status.
26. Reset returns the engine to IDLE.
27. 4 PM stops the market WebSocket.

---

## 31. Client-facing Summary

The system provides a configurable, Supabase-backed, broker-integrated NIFTY weekly Iron Condor engine with:

- Live NSE expiry discovery.
- Live Shoonya strike selection.
- Eight-leg market-order execution.
- Virtual and live modes.
- Margin validation.
- WebSocket LTP updates.
- P&L target and stop-loss controls.
- Tier-2 adjustment logic.
- Same-trade re-entry scheduling.
- Expiry-day rollover.
- Server restart recovery.
- Broker, position, alert and trade-history persistence.
- Telegram and real-time web/mobile notifications.

The separate NIFTY Monthly Futures + Weekly PE engine is documented in Section 32 and uses its own execution and persistence path.

Live trading should only be enabled after review of the identified implementation risks, broker fill behavior, partial-execution handling and authentication/multi-user isolation.

---

## 32. Isolated NIFTY Monthly Futures + Weekly PE Engine

The NIFTY Monthly Futures + Weekly PE strategy runs beside the existing Iron Condor engine. It has a separate route prefix, Supabase tables, order remarks, execution ledger, positions, logs, configuration and dashboard workspace. It does not read or write the legacy `strategy_state`, `positions`, `order_book` or `system_logs` tables.

### 32.1 Runtime and entry schedule

- The engine's execution mode is persisted with its configuration and defaults to `VIRTUAL`. Virtual mode uses live Shoonya quotes to simulate fills and P&L, and never submits broker entry or exit orders. It does not run broker margin checks.
- `LIVE` mode submits real Shoonya orders. Switching modes requires the engine to be disabled and no active portfolio; starting LIVE mode requires an explicit dashboard confirmation. Both modes require a Shoonya connection for live market data.
- The engine reads NIFTY option expiry dates from the live NSE contract-info endpoint and F&O holidays from NSE's trading holiday master. It counts back the configured number of weekdays excluding NSE holidays.
- Scheduled entry is attempted only on the calculated trading date, at or after the configured IST entry time, and before market close. A missed entry date is not replayed later. In VIRTUAL mode, the dashboard also offers a manual entry that bypasses the scheduled date/time but still requires an active NSE session and live quotes.
- Entry uses the nearest NIFTY PE strike available in the Shoonya NFO option-chain contract master and the exact `ATM + distance` PE with the same weekly expiry.
- Entry submission order is ATM PE first, additional `ATM + distance` PE second, and monthly futures last.
- Futures are selected from Shoonya NFO contracts with NIFTY/FUTIDX metadata, using the current calendar month's expiry when available and the next available monthly expiry after it expires.
- Before a LIVE entry, the engine validates contract tokens, expiry dates, strikes, lot sizes, live prices and broker margin for the three-leg basket. Virtual entries validate instruments and live prices, then record paper fills at the observed quotes.

### 32.2 Portfolio lifecycle and recovery

- A unique weekly-expiry database key is claimed before an entry. LIVE broker requests have strategy-specific remarks and persisted intent/order IDs, so a restart does not blindly repeat an order. Virtual fills and exits are persisted in the same isolated strategy ledger and are marked with their execution mode.
- LIVE entry quantities and average prices are reconciled from Shoonya's trade book. An incomplete entry cancels remaining entry quantities and exits only the confirmed fills. Virtual entry/exit prices use live quotes; those fills do not appear in the broker's trade book.
- Open NFO position tokens are subscribed through the shared Shoonya WebSocket. Each tick updates leg LTP, fee-adjusted portfolio P&L, and target/stop checks; the dashboard receives immediate price updates. Active positions are not polled with repeated `GetQuotes` requests. A stale-feed warning is logged if an open leg receives no WebSocket tick for 60 seconds during a trading session.
- Net P&L combines realized and unrealized P&L across the futures and both puts, less estimated brokerage, exchange fees, GST, SEBI fees, stamp duty and sell-side STT.
- The configured target and maximum loss trigger exits for every open leg. LIVE exits are reconciled from broker fills; virtual exits are simulated at fresh live quotes. In either mode, open quantity remains persisted until the exit path is confirmed.
- If neither threshold is reached, the entire portfolio exits at 15:00 IST on weekly expiry. The next cycle waits for its own calculated entry date.
- Disabling prevents new entries but continues monitoring and managing any open portfolio. Manual exit is available from the isolated workspace.

### 32.3 Persistence and API

Apply `backend/supabase/migrations/20261216_add_nifty_weekly_strategy.sql` before using this engine. It creates:

- `nifty_weekly_strategy_config` — enablement and strategy parameters.
- `nifty_weekly_strategy_runs` — one persistent execution row per weekly expiry, including leg and broker order reconciliation.
- `nifty_weekly_strategy_logs` — strategy-specific audit events and errors.

The API is isolated under `/api/nifty-weekly`: `GET /state`, `GET /logs`, `GET /runs`, `PUT /config`, `POST /enable`, `POST /manual-virtual-entry`, `POST /disable` and `POST /exit`.

The dashboard charge calculation uses the application's current estimated NFO fee schedule; exchange/broker rates can change. Confirm the rate assumptions with the broker before relying on fee-adjusted thresholds.

---

## 33. Isolated CRUDEOIL 5 PM Breakout Engine

`CRUDE_OIL_5PM_BREAKOUT` is a separate strategy workspace and execution engine. It does not read or write the legacy NIFTY strategy state, positions, order book or logs. It has separate `crude_oil_breakout_*` persistence tables, its own logs/history and the `/api/crude-breakout` API.

### 33.1 Setup and configuration

Apply `backend/supabase/migrations/20261221_add_crude_oil_breakout.sql` before using the engine. Then open the **Crude Breakout** workspace in the dashboard. The initial mode is `VIRTUAL` and paper trading is armed by default; it simulates trades from Shoonya prices and never submits broker orders. A Shoonya login is required for live prices in either mode. Switching to LIVE stops paper trading, and LIVE mode must be armed separately.

The workspace provides the instrument (`CRUDEOIL` or `CRUDEOILM`), lots, execution mode, maximum monetary risk, target/stop multipliers, session hours and square-off time. The 17:00–18:00 IST reference candle is fixed. Defaults are 09:15–23:30 IST session hours with square-off at 23:30 IST. Settings are locked for the day once its reference candle has been confirmed, preventing contract/risk settings from changing after levels are established. Only one trade may be initiated per day.

The engine resolves and streams the nearest unexpired MCX futures contract returned by Shoonya during the configured MCX session, and displays its LTP and expiry even when trading is disabled. From 17:00 to 18:00 IST, the workspace shows provisional high/low values from 1-minute candles and live ticks; these are display-only. The engine reads the completed 60-minute reference candle after 18:01 IST before enabling breakout checks. New entries are accepted from the configured start time (18:00 IST by default) until 21:00 IST. After an observed crossing of the reference high or low, it waits for that 5-minute candle to complete and enters only if the close is above the reference high (BUY) or below the reference low (SELL), and the confirmation arrives before the entry cutoff. A failed close requires a fresh crossing before another confirmation attempt; starting with the price already beyond a boundary is not an entry. Open positions continue to be managed for stop/target until square-off (23:30 IST by default). SL and target levels are derived from the actual entry fill price. The risk cap is checked before entry; LIVE mode also checks margin and existing position state. A live entry uses the Shoonya quote plus one point for BUY, or minus one point for SELL, rounded to the contract tick; an unfilled entry is modified in place from fresh quotes rather than duplicated.

MCX holiday and exceptional-session dates are not automatically retrieved. Configure `SESSION_OVERRIDES` in the workspace as a JSON object keyed by date, for example:

```json
{
  "2026-12-25": {
    "isTradingDay": false,
    "openTime": "09:15",
    "closeTime": "23:30"
  },
  "2026-12-31": {
    "isTradingDay": true,
    "openTime": "09:15",
    "closeTime": "21:00",
    "squareOffTime": "20:30"
  }
}
```

Confirm these dates and hours against the applicable MCX schedule. The example dates are illustrative only.

### 33.2 Orders, recovery and operational limitations

- VIRTUAL mode simulates entry at the observed breakout price and uses live Shoonya prices to manage SL, target and square-off; it submits no broker orders.
- LIVE mode uses MCX MIS (`I`) LMT entry orders, plus separate SL-LMT stop and LMT target orders sized to the broker-confirmed open quantity. A stop trigger leads to an automatic LMT square-off repriced from the current quote. When one exit fills, the engine cancels other working orders and reconciles fills and PositionBook before replacing protection for any residual quantity.
- The engine resolves the nearest unexpired contract and streams its MCX price before the reference candle; the feed remains read-only when the strategy is disabled. The shared WebSocket is kept open during the configured MCX session for this display. Existing strategy signal and position-management logic is unchanged.
- Square-off is requested at the configured date-specific or default time. If Shoonya is disconnected, the quote is stale, or broker position/fill reconciliation is unresolved, the engine records an error and requires operator verification; it cannot guarantee a broker-side exit in those failure cases.
- Shoonya's documented Place Order API supports LMT/SL-LMT and does not support bracket/OCO orders. The engine therefore manages stop/target cancellation client-side; this is not atomic. An explicitly rejected stop triggers an automatic LMT close attempt, but simultaneous fills, network interruption, an unknown acknowledgement, or an unfilled LMT can still leave risk or require operator intervention. Test broker-specific MCX product, tick-size and order-update behavior in paper/safe conditions before LIVE. Exchange holidays and exceptional hours must be set using the session overrides.

For Crude Futures and Crude Options, each favorable stop advance made by the 2× ATR trailing logic on a completed five-minute candle extends the target by 10 underlying-futures points (higher for BUY, lower for SELL). A breakeven-only stop move does not extend the target. Live Crude Options continues to use five-minute ATR trailing after breakeven protection activates.

Existing strategy LIVE LMT order pricing also uses fresh Shoonya quotes with a directional ₹0.20 offset (BUY +₹0.20, SELL −₹0.20), rounded by the quote tick size; strategy signals and virtual trades are unchanged.

The dashboard displays the strategy state, active contract, reference levels, breakout, entry/SL/target, live price, P&L, order status and trade history. Use the strategy-specific log view for reference calculations, order events, exits and errors. The workspace preference is saved in browser local storage and can choose a fixed default workspace or automatically switch to Crude at 16:00 IST.
