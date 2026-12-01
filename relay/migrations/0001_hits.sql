-- Daily counts of the Mac app's update checks, no identities. kind: new (first check of a fresh
-- install), check (daily check = one install in use that day), manual (Check for Updates…).
CREATE TABLE IF NOT EXISTS hits (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  arch TEXT NOT NULL DEFAULT '',
  since TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind, version, os, arch, since, country)
);
