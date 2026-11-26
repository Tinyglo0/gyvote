CREATE TABLE IF NOT EXISTS sessions (
  id             TEXT PRIMARY KEY,
  code           TEXT NOT NULL UNIQUE,
  status         TEXT NOT NULL DEFAULT 'idle'
                 CHECK (status IN ('idle', 'voting', 'prolonged', 'stopped', 'results')),
  host_secret    TEXT NOT NULL,
  is_locked      INTEGER NOT NULL DEFAULT 0 CHECK (is_locked IN (0, 1)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  voting_ends_at TEXT NULL DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS votes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  voter_id    TEXT NOT NULL,
  choice      TEXT NOT NULL CHECK (choice IN ('pour', 'contre', 'abstention')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (session_id, voter_id),
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_votes_session ON votes(session_id);

CREATE TABLE IF NOT EXISTS history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  numero      INTEGER NOT NULL,
  pour        INTEGER NOT NULL DEFAULT 0,
  contre      INTEGER NOT NULL DEFAULT 0,
  abstention  INTEGER NOT NULL DEFAULT 0,
  total       INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (session_id, numero),
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_history_session ON history(session_id);
