-- The whole data model of portfolioviz: data/portfolio.db, created by scripts/sqlite-install.sh.
-- scripts/db.py is the only code that opens it. Columns named like the CSV headers they replaced
-- (camelCase where Parqet's schema was), so a table serves as that CSV again unchanged — see
-- scripts/api.py. Row order is insertion order (rowid) wherever the order was meaningful.

PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '4');   -- db.py SCHEMA_VERSION

-- ---------- settings: was config.json (portfolio '') and private-profiles/<p>/profile.json ----------
-- value is JSON. A portfolio's keys override the global ones (flat, shallow), except currency.
-- label and type live in `portfolio`, not here.
CREATE TABLE IF NOT EXISTS setting (
  portfolio TEXT NOT NULL DEFAULT '',
  key     TEXT NOT NULL,
  value   TEXT NOT NULL,
  PRIMARY KEY (portfolio, key)
);

-- ---------- registry: shared by every portfolio ----------
CREATE TABLE IF NOT EXISTS instrument (
  id       TEXT PRIMARY KEY,                 -- equal to the ISIN for a security
  isin     TEXT NOT NULL DEFAULT '',
  slug     TEXT NOT NULL UNIQUE,
  name     TEXT NOT NULL DEFAULT '',
  display  TEXT NOT NULL DEFAULT '',
  type     TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT '',
  sector   TEXT NOT NULL DEFAULT '',
  note     TEXT NOT NULL DEFAULT ''
);

