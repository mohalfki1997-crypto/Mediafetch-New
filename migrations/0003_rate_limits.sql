-- Durable rate-limit counters.
--
-- The in-memory limiter in the Pages Function is per isolate, so it is only a first
-- line of defence. This table provides a fixed-window counter that is shared by every
-- isolate and therefore enforces a real global ceiling on the analytics write path.

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);