# NIFTY Weekly Iron Condor

The Iron Condor engine is integrated into the existing Fastify/Shoonya backend and React dashboard. It does not place automatic entry orders. **Paper is the default mode; live execution requires an explicit API action and multiple server-side gates.**

## Modules

| Module | Responsibility |
| --- | --- |
| `src/services/iron-condor.math.ts` | Black–Scholes pricing and IV solving; Greek checks; delta-based strike selection; signed position Greeks/P&L; defined-risk calculations; scenario repricing. |
| `src/services/iron-condor.contract.ts` | Normalizes Shoonya NIFTY option contracts, including expiry/type/strike parsed from the trading symbol when SearchScrip omits separate fields. |
| `src/services/iron-condor.execution.ts` | Margin check, protective-wings-first entry, broker order/trade/position reconciliation, safe cancellation and rollback, short-first exits. |
| `src/services/iron-condor.engine.ts` | Configured weekly-expiry selection, Shoonya-only market analysis, VIX/IV/range/event filters, paper/live orchestration, persistence, position monitoring and exit evaluation. |
| `src/services/nifty-iron-condor.routes.ts` | State, configuration, analysis, entry, exit, refresh, logs and stress-test API. Registered under `/api/nifty-iron-condor`. |
| `src/services/shoonya.service.ts`, `src/lib/RestApi.js` | Shoonya GetOptionGreek adapter and existing market/order APIs. |
| `src/services/supabase.service.ts` | Config, run, decision log and daily IV/VIX-history persistence. |
| `src/components/NiftyIronCondorWorkspace.tsx` | Dashboard, live legs/Greeks/risk, warnings, controls and full repricing stress scenarios. |
| `src/services/iron-condor.math.test.ts` | Pricing, Greeks, freshness, selection, risk and stress tests. |
| `src/services/iron-condor.contract.test.ts` | Contract master symbol/expiry parsing tests. |
| `src/services/iron-condor.execution.test.ts` | Mocked fills, partial fills, rejection, unresolved acknowledgements, margin and exit-order sequencing tests. |

## Setup and safe rollout

1. Apply `supabase/migrations/20270101_add_nifty_iron_condor.sql` to the intended Supabase project. It creates strategy config, run, log and market-history tables.
2. Keep Shoonya credentials in the backend environment, never in the frontend. Start with `MODE=PAPER` in the strategy settings. There is no automatic scheduled entry loop.
3. Ensure the existing `manual_expiry_settings` list contains the active NIFTY weekly expiry dates, then open the dashboard and run **Analyze market**. The engine selects the nearest configured unexpired weekly expiry (so a monthly contract returned by a broad Shoonya search cannot become the strategy expiry). It uses a matching Shoonya contract if SearchScrip returns one; otherwise it seeds the chain request from another listed NIFTY strike, or rounds spot to the known NIFTY strike interval if SearchScrip provides no usable strikes. This seed is only for `GetOptionChain`; it never selects a strategy leg. All four legs are selected by validated Delta. The Iron Condor engine does not initialize or depend on an NSE web session.
4. An entry remains blocked until the configured IV-history sample count is available (default 20), today's scheduled-event risk has been explicitly reviewed, the range/VIX filters pass, and the estimated maximum loss including costs is at most ₹2,000. These filters should not be weakened just to force an entry.
5. To exercise the paper flow, use **Record paper entry** only after analysis is eligible. Position refresh and configured exits are processed server-side; dashboard state polls every 30 seconds.
6. Do not enable live mode until paper operation and the live Shoonya request/response shapes, fills, positions, margin, cancellations and expiry handling have been independently verified. Live requires `MODE=LIVE`, `ENABLE_NIFTY_IRON_CONDOR_LIVE=true`, and a private `NIFTY_IRON_CONDOR_LIVE_CONFIRMATION` value. The dashboard prompts for that token for each live entry; it is sent only in a request header and is not saved. The environment gates are intentionally absent/off unless explicitly configured.

## Test and build

Run from `backend`:

```powershell
npm run build -- --pretty false
npx ts-node src/services/iron-condor.math.test.ts
npx ts-node src/services/iron-condor.contract.test.ts
npx ts-node src/services/iron-condor.execution.test.ts
```

Run the frontend build from `frontend`:

```powershell
npm run build
```

Existing backend test files use the same `npx ts-node <path-to-test.ts>` pattern. Tests use synthetic inputs/mocked broker responses; they are not a substitute for real chain data, Shoonya paper mode, or a historical options backtest.

## Safety and operational limitations

- The configured weekly-expiry list chooses the strategy expiry; Shoonya's NFO option chain/contract rows supply the actual option symbols, tokens and lot size. Calls and puts are selected independently by absolute delta (short target 0.155; configurable qualifying range 0.15–0.16; wings target about 0.05), not by the seed strike or a fixed ATM distance.
- All four legs are revalidated before entry. Live execution checks available margin, establishes both long wings before shorts, reconciles OrderBook/TradeBook fills and PositionBook quantities, and closes shorts before wings. Any uncertain order outcome blocks further automated orders for reconciliation.
- The ₹2,000 maximum-loss ceiling includes the configured transaction-cost estimate. Stop-loss is capped by theoretical spread loss; the engine does not average a losing position.
- Chain quote requests are issued in batches of at most 10, with a one-second pause between batches. Fresh quotes from the initial scan are reused for shortlisted options while within the quote-age limit; stale selections are refreshed. IV is inferred from the bid/ask midpoint when a valid book is available, otherwise from LTP. Shoonya's calculated price is checked against that market reference/book, and mismatch errors include the compared prices.
- Delta, Gamma, Theta and Vega use signed quantities. Gamma/IV thresholds raise alerts; Gamma by itself does not cause an exit. The dashboard stress tests reprice every leg with Black–Scholes rather than extrapolating only the entry Greeks. India VIX +3 is mapped through stored IV/VIX observations when sufficient history exists, otherwise through the configurable fallback sensitivity; it is not treated as each option's IV.
- Event risk is a same-day manual acknowledgement, not an external event-calendar integration. Historical option-chain data/backtesting is not implemented because no suitable dataset/source is configured.
- The Greek request sends `exch=NFO`, the selected contract's `tsym`, strike as `strprc`, current NIFTY spot as `sptprc`, `cnt=10`, `ltp=0`, and expiry as `DD-MMM-YYYY`. It reads `cal_vega`/`put_vega`, `cal_price`/`put_price`, and a `request_time` in `HH:mm:ss DD-MM-YYYY` format. The supplied Shoonya sample confirms these names and formats; unexpected or missing fields still fail closed.
- Quote age is measured from the backend request/receipt time; upstream quote timestamps are not independently validated by this adapter. Broker/API freshness and response semantics still need account-level smoke testing.
- The two-weekday pre-expiry exit threshold intentionally avoids a separate NSE session; it does not account for exchange holidays and may therefore trigger earlier than exactly two trading sessions before expiry. The 15-second monitor depends on backend uptime and Shoonya availability and is not an exchange-side stop order. Keep the broker app and monitoring process supervised and retain a manual intervention path.
- The Supabase migration has not been applied or verified against a production database in this development session. Historical samples begin only after analysis is run and persisted.
