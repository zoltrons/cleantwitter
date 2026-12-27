/* ==========================================================================
   CleanTwitter E2EE Sync Core (Zero-Dependency Web Crypto + CRDT-Lite Merge)
   - 256-bit master key -> HKDF-SHA-256 domain-separated subkeys:
       * encKey    (AES-256-GCM 256-bit)
       * slotId    (128-bit hex opaque server path)
       * authToken (256-bit base64url Bearer token; server only stores SHA-256)
   - Fixed-size bucket padding (64 KiB default, 128 KiB overflow) hides activity
     volume, seen-tweet counts, and settings changes from server & observers.
   - Binary seen-tweet packing (8B uint64 tweetId + 4B uint32 timestamp) + gzip
     fits 5,000 seen tweets + all settings comfortably inside a single 64 KiB blob.
   - Conflict-free merge:
       * Settings: per-key Last-Write-Wins (value + timestamp)
       * Seen tweets: set union with max timestamp, 48h TTL, and clear tombstone
   ========================================================================== */

import { DEFAULT_SYNC_ENDPOINT, DEFAULTS, normalizeBlockedLangs } from "./config.js";

export const SYNC_FORMAT_VERSION = 1;
export const SYNC_BUCKET_SMALL = 65536;   // 64 KiB plaintext bucket (standard)
export const SYNC_BUCKET_LARGE = 131072;  // 128 KiB overflow bucket
export const SYNC_HEADER_BYTES = 16;      // 1B ver + 3B flags + 12B IV
export const SYNC_TAG_BYTES = 16;         // AES-GCM 128-bit auth tag
export const MAX_UNPACKED_BYTES = 262144; // 256 KiB defense-in-depth cap
export const MAX_SEEN_IDS = 5000;
export const SEEN_TTL_SEC = 48 * 60 * 60;

const HKDF_SALT = new TextEncoder().encode("cleantwitter-sync-v1");
const INFO_ENC = new TextEncoder().encode("enc-v1");
const INFO_SLOT = new TextEncoder().encode("slot-v1");
const INFO_AUTH = new TextEncoder().encode("auth-v1");
const SETTINGS_KEYS = Object.keys(DEFAULTS);

/* --------------------------------------------------------------------------
   BASE64URL & HEX HELPERS
   -------------------------------------------------------------------------- */
export function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(str) {
  const clean = String(str || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!clean || !/^[A-Za-z0-9+/]+=*$/.test(clean)) {
    throw new Error("Invalid sync key encoding");
  }
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const bin = atob(clean + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/* --------------------------------------------------------------------------
   KEY GENERATION & HKDF SUBKEY DERIVATION
   -------------------------------------------------------------------------- */
export function generateSyncKey() {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  return bytesToBase64Url(raw);
}

export function parseSetupInput(endpointInput, keyInput = "", defaultEndpoint = DEFAULT_SYNC_ENDPOINT) {
  let endpoint = String(endpointInput || "").trim();
  let key = String(keyInput || "").trim();

  // Support pasting "https://worker.example.com#<syncKey>" into either field
  if (key.includes("#") && /^https?:\/\//i.test(key)) {
    const hashIdx = key.indexOf("#");
    endpoint = key.slice(0, hashIdx).trim();
    key = key.slice(hashIdx + 1).trim();
  } else if (endpoint.includes("#")) {
    const hashIdx = endpoint.indexOf("#");
    const fragKey = endpoint.slice(hashIdx + 1).trim();
    endpoint = endpoint.slice(0, hashIdx).trim();
    if (fragKey && !key) key = fragKey;
  }

  if (!endpoint) endpoint = defaultEndpoint;

  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("Invalid endpoint URL");
  }

  const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error("Endpoint must use HTTPS (or http://localhost)");
  }

  // Strip trailing slashes and any accidental /v1/blob/... path suffix
  const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\/v1\/blob(?:\/[0-9a-f]{32})?$/, "");
  const normalizedEndpoint = `${parsed.origin}${cleanPath}`;

  if (key) {
    const raw = base64UrlToBytes(key);
    if (raw.length !== 32) {
      throw new Error("Sync key must be 32 bytes (43 base64url chars)");
    }
  }

  return {
    endpoint: normalizedEndpoint,
    origin: parsed.origin,
    key,
    isCustomEndpoint: normalizedEndpoint !== defaultEndpoint,
  };
}

