/* ==========================================================================
   Blind E2EE Blob Sync Worker (Cloudflare Workers + D1)
   - Zero user accounts, zero timestamps, zero revision history, zero logs.
   - Stores only (slot, sha256(bearer), etag, opaque ciphertext blob).
   - Optimistic concurrency via standard HTTP ETag / If-Match / If-None-Match.
   ========================================================================== */

const SLOT_RE = /^\/v1\/blob\/([0-9a-f]{32})$/;
const MAX_BODY_BYTES = 131072 + 32; // 128 KiB padded bucket + 16B header + 16B GCM tag
const DEFAULT_MAX_SLOTS = 16;

const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function empty(status, extra = {}) {
  return new Response(null, { status, headers: { ...BASE_HEADERS, ...extra } });
}

function parseBearer(req) {
  const h = req.headers.get("authorization");
  if (!h || !h.startsWith("Bearer ")) return null;
  const token = h.slice(7).trim();
  return token.length >= 32 && token.length <= 128 ? token : null;
}

function normalizeEtag(raw) {
  if (!raw) return null;
  return raw.trim().replace(/^W\//i, "").replace(/^"|"$/g, "");
}

async function sha256Hex(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let hex = "";
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, "0");
  return hex;
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(ab, bb);
  }
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

async function readBoundedBody(req, maxBytes) {
  const contentLength = Number(req.headers.get("content-length") || 0);
  if (contentLength > maxBytes) return { error: 413 };
  if (!req.body) return { error: 400 };

  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { error: 413 };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) return { error: 400 };
  if (chunks.length === 1) return { body: chunks[0] };
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return { body: out };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const match = url.pathname.match(SLOT_RE);
    if (!match) return empty(404);

    if (req.method !== "GET" && req.method !== "PUT" && req.method !== "DELETE") {
      return empty(405, { allow: "GET, PUT, DELETE" });
    }

    const token = parseBearer(req);
    if (!token) return empty(401);

    const slot = match[1];
    const authHash = await sha256Hex(token);
    const db = env.DB;

    if (req.method === "GET") {
      const row = await db
        .prepare("SELECT auth_hash, etag, body FROM blobs WHERE slot = ?")
        .bind(slot)
        .first();
      if (!row) return empty(404);
      if (!timingSafeHexEqual(row.auth_hash, authHash)) return empty(401);

      const inm = normalizeEtag(req.headers.get("if-none-match"));
      if (inm && (inm === "*" || inm === row.etag)) {
        return empty(304, { etag: `"${row.etag}"` });
      }

      const body = row.body instanceof Uint8Array ? row.body : new Uint8Array(row.body);
      return new Response(body, {
        status: 200,
        headers: {
          ...BASE_HEADERS,
          "content-type": "application/octet-stream",
          etag: `"${row.etag}"`,
        },
      });
    }

    if (req.method === "DELETE") {
      const row = await db
        .prepare("SELECT auth_hash FROM blobs WHERE slot = ?")
        .bind(slot)
        .first();
      if (!row) return empty(404);
      if (!timingSafeHexEqual(row.auth_hash, authHash)) return empty(401);

      await db
        .prepare("DELETE FROM blobs WHERE slot = ? AND auth_hash = ?")
        .bind(slot, authHash)
        .run();
      return empty(204);
    }

    // PUT: store or conditionally replace opaque ciphertext blob
    const read = await readBoundedBody(req, MAX_BODY_BYTES);
    if (read.error) return empty(read.error);

    const body = read.body;
    const newEtag = (await sha256Hex(body)).slice(0, 32);
    const ifMatch = normalizeEtag(req.headers.get("if-match"));
    const ifNoneMatch = normalizeEtag(req.headers.get("if-none-match"));

    const existing = await db
      .prepare("SELECT auth_hash, etag FROM blobs WHERE slot = ?")
      .bind(slot)
      .first();

    if (!existing) {
      if (ifMatch) return empty(412);

      const maxSlots = Math.max(1, Number(env.MAX_SLOTS) || DEFAULT_MAX_SLOTS);
      try {
        const ins = await db
          .prepare(
            "INSERT INTO blobs (slot, auth_hash, etag, body) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM blobs) < ? ON CONFLICT(slot) DO NOTHING"
          )
          .bind(slot, authHash, newEtag, body, maxSlots)
          .run();
        if (!ins.meta.changes) {
          const raced = await db.prepare("SELECT slot FROM blobs WHERE slot = ?").bind(slot).first();
          return empty(raced ? 412 : 403);
        }
      } catch {
        return empty(500);
      }
      return empty(200, { etag: `"${newEtag}"` });
    }

    if (!timingSafeHexEqual(existing.auth_hash, authHash)) return empty(401);
    if (ifNoneMatch === "*") return empty(412, { etag: `"${existing.etag}"` });

    if (ifMatch && ifMatch !== "*") {
      const res = await db
        .prepare("UPDATE blobs SET etag = ?, body = ? WHERE slot = ? AND auth_hash = ? AND etag = ?")
        .bind(newEtag, body, slot, authHash, ifMatch)
        .run();
      if (!res?.meta?.changes) return empty(412, { etag: `"${existing.etag}"` });
    } else {
      const res = await db
        .prepare("UPDATE blobs SET etag = ?, body = ? WHERE slot = ? AND auth_hash = ?")
        .bind(newEtag, body, slot, authHash)
        .run();
      if (!res.meta.changes) return empty(412);
    }

    return empty(200, { etag: `"${newEtag}"` });
  },
};
