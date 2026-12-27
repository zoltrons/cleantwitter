-- Zero-metadata blind blob store (no timestamps, no IPs, no revision history)
CREATE TABLE IF NOT EXISTS blobs (
  slot TEXT PRIMARY KEY,
  auth_hash TEXT NOT NULL,
  etag TEXT NOT NULL,
  body BLOB NOT NULL
);
