ALTER TABLE crude_oil_breakout_days
    ADD COLUMN IF NOT EXISTS buy_trade_initiated BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS sell_trade_initiated BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE crude_oil_breakout_days AS days
SET buy_trade_initiated = TRUE
WHERE data->>'direction' = 'BUY'
   OR EXISTS (
       SELECT 1
       FROM jsonb_array_elements(
           CASE
               WHEN jsonb_typeof(data->'trades') = 'array' THEN data->'trades'
               ELSE '[]'::jsonb
           END
       ) AS trades(value)
       WHERE trades.value->>'direction' = 'BUY'
   );

UPDATE crude_oil_breakout_days AS days
SET sell_trade_initiated = TRUE
WHERE data->>'direction' = 'SELL'
   OR EXISTS (
       SELECT 1
       FROM jsonb_array_elements(
           CASE
               WHEN jsonb_typeof(data->'trades') = 'array' THEN data->'trades'
               ELSE '[]'::jsonb
           END
       ) AS trades(value)
       WHERE trades.value->>'direction' = 'SELL'
   );

UPDATE crude_oil_breakout_days
SET buy_trade_initiated = TRUE,
    sell_trade_initiated = TRUE
WHERE trade_initiated = TRUE
  AND COALESCE(data->>'direction', '') NOT IN ('BUY', 'SELL')
  AND COALESCE(jsonb_array_length(
      CASE
          WHEN jsonb_typeof(data->'trades') = 'array' THEN data->'trades'
          ELSE '[]'::jsonb
      END
  ), 0) = 0;

ALTER TABLE trade_history
    ADD COLUMN IF NOT EXISTS strategy_trade_key TEXT,
    ADD COLUMN IF NOT EXISTS strategy TEXT,
    ADD COLUMN IF NOT EXISTS instrument TEXT,
    ADD COLUMN IF NOT EXISTS symbol TEXT,
    ADD COLUMN IF NOT EXISTS direction TEXT,
    ADD COLUMN IF NOT EXISTS entry_price NUMERIC,
    ADD COLUMN IF NOT EXISTS exit_price NUMERIC,
    ADD COLUMN IF NOT EXISTS quantity INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS trade_history_strategy_trade_key_idx
    ON trade_history (strategy_trade_key);
