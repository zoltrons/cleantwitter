# CleanTwitter Blind E2EE Sync Worker

A ~110-line, zero-dependency Cloudflare Worker + D1 backend for CleanTwitter's end-to-end encrypted sync.

- **No accounts or PII:** Clients authenticate with a key-derived Bearer token (stored only as a SHA-256 hash) and an opaque 128-bit hex slot ID.
- **Zero-trust / zero-knowledge:** Clients encrypt with AES-256-GCM + AAD bound to the slot ID, pad every blob to a fixed 64 KiB (128 KiB overflow), and enforce monotonic revision numbers (`rev`) inside the ciphertext to detect server rollback/replay or unexpected wipes.
- **No metadata stored:** The D1 table holds only `(slot, auth_hash, etag, body)` — no timestamps, no IPs, no revision history, and Worker observability logs are disabled.

## Self-host on Cloudflare Free Plan

CleanTwitter comes with a built-in default relay, so self-hosting is optional. To run your own instance:

```sh
cd sync-worker
# 1. Create the D1 database and put its database_id into wrangler.jsonc
cf d1 create --name cleantwitter-sync
# 2. Apply the schema
cf d1 query <DATABASE_ID> --sql 'CREATE TABLE IF NOT EXISTS blobs (slot TEXT PRIMARY KEY, auth_hash TEXT NOT NULL, etag TEXT NOT NULL, body BLOB NOT NULL);'
# 3. Deploy the Worker
bun x wrangler deploy
```

Then open the CleanTwitter popup → **Encrypted Sync (E2EE)** → **Server** → paste your Worker URL (`https://cleantwitter-sync.<subdomain>.workers.dev`), click **New** → **Enable & Sync**, and click **Copy Setup** to pair your second browser.
