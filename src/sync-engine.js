/* ==========================================================================
   CleanTwitter Background E2EE Sync Engine
   - Runs strictly on-demand (alarms, startup, debounced dirty flush, popup).
   - Zero background polling when disabled; preserves 0 MB RAM when idle.
   - Standard HTTP GET/PUT/DELETE with ETag/If-Match/Bearer works with the
     bundled Cloudflare Worker + D1 backend or any compatible HTTP blob store.
   ========================================================================== */

import {
  DEFAULT_SYNC_ENDPOINT,
  DEFAULTS,
  DNR_RULESET_ID,
  SEEN_LOCAL_KEY,
  SETTINGS_META_KEY,
  STORAGE_KEY,
  SYNC_CONFIG_KEY,
  normalizeBlockedLangs,
} from "./config.js";
import {
  assertNoRollback,
  decryptSyncState,
  deriveSyncCredentials,
  encryptSyncState,
  fromLwwSettings,
  mergeSeenEntries,
  mergeSyncStates,
  parseSetupInput,
  seenSetsEqual,
  toLwwSettings,
  valuesEqual,
} from "./sync-core.js";

const ALARM_PERIODIC = "ct_sync_periodic";
const ALARM_DEBOUNCE = "ct_sync_debounce";
const PERIODIC_MIN_MINUTES = 15;
const PERIODIC_JITTER_MINUTES = 6;
const DEBOUNCE_SETTINGS_MIN = 0.25; // 15s (batches rapid popup toggles)
const DEBOUNCE_SEEN_MIN = 1;        // 60s (hides per-tweet timing)
const MIN_AUTO_PUSH_INTERVAL_MS = 3 * 60 * 1000;
const MAX_CONFLICT_RETRIES = 3;
const SETTINGS_KEYS = Object.keys(DEFAULTS);

const DEFAULT_SYNC_CONFIG = Object.freeze({
  enabled: false,
  endpoint: DEFAULT_SYNC_ENDPOINT,
  key: "",
  lastEtag: null,
  lastRev: 0,
  lastSyncAt: 0,
  lastAutoPushAt: 0,
  lastError: null,
  lastOp: null,
  lastSummary: "",
  dirty: false,
  localChangeSeq: 0,
});

let syncInFlight = null;
let syncPhase = null;
let phaseSeq = 0;
let localWriteQueue = Promise.resolve();
let syncGeneration = 0;

// Only local transactions are serialized. A slow relay must never block edits or clears.
function localTransaction(work) {
  const job = localWriteQueue.then(work);
  localWriteQueue = job.catch(() => {});
  return job;
}

function getAlarmScheduledTime(name) {
  return new Promise((resolve) => {
    try {
      if (!chrome.alarms?.get) {
        resolve(0);
        return;
      }
      chrome.alarms.get(name, (alarm) => {
        if (chrome.runtime?.lastError || !alarm) resolve(0);
        else resolve(Number(alarm.scheduledTime) || 0);
      });
    } catch {
      resolve(0);
    }
  });
}

function broadcastSyncState(status) {
  try {
    if (typeof chrome !== "undefined" && typeof chrome.runtime?.sendMessage === "function") {
      chrome.runtime.sendMessage({ type: "CT_SYNC_STATE", status }, () => {
        void chrome.runtime?.lastError;
      });
    }
  } catch {}
}

function setSyncPhase(phase, cfgOverride) {
  syncPhase = phase;
  const seq = ++phaseSeq;
  buildStatus(cfgOverride)
    .then((st) => {
      if (seq === phaseSeq && syncInFlight) broadcastSyncState(st);
    })
    .catch(() => {});
}

function countPulledDelta(localState, mergedState) {
  let settingsPulled = 0;
  for (const key of SETTINGS_KEYS) {
    if (!valuesEqual(localState.settings?.[key]?.v, mergedState.settings?.[key]?.v)) {
      settingsPulled++;
    }
  }
  const localIds = new Set((localState.seen || []).map((e) => e[0]));
  let seenPulled = 0;
  for (const e of mergedState.seen || []) {
    if (!localIds.has(e[0])) seenPulled++;
  }
  return { settingsPulled, seenPulled };
}