export async function deriveSyncCredentials(masterKeyB64) {
  const raw = base64UrlToBytes(masterKeyB64);
  if (raw.length !== 32) {
    throw new Error("Sync key must be 32 bytes");
  }

  const baseKey = await crypto.subtle.importKey("raw", raw, "HKDF", false, [
    "deriveKey",
    "deriveBits",
  ]);

  const [encKey, slotBits, authBits] = await Promise.all([
    crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: INFO_ENC },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    ),
    crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: INFO_SLOT },
      baseKey,
      128
    ),
    crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: INFO_AUTH },
      baseKey,
      256
    ),
  ]);

  const slotBytes = new Uint8Array(slotBits);
  const slotId = bytesToHex(slotBytes);
  const authToken = bytesToBase64Url(new Uint8Array(authBits));

  return { encKey, slotId, slotBytes, authToken };
}

/* --------------------------------------------------------------------------
   GZIP COMPRESSION (NATIVE CompressionStream / DecompressionStream)
   -------------------------------------------------------------------------- */
async function pipeStream(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function gzipCompress(bytes) {
  return pipeStream(bytes, new CompressionStream("gzip"));
}

function gzipDecompress(bytes) {
  return pipeStream(bytes, new DecompressionStream("gzip"));
}

/* --------------------------------------------------------------------------
   BINARY PACKING + CONSTANT-SIZE BUCKET PADDING + AES-256-GCM ENVELOPE
   Raw payload before gzip:
     [4B uint32be jsonLen][UTF-8 JSON meta][N * 12B seen (8B uint64be id + 4B uint32be ts)]
   Padded plaintext before AES-GCM:
     [4B uint32be compLen][gzip(rawPayload)][random padding to 64 KiB or 128 KiB]
   Wire ciphertext:
     [1B version=1][3B reserved=0][12B random IV][AES-GCM(padded, AAD=header[0..4]||slotBytes)]
   -------------------------------------------------------------------------- */
export function packStatePayload(state) {
  const metaJson = JSON.stringify({
    v: SYNC_FORMAT_VERSION,
    rev: Math.max(0, Math.floor(Number(state.rev) || 0)),
    settings: state.settings || {},
    seenClearedAt: Math.max(0, Math.floor(Number(state.seenClearedAt) || 0)),
  });
  const metaBytes = new TextEncoder().encode(metaJson);

  const validSeen = [];
  if (Array.isArray(state.seen)) {
    for (let i = 0; i < state.seen.length && validSeen.length < MAX_SEEN_IDS; i++) {
      const pair = state.seen[i];
      if (!Array.isArray(pair) || typeof pair[0] !== "string" || typeof pair[1] !== "number") continue;
      if (!/^\d{1,20}$/.test(pair[0])) continue;
      try {
        const idBig = BigInt(pair[0]);
        if (idBig <= 0n || idBig > 0xffffffffffffffffn) continue;
        const ts = Math.max(0, Math.min(0xffffffff, Math.floor(pair[1])));
        validSeen.push([idBig, ts]);
      } catch {}
    }
  }

  const out = new Uint8Array(4 + metaBytes.length + validSeen.length * 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, metaBytes.length, false);
  out.set(metaBytes, 4);

  let offset = 4 + metaBytes.length;
  for (let i = 0; i < validSeen.length; i++) {
    view.setBigUint64(offset, validSeen[i][0], false);
    view.setUint32(offset + 8, validSeen[i][1], false);
    offset += 12;
  }

  return out;
}

export function unpackStatePayload(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4 || bytes.length > MAX_UNPACKED_BYTES) {
    throw new Error("Corrupted sync payload");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLen = view.getUint32(0, false);
  if (metaLen === 0 || metaLen > 65536 || 4 + metaLen > bytes.length) {
    throw new Error("Invalid sync payload header");
  }
  const remaining = bytes.length - 4 - metaLen;
  if (remaining % 12 !== 0) {
    throw new Error("Invalid seen record alignment");
  }

  const metaJson = new TextDecoder().decode(bytes.subarray(4, 4 + metaLen));
  const meta = JSON.parse(metaJson);
  if (!meta || meta.v !== SYNC_FORMAT_VERSION) {
    throw new Error(`Unsupported sync format version: ${meta?.v}`);
  }

  const seen = [];
  const count = Math.min(remaining / 12, MAX_SEEN_IDS);
  let offset = 4 + metaLen;
  for (let i = 0; i < count; i++) {
    const id = view.getBigUint64(offset, false).toString();
    const ts = view.getUint32(offset + 8, false);
    seen.push([id, ts]);
    offset += 12;
  }

  return {
    v: SYNC_FORMAT_VERSION,
    rev: Math.max(0, Math.floor(Number(meta.rev) || 0)),
    settings: meta.settings && typeof meta.settings === "object" ? meta.settings : {},
    seenClearedAt: Math.max(0, Math.floor(Number(meta.seenClearedAt) || 0)),
    seen,
  };
}

/** Zero-trust rollback check: reject any server blob older than our last authenticated revision. */
export function assertNoRollback(remoteRev, lastKnownRev) {
  const r = Math.max(0, Math.floor(Number(remoteRev) || 0));
  const known = Math.max(0, Math.floor(Number(lastKnownRev) || 0));
  if (known > 0 && r < known) {
    throw new Error(`Server rollback detected (remote rev ${r} < local rev ${known})`);
  }
}

function buildAad(versionByte, slotBytes) {
  const aad = new Uint8Array(4 + slotBytes.length);
  aad[0] = versionByte;
  aad.set(slotBytes, 4);
  return aad;
}

export async function encryptSyncState(state, creds) {
  const raw = packStatePayload(state);
  const compressed = await gzipCompress(raw);

  const needed = 4 + compressed.length;
  let bucketSize;
  if (needed <= SYNC_BUCKET_SMALL) {
    bucketSize = SYNC_BUCKET_SMALL;
  } else if (needed <= SYNC_BUCKET_LARGE) {
    bucketSize = SYNC_BUCKET_LARGE;
  } else {
    throw new Error("Sync payload exceeds maximum 128 KiB bucket");
  }

  const padded = new Uint8Array(bucketSize);
  new DataView(padded.buffer).setUint32(0, compressed.length, false);
  padded.set(compressed, 4);
  // Fill trailing padding with random bytes (Web Crypto caps getRandomValues at 65536 bytes/call)
  let padPos = needed;
  while (padPos < bucketSize) {
    const chunk = Math.min(65536, bucketSize - padPos);
    crypto.getRandomValues(padded.subarray(padPos, padPos + chunk));
    padPos += chunk;
  }

  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const aad = buildAad(SYNC_FORMAT_VERSION, creds.slotBytes);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
    creds.encKey,
    padded
  );
  const cipherBytes = new Uint8Array(cipherBuf);

  const wire = new Uint8Array(SYNC_HEADER_BYTES + cipherBytes.length);
  wire[0] = SYNC_FORMAT_VERSION;
  // wire[1..3] reserved 0
  wire.set(iv, 4);
  wire.set(cipherBytes, SYNC_HEADER_BYTES);
  return wire;
}

