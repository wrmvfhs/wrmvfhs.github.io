CREATE TABLE IF NOT EXISTS votes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  voter_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(slug, voter_hash)
);

CREATE INDEX IF NOT EXISTS idx_votes_slug ON votes(slug);

CREATE TABLE IF NOT EXISTS suggestion_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_suggestion_submissions_ip_time
  ON suggestion_submissions(ip_hash, created_at);

CREATE TABLE IF NOT EXISTS admin_submissions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('new', 'edit', 'duplicate')),
  slug TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'resolved')),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_submissions_status
  ON admin_submissions(status, created_at);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