-- one row per instrument: no fallback, no priority
CREATE TABLE IF NOT EXISTS price_source (
  id             TEXT PRIMARY KEY REFERENCES instrument (id) ON DELETE CASCADE,
  source         TEXT NOT NULL DEFAULT '',     -- yahoo | manual
  symbol         TEXT NOT NULL DEFAULT '',
  quote_currency TEXT NOT NULL DEFAULT '',
  fx_symbol      TEXT NOT NULL DEFAULT '',
  note           TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sector_color (
  sector TEXT PRIMARY KEY,
  hue    TEXT NOT NULL DEFAULT '',
  sat    TEXT NOT NULL DEFAULT ''
);

-- a company logo per instrument (scripts/logos.py): SVG text, shown by the page only as an image
-- (never inlined, so a script in one never runs). source: 'wikidata' (fetched, file name in
-- `file`) or 'manual' (set by hand, which a fetch never replaces).
CREATE TABLE IF NOT EXISTS logo (
  id      TEXT PRIMARY KEY REFERENCES instrument (id) ON DELETE CASCADE,
  svg     TEXT NOT NULL,
  source  TEXT NOT NULL CHECK (source IN ('wikidata', 'manual')),
  file    TEXT NOT NULL DEFAULT '',
  updated TEXT NOT NULL
);

-- ---------- prices: derived, reproducible from price_source ----------
-- close in the portfolio currency, converted on write; close_raw the untouched quote
CREATE TABLE IF NOT EXISTS price (
  id             TEXT NOT NULL REFERENCES instrument (id) ON DELETE CASCADE,
  date           TEXT NOT NULL,
  close          REAL NOT NULL,
  close_raw      REAL,
  quote_currency TEXT NOT NULL DEFAULT '',
  source         TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (id, date)
) WITHOUT ROWID;

-- the freshest close per instrument (was gen_prices/_latest.csv)
CREATE VIEW IF NOT EXISTS latest_close AS
  SELECT p.id, p.date, p.close, p.source
  FROM price p
  JOIN (SELECT id, MAX(date) AS date FROM price GROUP BY id) m ON m.id = p.id AND m.date = p.date;

-- a price fresher than any close, kept apart from the closes (was gen_prices/_live.csv)
CREATE TABLE IF NOT EXISTS live_price (
  id             TEXT PRIMARY KEY REFERENCES instrument (id) ON DELETE CASCADE,
  date           TEXT NOT NULL,
  at             TEXT NOT NULL,
  price          REAL NOT NULL,
  price_raw      REAL,
  quote_currency TEXT NOT NULL DEFAULT '',
  source         TEXT NOT NULL DEFAULT ''
);

-- daily rates per Yahoo FX symbol, e.g. EURUSD=X (was gen_fx/<PAIR>.csv)
CREATE TABLE IF NOT EXISTS fx_rate (
  pair TEXT NOT NULL,
  date TEXT NOT NULL,
  rate REAL NOT NULL,
  PRIMARY KEY (pair, date)
) WITHOUT ROWID;

-- ---------- portfolios: was private-profiles/<p>/ ----------
-- id: pid1, pid2, … — a running number (meta's portfolio_seq), never reused; what URLs, scripts and
-- tokens know it by. label: what the page shows.
-- type: normal — a regular portfolio, editable: Trade Republic imports, CSV pastes and hand
-- entries (import_tr.py, import_csv.py, manual_tx.py), any of them changed later; game — no past
-- to edit, only trades now under trading-rules.md (trade.py), its cash moved by
-- manage-portfolios.py. ai_access: what an API token (server.py) may do on it — 0 nothing, 1 read,
-- 2 read and write; an agent's trade.py session trades only with 2. public: whether every other logged-in user may view it —
-- all of it, read only.
CREATE TABLE IF NOT EXISTS portfolio (
  id       TEXT PRIMARY KEY,
  label    TEXT NOT NULL,
  type     TEXT NOT NULL CHECK (type IN ('normal', 'game')),
  ai_access INTEGER NOT NULL DEFAULT 0,
  public    INTEGER NOT NULL DEFAULT 0
);

-- A portfolio's source of truth (a game's too — its trades are hand-entered rows): every Trade
-- Republic row imported (origin 'tr', kept even when deleted on the page, so a re-import does not
-- revive it) and every hand-entered or traded
-- row (origin 'manual'), and every row pasted in the Portfolioviz CSV format (origin 'csv',
-- import_csv.py). `data` is the row as JSON, every column of the export kept. A pasted row starts
-- unverified (`verified` 0) until accepted on the page, and until then can be rolled back.
CREATE TABLE IF NOT EXISTS ledger (
  portfolio      TEXT NOT NULL REFERENCES portfolio (id) ON DELETE CASCADE,
  transaction_id TEXT NOT NULL,
  origin         TEXT NOT NULL CHECK (origin IN ('tr', 'manual', 'csv')),
  datetime       TEXT NOT NULL,
  deleted        INTEGER NOT NULL DEFAULT 0,
  verified       INTEGER NOT NULL DEFAULT 1,
  data           TEXT NOT NULL,
  PRIMARY KEY (portfolio, transaction_id)
);

-- An agent's notes on the portfolio it works on (notes.py, server.py's /notes): memory and the
-- owner's brief (overwritten), the journal (only appended to), and the strategy — every save a new
-- version with its reason, so how it changed stays readable.
CREATE TABLE IF NOT EXISTS agent_note (
  portfolio TEXT NOT NULL REFERENCES portfolio (id) ON DELETE CASCADE,
  name      TEXT NOT NULL CHECK (name IN ('memory', 'brief')),
  text      TEXT NOT NULL,
  updated   TEXT NOT NULL,
  PRIMARY KEY (portfolio, name)
);
CREATE TABLE IF NOT EXISTS agent_journal (
  portfolio TEXT NOT NULL REFERENCES portfolio (id) ON DELETE CASCADE,
  at        TEXT NOT NULL,
  text      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_journal_portfolio ON agent_journal (portfolio, at);
CREATE TABLE IF NOT EXISTS strategy_version (
  portfolio TEXT NOT NULL REFERENCES portfolio (id) ON DELETE CASCADE,
  version   INTEGER NOT NULL,
  text      TEXT NOT NULL,
  reason    TEXT NOT NULL,
  saved     TEXT NOT NULL,
  PRIMARY KEY (portfolio, version)
);

-- What the page reads: what import_tr.py rebuilt from
-- the ledger. Numbers stay text, exactly as written, so the page reads what it always read.
CREATE TABLE IF NOT EXISTS position (
  portfolio TEXT NOT NULL REFERENCES portfolio (id) ON DELETE CASCADE,
  depot TEXT, name TEXT, identifier TEXT, assetType TEXT, isSold TEXT, shares TEXT,
  currency TEXT, currentValue TEXT, purchaseValue TEXT, lastPriceDate TEXT, lastPrice TEXT,
  realizedGainNet TEXT, unrealizedGainNet TEXT, earliestActivityDate TEXT, activityCount TEXT
);
CREATE INDEX IF NOT EXISTS position_portfolio ON position (portfolio);

CREATE TABLE IF NOT EXISTS activity (
  portfolio TEXT NOT NULL REFERENCES portfolio (id) ON DELETE CASCADE,
  depot TEXT, name TEXT, identifier TEXT, type TEXT, datetime TEXT, shares TEXT, price TEXT,
  amount TEXT, amountNet TEXT, fee TEXT, tax TEXT, realizedGains TEXT, realizedGainsNet TEXT,
  currency TEXT, transactionId TEXT, verified TEXT
);
CREATE INDEX IF NOT EXISTS activity_portfolio ON activity (portfolio);

-- each booking's effect on its depot's cash (manual portfolios only)
CREATE TABLE IF NOT EXISTS cash (
  portfolio TEXT NOT NULL REFERENCES portfolio (id) ON DELETE CASCADE,
  depot TEXT, datetime TEXT, date TEXT, kind TEXT, amount TEXT, transactionId TEXT, verified TEXT
);
CREATE INDEX IF NOT EXISTS cash_portfolio ON cash (portfolio);

-- ---------- access: who may see and change which portfolio (server.py's login) ----------
-- Not a portfolio's own and not the registry: people, managed by scripts/manage-users.py and the
-- login page's "Create user", with an invite. pw_hash is scrypt (see db.hash_password).
CREATE TABLE IF NOT EXISTS user (
  name    TEXT PRIMARY KEY,
  pw_hash TEXT NOT NULL,
  created TEXT NOT NULL,
  default_portfolio TEXT REFERENCES portfolio (id) ON DELETE SET NULL   -- the user's "Make default"
);

-- what a user may open; can_write for its changes (rename, import, transactions)
CREATE TABLE IF NOT EXISTS user_portfolio (
  user      TEXT NOT NULL REFERENCES user (name) ON DELETE CASCADE,
  portfolio TEXT NOT NULL REFERENCES portfolio (id) ON DELETE CASCADE,
  can_write INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (user, portfolio)
);

-- one row per logged-in browser; the cookie holds the token, this only its sha256
CREATE TABLE IF NOT EXISTS session (
  token_hash TEXT PRIMARY KEY,
  user       TEXT NOT NULL REFERENCES user (name) ON DELETE CASCADE,
  expires    TEXT NOT NULL
);

-- what "Create user" on the login page asks for: one use, from manage-users.py invite, handed over
-- offline; only its sha256 is kept. used_by is plain text, so the record outlives the user.
CREATE TABLE IF NOT EXISTS invite (
  token_hash TEXT PRIMARY KEY,
  created    TEXT NOT NULL,
  expires    TEXT NOT NULL,
  used_at    TEXT,
  used_by    TEXT
);

-- a user's API tokens, for scripts and AI (server.py's Authorization: Bearer): made on a portfolio's
-- Config tab and bound to that portfolio alone, looked up by their sha256, and kept as they are too
-- (token) so their user can copy one again from the page. What a token may do is its portfolio's
-- ai_access; can_write is unused since schema 13, when that moved there. One with no portfolio
-- (made before tokens were bound) is refused.
CREATE TABLE IF NOT EXISTS api_token (
  token_hash TEXT PRIMARY KEY,
  user       TEXT NOT NULL REFERENCES user (name) ON DELETE CASCADE,
  label      TEXT NOT NULL,
  created    TEXT NOT NULL,
  last_used  TEXT,
  token      TEXT,
  portfolio  TEXT REFERENCES portfolio (id) ON DELETE CASCADE,
  can_write  INTEGER NOT NULL DEFAULT 0
);