export async function decryptSyncState(wireBytes, creds) {
  const wire = wireBytes instanceof Uint8Array ? wireBytes : new Uint8Array(wireBytes);
  if (wire.length < SYNC_HEADER_BYTES + SYNC_TAG_BYTES + 4) {
    throw new Error("Encrypted sync blob too short");
  }
  const version = wire[0];
  if (version !== SYNC_FORMAT_VERSION) {
    throw new Error(`Unsupported envelope version: ${version}`);
  }

  const iv = wire.subarray(4, 16);
  const cipher = wire.subarray(16);
  const aad = buildAad(version, creds.slotBytes);

  let paddedBuf;
  try {
    paddedBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
      creds.encKey,
      cipher
    );
  } catch {
    throw new Error("Decryption failed (wrong sync key or tampered data)");
  }

  const padded = new Uint8Array(paddedBuf);
  const compLen = new DataView(padded.buffer).getUint32(0, false);
  if (compLen === 0 || 4 + compLen > padded.length) {
    throw new Error("Corrupted padded length");
  }

  const raw = await gzipDecompress(padded.subarray(4, 4 + compLen));
  return unpackStatePayload(raw);
}

/* --------------------------------------------------------------------------
   CONFLICT-FREE MERGE (PER-KEY LWW SETTINGS + G-SET SEEN TWEETS WITH TOMBSTONE)
   -------------------------------------------------------------------------- */
function normalizeSettingValue(key, val) {
  if (key === "theme") {
    return val === "dim" || val === "lights-out" || val === "native" ? val : DEFAULTS.theme;
  }
  if (key === "blockedLangs") {
    return normalizeBlockedLangs(val);
  }
  if (typeof DEFAULTS[key] === "boolean") {
    return Boolean(val);
  }
  return DEFAULTS[key];
}

export function valuesEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  return false;
}

/** Build per-key LWW map from flat settings + per-key timestamp map. */
export function toLwwSettings(flatSettings, timestamps = {}, fallbackTs = 0) {
  const merged = { ...DEFAULTS, ...(flatSettings || {}) };
  const out = {};
  for (const key of SETTINGS_KEYS) {
    const t = typeof timestamps[key] === "number" && timestamps[key] >= 0 ? timestamps[key] : fallbackTs;
    out[key] = { v: normalizeSettingValue(key, merged[key]), t };
  }
  return out;
}