function formatPulledSummary(settingsPulled, seenPulled, rev) {
  const parts = [];
  if (settingsPulled > 0) parts.push(`${settingsPulled} ${settingsPulled === 1 ? "setting" : "settings"}`);
  if (seenPulled > 0) parts.push(`${seenPulled} seen`);
  if (parts.length > 0) return `Pulled ${parts.join(", ")}`;
  return rev ? `Pulled rev ${rev}` : "Pulled remote changes";
}

function storageGet(area, keys) {
  return new Promise((resolve, reject) => {
    area.get(keys, (res) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(res);
    });
  });
}

function storageSet(obj) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(obj, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

function hasHostPermission(origin) {
  return new Promise((resolve) => {
    try {
      if (!chrome.permissions?.contains) {
        resolve(true);
        return;
      }
      chrome.permissions.contains({ origins: [`${origin}/*`] }, (granted) => {
        resolve(Boolean(!chrome.runtime?.lastError && granted));
      });
    } catch {
      resolve(false);
    }
  });
}

function stripEtag(raw) {
  if (!raw) return null;
  return raw.trim().replace(/^W\//i, "").replace(/^"|"$/g, "") || null;
}

async function readSyncConfig() {
  const res = await storageGet(chrome.storage.local, SYNC_CONFIG_KEY);
  const raw = res[SYNC_CONFIG_KEY] || {};
  return {
    ...DEFAULT_SYNC_CONFIG,
    ...raw,
    endpoint: raw.endpoint || DEFAULT_SYNC_ENDPOINT,
  };
}

function writeSyncConfig(patch) {
  return localTransaction(async () => {
    const next = { ...await readSyncConfig(), ...patch };
    await storageSet({ [SYNC_CONFIG_KEY]: next });
    return next;
  });
}

async function saveLocalEdit(values) {
  const cur = await readSyncConfig();
  await storageSet({
    ...values,
    [SYNC_CONFIG_KEY]: { ...cur, dirty: true, localChangeSeq: cur.localChangeSeq + 1 },
  });
}

async function readLocalSeen() {
  const res = await storageGet(chrome.storage.local, SEEN_LOCAL_KEY);
  const raw = res[SEEN_LOCAL_KEY];
  const entries = Array.isArray(raw?.entries) ? raw.entries : [];
  const clearedAt = Math.max(0, Math.floor(Number(raw?.clearedAt) || 0));
  return mergeSeenEntries(entries, clearedAt, [], 0);
}

async function readLocalSettings() {
  const local = await storageGet(chrome.storage.local, [STORAGE_KEY, SETTINGS_META_KEY]);
  // Import pre-local versions once. Never write new preferences to browser account sync.
  let saved = local[STORAGE_KEY];
  if (!saved && chrome.storage.sync?.get) {
    saved = (await storageGet(chrome.storage.sync, STORAGE_KEY).catch(() => ({})))[STORAGE_KEY];
  }
  const flat = { ...DEFAULTS, ...saved, blockedLangs: normalizeBlockedLangs(saved?.blockedLangs) };
  const meta = local[SETTINGS_META_KEY];
  const updatedAt = { ...meta?.updatedAt };
  for (const key of SETTINGS_KEYS) {
    if (!valuesEqual(flat[key], meta?.snapshot?.[key] ?? DEFAULTS[key])) updatedAt[key] = Date.now();
  }
  if (!local[STORAGE_KEY] || !meta) {
    await storageSet({ [STORAGE_KEY]: flat, [SETTINGS_META_KEY]: { updatedAt, snapshot: flat } });
  }
  return toLwwSettings(flat, updatedAt);
}

function settingsValues(lww) {
  const { settings, timestamps } = fromLwwSettings(lww);
  return {
    [STORAGE_KEY]: settings,
    [SETTINGS_META_KEY]: { updatedAt: timestamps, snapshot: settings },
  };
}

async function saveSettings(patch) {
  const changed = await localTransaction(async () => {
    const current = await readLocalSettings();
    const now = Date.now();
    let updated = false;
    for (const key of SETTINGS_KEYS) {
      if (!Object.hasOwn(patch, key)) continue;
      const val = key === "blockedLangs" ? normalizeBlockedLangs(patch[key]) : patch[key];
      if (!valuesEqual(current[key].v, val)) {
        current[key] = { v: val, t: Math.max(now, current[key].t + 1) };
        updated = true;
      }
    }
    if (updated) await saveLocalEdit(settingsValues(current));
    return updated;
  });
  if (changed) await scheduleDebouncedSync(DEBOUNCE_SETTINGS_MIN);
  return { ok: true };
}

async function syncPrivacyRuleset(enabled) {
  await chrome.declarativeNetRequest.updateEnabledRulesets(
    enabled ? { enableRulesetIds: [DNR_RULESET_ID] } : { disableRulesetIds: [DNR_RULESET_ID] }
  );
}

async function schedulePeriodicAlarm(enabled) {
  try {
    if (!chrome.alarms) return;
    if (!enabled) {
      await Promise.all([
        Promise.resolve(chrome.alarms.clear(ALARM_PERIODIC)),
        Promise.resolve(chrome.alarms.clear(ALARM_DEBOUNCE)),
      ]);
      return;
    }
    // Jittered one-shot alarm re-armed after every tick to blur timing cadence
    const delayInMinutes = PERIODIC_MIN_MINUTES + Math.random() * PERIODIC_JITTER_MINUTES;
    await Promise.resolve(chrome.alarms.create(ALARM_PERIODIC, { delayInMinutes }));
  } catch {}
}

async function scheduleDebouncedSync(delayMinutes) {
  const cfg = await readSyncConfig();
  if (!cfg.enabled || !cfg.endpoint || !cfg.key) return;
  try {
    if (!chrome.alarms) return;
    const elapsed = Date.now() - (cfg.lastAutoPushAt || 0);
    const minWaitMin =
      delayMinutes >= DEBOUNCE_SEEN_MIN && elapsed < MIN_AUTO_PUSH_INTERVAL_MS
        ? Math.max(delayMinutes, (MIN_AUTO_PUSH_INTERVAL_MS - elapsed) / 60000)
        : delayMinutes;
    await Promise.resolve(chrome.alarms.create(ALARM_DEBOUNCE, { delayInMinutes: Math.max(0.25, minWaitMin) }));
    const seq = ++phaseSeq;
    const st = await buildStatus(cfg);
    if (seq === phaseSeq) broadcastSyncState(st);
  } catch {}
}

async function readLocalState() {
  const [settings, history, config] = await Promise.all([
    readLocalSettings(), readLocalSeen(), readSyncConfig(),
  ]);
  return {
    state: { v: 1, settings, seen: history.entries, seenClearedAt: history.clearedAt },
    config,
  };
}

async function runSyncCycle({ isAuto = false, setup } = {}) {
  const generation = syncGeneration;
  const cancelled = () => generation !== syncGeneration;
  const prev = await localTransaction(readSyncConfig);
  if (cancelled() || (!setup && !prev.enabled)) return buildStatus(undefined, false);

  try {
    const parsed = parseSetupInput(setup?.endpoint ?? prev.endpoint, setup?.key ?? prev.key);
    if (!parsed.key) throw new Error("Sync key is required");
    if (!(await hasHostPermission(parsed.origin))) {
      throw new Error("Host permission required — click Grant & sync");
    }
    const { endpoint, key } = parsed;
    const reset = setup?.resetRev || endpoint !== prev.endpoint || key !== prev.key;
    const cfg = reset ? { ...DEFAULT_SYNC_CONFIG, enabled: true, endpoint, key } : prev;
    const creds = await deriveSyncCredentials(key);
    const blobUrl = endpoint + "/v1/blob/" + creds.slotId;
    const auth = { Authorization: "Bearer " + creds.authToken };
    const common = { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" };
    let knownEtag = cfg.lastEtag;

    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
      if (cancelled()) return buildStatus(undefined, false);
      setSyncPhase("checking", cfg);
      const headers = { ...auth };
      if (knownEtag) headers["If-None-Match"] = '"' + knownEtag + '"';
      const res = await fetch(blobUrl, {
        ...common, method: "GET", headers, signal: AbortSignal.timeout(15000),
      });

      let remote = null;
      let etag = knownEtag;
      if (res.status === 200) {
        setSyncPhase("merging", cfg);
        etag = stripEtag(res.headers.get("etag"));
        remote = await decryptSyncState(new Uint8Array(await res.arrayBuffer()), creds);
        assertNoRollback(remote.rev, cfg.lastRev);
      } else if (res.status === 404) {
        if (cfg.lastRev > 0) throw new Error("Remote data missing — click Reset & push or Delete remote");
        etag = null;
      } else if (res.status === 401) {
        throw new Error("Server rejected sync key (401)");
      } else if (res.status !== 304 || !knownEtag) {
        throw new Error("Sync fetch failed (HTTP " + res.status + ")");
      }

      // Read after the download so edits made while waiting participate in the merge.
      if (cancelled()) return buildStatus(undefined, false);
      const { state, config } = await localTransaction(readLocalState);
      const { merged, localChanged, remoteChanged } = remote
        ? mergeSyncStates(state, remote)
        : { merged: state, localChanged: false, remoteChanged: false };
      const push = Boolean(setup || config.dirty || remoteChanged || !etag);
      let rev = remote?.rev ?? cfg.lastRev;
      if (push) {
        rev++;
        setSyncPhase("encrypting", cfg);
        const wire = await encryptSyncState({ ...merged, rev }, creds);
        const latest = await localTransaction(readSyncConfig);
        if (cancelled()) return buildStatus(undefined, false);
        if (latest.localChangeSeq !== config.localChangeSeq) continue;
        setSyncPhase("uploading", cfg);
        const put = await fetch(blobUrl, {
          ...common, method: "PUT", body: wire, signal: AbortSignal.timeout(15000),
          headers: {
            ...auth, "Content-Type": "application/octet-stream",
            ...(etag ? { "If-Match": '"' + etag + '"' } : { "If-None-Match": "*" }),
          },
        });
        if (put.status === 412) {
          knownEtag = null;
          continue;
        }
        if (put.status === 401) throw new Error("Server rejected sync key (401)");
        if (put.status === 403) throw new Error("Server slot limit reached (403)");
        if (!put.ok) throw new Error("Sync upload failed (HTTP " + put.status + ")");
        etag = stripEtag(put.headers.get("etag"));
      }

      const done = await localTransaction(async () => {
        const cur = await readSyncConfig();
        if (cancelled()) return cur;
        const dirty = cur.localChangeSeq !== config.localChangeSeq;
        let incoming = merged;
        if (dirty && localChanged) {
          const latest = await readLocalState();
          incoming = mergeSyncStates(latest.state, merged).merged;
        }
        const now = Date.now();
        const delta = localChanged && countPulledDelta(state, incoming);
        const next = {
          ...cur, enabled: true, endpoint, key, lastEtag: etag, lastRev: rev,
          lastSyncAt: now, lastAutoPushAt: isAuto && push ? now : cfg.lastAutoPushAt,
          lastError: null, dirty,
          lastOp: push ? (localChanged ? "merged" : "pushed") : (localChanged ? "pulled" : "unchanged"),
          lastSummary: push
            ? (localChanged ? "Merged & pushed rev " : "Pushed rev ") + rev
            : localChanged ? formatPulledSummary(delta.settingsPulled, delta.seenPulled, rev) : "Up to date",
        };
        // Commit credentials, revision and imported data together, only after success.
        const values = { [SYNC_CONFIG_KEY]: next };
        if (localChanged) {
          Object.assign(values, settingsValues(incoming.settings));
          values[SEEN_LOCAL_KEY] = { entries: incoming.seen, clearedAt: incoming.seenClearedAt };
        }
        await storageSet(values);
        return next;
      });
      if (done.dirty) await scheduleDebouncedSync(DEBOUNCE_SETTINGS_MIN);
      await schedulePeriodicAlarm(done.enabled);
      return buildStatus(done, false);
    }
    throw new Error("Sync changed repeatedly — try again");
  } catch (err) {
    if (cancelled()) return buildStatus(undefined, false);
    const lastError = err?.message || "Sync failed";
    // A failed pairing must leave the working target and its status intact.
    if (setup) return buildStatus({ ...await readSyncConfig(), lastError }, false);
    const updated = await writeSyncConfig({ lastError });
    await schedulePeriodicAlarm(updated.enabled);
    return buildStatus(updated, false);
  }
}

export function syncNow(opts = {}) {
  if (syncInFlight) return syncInFlight;
  syncInFlight = runSyncCycle(opts)
    .finally(() => {
      syncInFlight = null;
      syncPhase = null;
      phaseSeq++;
    });
  syncInFlight.then((st) => broadcastSyncState(st)).catch(() => {});
  return syncInFlight;
}

async function buildStatus(cfgOverride, activeOverride) {
  const [cfg, seen, nextDebounceAt, nextPeriodicAt] = await Promise.all([
    cfgOverride ? Promise.resolve(cfgOverride) : readSyncConfig(),
    readLocalSeen(),
    getAlarmScheduledTime(ALARM_DEBOUNCE),
    getAlarmScheduledTime(ALARM_PERIODIC),
  ]);
  const isSyncing = activeOverride !== undefined ? Boolean(activeOverride) : Boolean(syncInFlight);
  const endpoint = cfg.endpoint || DEFAULT_SYNC_ENDPOINT;
  const nextAutoSyncAt =
    cfg.enabled && cfg.dirty && nextDebounceAt > 0
      ? nextDebounceAt
      : cfg.enabled
        ? nextPeriodicAt || nextDebounceAt || 0
        : 0;
  return {
    enabled: Boolean(cfg.enabled),
    endpoint,
    isCustomEndpoint: endpoint !== DEFAULT_SYNC_ENDPOINT,
    key: cfg.key || "",
    lastRev: cfg.lastRev || 0,
    lastSyncAt: cfg.lastSyncAt || 0,
    lastError: cfg.lastError || null,
    lastOp: cfg.lastOp || null,
    lastSummary: cfg.lastSummary || "",
    dirty: Boolean(cfg.dirty),
    syncing: isSyncing,
    syncPhase: isSyncing ? syncPhase : null,
    nextAutoSyncAt,
    seenCount: seen.entries.length,
  };
}

async function pushSeenFromContent(entries) {
  const result = await localTransaction(async () => {
    const current = await readLocalSeen();
    const merged = mergeSeenEntries(current.entries, current.clearedAt, entries, 0);
    const changed = !seenSetsEqual(current.entries, merged.entries);
    if (changed) await saveLocalEdit({ [SEEN_LOCAL_KEY]: merged });
    return { count: merged.entries.length, changed };
  });
  if (result.changed) await scheduleDebouncedSync(DEBOUNCE_SEEN_MIN);
  return result;
}

async function clearSeenGlobal(clearedAtSec = Math.floor(Date.now() / 1000)) {
  const clearedAt = await localTransaction(async () => {
    const current = await readLocalSeen();
    const cutoff = Math.max(current.clearedAt, Math.floor(clearedAtSec));
    await saveLocalEdit({ [SEEN_LOCAL_KEY]: { entries: [], clearedAt: cutoff } });
    return cutoff;
  });
  await scheduleDebouncedSync(DEBOUNCE_SETTINGS_MIN);

  // Also clear any open X tabs immediately
  try {
    chrome.tabs?.query?.({ url: ["https://x.com/*", "https://twitter.com/*"] }, (tabs) => {
      if (chrome.runtime?.lastError || !Array.isArray(tabs)) return;
      for (const tab of tabs) {
        if (tab?.id) {
          chrome.tabs.sendMessage(tab.id, { type: "CT_CLEAR_SEEN", fromSync: true, clearedAt }, () => {
            void chrome.runtime?.lastError;
          });
        }
      }
    });
  } catch {}

  return { ok: true, count: 0, clearedAt };
}

async function wipeRemoteSlot(msg) {
  const cfg = await readSyncConfig();
  if (!cfg.endpoint || !cfg.key) {
    throw new Error("No sync endpoint/key configured");
  }
  if (msg.endpoint !== cfg.endpoint || msg.key !== cfg.key) {
    throw new Error("Sync setup changed — reopen the popup before deleting");
  }
  const parsed = parseSetupInput(cfg.endpoint, cfg.key);
  if (!(await hasHostPermission(parsed.origin))) {
    throw new Error("Host permission required — click Grant & sync");
  }
  const creds = await deriveSyncCredentials(parsed.key);
  const res = await fetch(`${parsed.endpoint}/v1/blob/${creds.slotId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${creds.authToken}` },
    credentials: "omit",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (res.status !== 204 && res.status !== 404) {
    throw new Error(`Remote wipe failed (HTTP ${res.status})`);
  }
  await schedulePeriodicAlarm(false);
  const updated = await writeSyncConfig({
    enabled: false,
    lastEtag: null,
    lastRev: 0,
    lastSyncAt: 0,
    lastError: null,
    lastOp: null,
    lastSummary: "",
    dirty: false,
  });
  return buildStatus(updated, false);
}

export async function handleSyncMessage(msg, sender) {
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return undefined;

  const isXContent = Boolean(sender?.tab && /^https:\/\/(?:x|twitter)\.com\//.test(sender.url || ""));
  const isExtensionPage = !sender?.tab && sender?.id === chrome.runtime?.id;

  // Content-script messages (least privileged: only seen-tweet bridge)
  if (msg.type === "CT_SEEN_PUSH") {
    if (!isXContent) return { ok: false };
    return pushSeenFromContent(Array.isArray(msg.entries) ? msg.entries : []);
  }
  if (msg.type === "CT_SEEN_CLEAR") {
    if (!isXContent) return { ok: false };
    return clearSeenGlobal(Number(msg.clearedAt) || Math.floor(Date.now() / 1000));
  }
  if (msg.type === "CT_SEEN_GET_LOCAL") {
    if (!isXContent) return null;
    return localTransaction(readLocalSeen);
  }

  // Extension popup / privileged messages only
  if (!isExtensionPage) return undefined;

  if (msg.type === "CT_SYNC_GET_STATUS") {
    return buildStatus();
  }
  if (msg.type === "CT_CLEAR_SEEN_GLOBAL") {
    return clearSeenGlobal();
  }
  if (msg.type === "CT_SYNC_SETTINGS") return saveSettings(msg.patch);
  if (msg.type === "CT_SYNC_SAVE") {
    if (!msg.enabled) {
      syncGeneration++;
      const updated = await writeSyncConfig({ enabled: false, lastError: null });
      await schedulePeriodicAlarm(false);
      return buildStatus(updated, false);
    }
    if (syncInFlight) await syncInFlight.catch(() => {});
    return syncNow({ setup: msg });
  }
  if (msg.type === "CT_SYNC_NOW") {
    return syncNow({ isAuto: false });
  }
  if (msg.type === "CT_SYNC_WIPE_REMOTE") {
    try {
      if (syncInFlight) await syncInFlight.catch(() => {});
      return await wipeRemoteSlot(msg);
    } catch (err) {
      const updated = await writeSyncConfig({ lastError: err?.message || "Wipe failed" });
      return buildStatus(updated);
    }
  }

  return undefined;
}

export function initSyncBackground() {
  if (typeof chrome === "undefined") return;

  const restorePrivacy = () => localTransaction(readLocalSettings)
    .then((settings) => syncPrivacyRuleset(settings.strictPrivacy.v))
    .catch((error) => console.error("Cannot restore privacy settings", error));
  chrome.runtime.onInstalled?.addListener(restorePrivacy);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[STORAGE_KEY]?.newValue) return;
    const { oldValue, newValue } = changes[STORAGE_KEY];
    if (oldValue?.strictPrivacy !== newValue.strictPrivacy) {
      syncPrivacyRuleset(newValue.strictPrivacy).catch((error) => console.error("Cannot apply privacy settings", error));
    }
  });
  restorePrivacy();

  try {
    chrome.alarms?.onAlarm?.addListener((alarm) => {
      if (alarm?.name === ALARM_PERIODIC || alarm?.name === ALARM_DEBOUNCE) {
        syncNow({ isAuto: true }).catch(() => {});
      }
    });
  } catch {}

  try {
    chrome.runtime?.onStartup?.addListener(() => {
      readSyncConfig()
        .then((cfg) => {
          if (cfg.enabled) {
            schedulePeriodicAlarm(true);
            return syncNow({ isAuto: true });
          }
        })
        .catch(() => {});
    });
  } catch {}

  // Ensure periodic alarm exists after extension update / service worker restart
  readSyncConfig()
    .then((cfg) => {
      if (!cfg.enabled || !chrome.alarms?.get) return;
      chrome.alarms.get(ALARM_PERIODIC, (existing) => {
        if (!existing) schedulePeriodicAlarm(true);
      });
    })
    .catch(() => {});
}
