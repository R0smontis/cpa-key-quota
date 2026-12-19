CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY,
  at_ms INTEGER NOT NULL,
  scope TEXT NOT NULL,
  channel TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  upstream TEXT NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  cost REAL CHECK(cost>=0),
  source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS calls_time ON calls(at_ms DESC,id DESC);
CREATE INDEX IF NOT EXISTS calls_scope ON calls(scope,at_ms DESC,id DESC);

-- One immutable summary per scope/model from the pre-installation import.
-- No request identifiers or timestamps survive detail expiry.
CREATE TABLE IF NOT EXISTS backfill (
  scope TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  requests INTEGER NOT NULL,
  priced INTEGER NOT NULL,
  unpriced INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  cost REAL NOT NULL,
  PRIMARY KEY(scope,provider,model)
);