/** Flatten per-key LWW map back to CleanTwitter's settings object + timestamps map. */
export function fromLwwSettings(lwwMap) {
  const settings = { ...DEFAULTS, blockedLangs: [] };
  const timestamps = {};
  for (const key of SETTINGS_KEYS) {
    const cell = lwwMap?.[key];
    if (cell && typeof cell === "object" && "v" in cell) {
      settings[key] = normalizeSettingValue(key, cell.v);
      timestamps[key] = typeof cell.t === "number" && cell.t >= 0 ? cell.t : 0;
    } else {
      timestamps[key] = 0;
    }
  }
  return { settings, timestamps };
}

export function mergeLwwSettings(localLww, remoteLww) {
  const merged = {};
  let localChanged = false;
  let remoteChanged = false;

  for (const key of SETTINGS_KEYS) {
    const loc = localLww?.[key] || { v: DEFAULTS[key], t: 0 };
    const rem = remoteLww?.[key];

    if (!rem || typeof rem !== "object" || !("v" in rem)) {
      merged[key] = { v: normalizeSettingValue(key, loc.v), t: loc.t || 0 };
      if (loc.t > 0) remoteChanged = true;
      continue;
    }

    const locVal = normalizeSettingValue(key, loc.v);
    const remVal = normalizeSettingValue(key, rem.v);
    const locT = typeof loc.t === "number" ? loc.t : 0;
    const remT = typeof rem.t === "number" ? rem.t : 0;

    if (remT > locT) {
      merged[key] = { v: remVal, t: remT };
      if (!valuesEqual(locVal, remVal)) localChanged = true;
    } else if (locT > remT) {
      merged[key] = { v: locVal, t: locT };
      if (!valuesEqual(locVal, remVal)) remoteChanged = true;
    } else {
      // Equal timestamps: deterministic tie-break (keep local to avoid flip-flopping)
      merged[key] = { v: locVal, t: locT };
    }
  }

  return { merged, localChanged, remoteChanged };
}

export function mergeSeenEntries(localEntries, localClearedAt, remoteEntries, remoteClearedAt, nowSec = Math.floor(Date.now() / 1000)) {
  const clearedAt = Math.max(
    Math.floor(Number(localClearedAt) || 0),
    Math.floor(Number(remoteClearedAt) || 0)
  );
  const minTs = Math.max(nowSec - SEEN_TTL_SEC, clearedAt);

  const map = new Map();
  const addList = (list) => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (!Array.isArray(e) || typeof e[0] !== "string" || typeof e[1] !== "number") continue;
      if (!/^\d{1,20}$/.test(e[0])) continue;
      const ts = Math.floor(e[1]);
      if (ts <= minTs) continue;
      const prev = map.get(e[0]);
      if (prev === undefined || ts > prev) map.set(e[0], ts);
    }
  };

  addList(localEntries);
  addList(remoteEntries);

  const entries = [...map.entries()];
  entries.sort((a, b) => a[1] - b[1]); // newest last (matches runtime.js & page-hook.js)
  const trimmed = entries.length > MAX_SEEN_IDS ? entries.slice(-MAX_SEEN_IDS) : entries;

  return { entries: trimmed, clearedAt };
}

export function seenSetsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return false;
  }
  return true;
}

export function mergeSyncStates(localState, remoteState, nowSec = Math.floor(Date.now() / 1000)) {
  const { merged: settings, localChanged: settingsLocalChanged, remoteChanged: settingsRemoteChanged } =
    mergeLwwSettings(localState.settings, remoteState?.settings);

  const { entries: seen, clearedAt: seenClearedAt } = mergeSeenEntries(
    localState.seen,
    localState.seenClearedAt,
    remoteState?.seen,
    remoteState?.seenClearedAt,
    nowSec
  );

  // Normalize local/remote seen for comparison after TTL + clear tombstone
  const localNorm = mergeSeenEntries(localState.seen, localState.seenClearedAt, [], 0, nowSec);
  const remoteNorm = remoteState
    ? mergeSeenEntries(remoteState.seen, remoteState.seenClearedAt, [], 0, nowSec)
    : { entries: [], clearedAt: 0 };

  const seenLocalChanged =
    seenClearedAt !== localNorm.clearedAt || !seenSetsEqual(seen, localNorm.entries);
  const seenRemoteChanged =
    !remoteState ||
    seenClearedAt !== remoteNorm.clearedAt ||
    !seenSetsEqual(seen, remoteNorm.entries);

  return {
    merged: {
      v: SYNC_FORMAT_VERSION,
      rev: Math.max(Number(localState.rev) || 0, Number(remoteState?.rev) || 0),
      settings,
      seen,
      seenClearedAt,
    },
    localChanged: settingsLocalChanged || seenLocalChanged,
    remoteChanged: settingsRemoteChanged || seenRemoteChanged,
  };
}
