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
  dirty: false,
  localChangeSeq: 0,
});

let syncInFlight = null;
let configWriteQueue = Promise.resolve();

function storageGet(area, keys) {
  return new Promise((resolve) => {
    try {
      area.get(keys, (res) => {
        if (chrome.runtime?.lastError) resolve({});
        else resolve(res || {});
      });
    } catch {
      resolve({});
    }
  });
}

function storageSet(area, obj) {
  return new Promise((resolve) => {
    try {
      area.set(obj, () => resolve(!chrome.runtime?.lastError));
    } catch {
      resolve(false);
    }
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

function updateSyncConfig(updater) {
  const job = configWriteQueue.then(async () => {
    const current = await readSyncConfig();
    const patch = typeof updater === "function" ? updater(current) : updater;
    const next = { ...current, ...patch };
    await storageSet(chrome.storage.local, { [SYNC_CONFIG_KEY]: next });
    return next;
  });
  configWriteQueue = job.catch(() => {});
  return job;
}

function writeSyncConfig(patch) {
  return updateSyncConfig(patch);
}

function markLocalDirty() {
  return updateSyncConfig((cur) => ({
    dirty: true,
    localChangeSeq: (cur.localChangeSeq || 0) + 1,
  }));
}

async function readLocalSeen() {
  const res = await storageGet(chrome.storage.local, SEEN_LOCAL_KEY);
  const raw = res[SEEN_LOCAL_KEY];
  const entries = Array.isArray(raw?.entries) ? raw.entries : [];
  const clearedAt = Math.max(0, Math.floor(Number(raw?.clearedAt) || 0));
  return mergeSeenEntries(entries, clearedAt, [], 0);
}

async function readLocalSettingsWithMeta() {
  const [syncRes, localRes] = await Promise.all([
    storageGet(chrome.storage.sync, STORAGE_KEY),
    storageGet(chrome.storage.local, SETTINGS_META_KEY),
  ]);

  const flat = {
    ...DEFAULTS,
    ...(syncRes[STORAGE_KEY] || {}),
    blockedLangs: normalizeBlockedLangs(syncRes[STORAGE_KEY]?.blockedLangs),
  };
  const meta = localRes[SETTINGS_META_KEY];
  const updatedAt = { ...(meta?.updatedAt || {}) };
  const prevSnapshot = meta?.snapshot || null;
  const nowMs = Date.now();
  let metaDirty = !meta;

  for (const key of SETTINGS_KEYS) {
    if (prevSnapshot) {
      if (!valuesEqual(flat[key], prevSnapshot[key])) {
        updatedAt[key] = nowMs;
        metaDirty = true;
      } else if (typeof updatedAt[key] !== "number") {
        updatedAt[key] = valuesEqual(flat[key], DEFAULTS[key]) ? 0 : nowMs;
        metaDirty = true;
      }
    } else if (typeof updatedAt[key] !== "number") {
      // First-time init: customized settings win over untouched defaults on another device
      updatedAt[key] = valuesEqual(flat[key], DEFAULTS[key]) ? 0 : nowMs;
      metaDirty = true;
    }
  }

  if (metaDirty) {
    await storageSet(chrome.storage.local, {
      [SETTINGS_META_KEY]: { updatedAt, snapshot: flat },
    });
  }

  return { flat, updatedAt, lww: toLwwSettings(flat, updatedAt, 0), changed: metaDirty };
}

function syncPrivacyRuleset(enabled) {
  try {
    chrome.declarativeNetRequest?.updateEnabledRulesets?.(
      enabled
        ? { enableRulesetIds: [DNR_RULESET_ID] }
        : { disableRulesetIds: [DNR_RULESET_ID] }
    );
  } catch {}
}

function schedulePeriodicAlarm(enabled) {
  try {
    if (!chrome.alarms) return;
    if (!enabled) {
      chrome.alarms.clear(ALARM_PERIODIC);
      chrome.alarms.clear(ALARM_DEBOUNCE);
      return;
    }
    // Jittered one-shot alarm re-armed after every tick to blur timing cadence
    const delayInMinutes = PERIODIC_MIN_MINUTES + Math.random() * PERIODIC_JITTER_MINUTES;
    chrome.alarms.create(ALARM_PERIODIC, { delayInMinutes });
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
    chrome.alarms.create(ALARM_DEBOUNCE, { delayInMinutes: Math.max(0.25, minWaitMin) });
  } catch {}
}

async function applyMergedStateLocally(merged) {
  const { settings, timestamps } = fromLwwSettings(merged.settings);
  // Write SETTINGS_META_KEY first so chrome.storage.onChanged for STORAGE_KEY sees
  // prevSnapshot === settings and does not stamp remote changes as new local edits.
  await storageSet(chrome.storage.local, {
    [SETTINGS_META_KEY]: { updatedAt: timestamps, snapshot: settings },
    [SEEN_LOCAL_KEY]: { entries: merged.seen, clearedAt: merged.seenClearedAt },
  });
  await storageSet(chrome.storage.sync, { [STORAGE_KEY]: settings });
  syncPrivacyRuleset(Boolean(settings.strictPrivacy));
}

async function runSyncCycle({ isAuto = false } = {}) {
  const cfg = await readSyncConfig();
  if (!cfg.enabled || !cfg.endpoint || !cfg.key) {
    return buildStatus(cfg);
  }

  let parsed;
  try {
    parsed = parseSetupInput(cfg.endpoint, cfg.key);
  } catch (err) {
    const updated = await writeSyncConfig({ lastError: err.message || "Invalid sync configuration" });
    return buildStatus(updated);
  }

  if (!(await hasHostPermission(parsed.origin))) {
    const updated = await writeSyncConfig({
      lastError: "Permission missing for endpoint — click Save in popup to re-grant",
    });
    return buildStatus(updated);
  }

  let creds;
  try {
    creds = await deriveSyncCredentials(parsed.key);
  } catch (err) {
    const updated = await writeSyncConfig({ lastError: err.message || "Invalid sync key" });
    return buildStatus(updated);
  }

  const blobUrl = `${parsed.endpoint}/v1/blob/${creds.slotId}`;
  const authHeader = `Bearer ${creds.authToken}`;
  const targetIdentity = `${parsed.endpoint}|${parsed.key}`;
  let knownEtag = cfg.lastEtag || null;
  const sameTarget = (cur) => `${cur.endpoint}|${cur.key}` === targetIdentity;

  try {
    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
      const freshCfg = await readSyncConfig();
      const changeSeqAtStart = freshCfg.localChangeSeq || 0;
      const knownRev = freshCfg.lastRev || 0;
      const [{ lww: localSettings }, localSeen] = await Promise.all([
        readLocalSettingsWithMeta(),
        readLocalSeen(),
      ]);
      const localState = {
        v: 1,
        rev: knownRev,
        settings: localSettings,
        seen: localSeen.entries,
        seenClearedAt: localSeen.clearedAt,
      };

      const getHeaders = { Authorization: authHeader };
      if (knownEtag) getHeaders["If-None-Match"] = `"${knownEtag}"`;

      const getRes = await fetch(blobUrl, {
        method: "GET",
        headers: getHeaders,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });

      let mergedState = localState;
      let shouldPush = false;
      let matchEtag = knownEtag;
      let remoteRev = knownRev;

      if (getRes.status === 304) {
        if (!freshCfg.dirty) {
          const done = await updateSyncConfig((cur) =>
            sameTarget(cur)
              ? {
                  lastSyncAt: Date.now(),
                  lastError: null,
                  dirty: cur.localChangeSeq === changeSeqAtStart ? false : cur.dirty,
                }
              : {}
          );
          schedulePeriodicAlarm(done.enabled);
          return buildStatus(done);
        }
        // Remote still matches our last synced snapshot; local is a strict superset
        shouldPush = true;
      } else if (getRes.status === 404) {
        if (knownRev > 0) {
          throw new Error("Remote blob missing unexpectedly (possible server wipe/reset — use Save to reset or Wipe)");
        }
        matchEtag = null;
        remoteRev = 0;
        shouldPush = true;
      } else if (getRes.status === 200) {
        matchEtag = stripEtag(getRes.headers.get("etag"));
        const remoteBuf = new Uint8Array(await getRes.arrayBuffer());
        const remoteState = await decryptSyncState(remoteBuf, creds);
        assertNoRollback(remoteState.rev, knownRev);
        remoteRev = remoteState.rev;
        const { merged, localChanged, remoteChanged } = mergeSyncStates(localState, remoteState);
        mergedState = merged;
        if (localChanged) {
          await applyMergedStateLocally(merged);
        }
        shouldPush = remoteChanged || freshCfg.dirty || !matchEtag;
      } else if (getRes.status === 401) {
        throw new Error("Server rejected sync key (401)");
      } else {
        throw new Error(`Sync fetch failed (HTTP ${getRes.status})`);
      }

      if (!shouldPush) {
        const done = await updateSyncConfig((cur) =>
          sameTarget(cur)
            ? {
                lastEtag: matchEtag,
                lastRev: Math.max(cur.lastRev || 0, remoteRev),
                lastSyncAt: Date.now(),
                lastError: null,
                dirty: cur.localChangeSeq === changeSeqAtStart ? false : cur.dirty,
              }
            : {}
        );
        schedulePeriodicAlarm(done.enabled);
        return buildStatus(done);
      }

      const nextRev = Math.max(knownRev, remoteRev) + 1;
      const wire = await encryptSyncState({ ...mergedState, rev: nextRev }, creds);
      const putHeaders = {
        Authorization: authHeader,
        "Content-Type": "application/octet-stream",
      };
      if (matchEtag) {
        putHeaders["If-Match"] = `"${matchEtag}"`;
      } else {
        putHeaders["If-None-Match"] = "*";
      }

      const putRes = await fetch(blobUrl, {
        method: "PUT",
        headers: putHeaders,
        body: wire,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });

      if (putRes.status === 412) {
        // Another device pushed first — re-fetch and merge
        knownEtag = null;
        continue;
      }
      if (putRes.status === 401) {
        throw new Error("Server rejected sync key (401)");
      }
      if (putRes.status === 403) {
        throw new Error("Server slot limit reached (403)");
      }
      if (!putRes.ok) {
        throw new Error(`Sync upload failed (HTTP ${putRes.status})`);
      }

      const newEtag = stripEtag(putRes.headers.get("etag"));
      const now = Date.now();
      const done = await updateSyncConfig((cur) =>
        sameTarget(cur)
          ? {
              lastEtag: newEtag,
              lastRev: nextRev,
              lastSyncAt: now,
              lastAutoPushAt: isAuto ? now : cur.lastAutoPushAt,
              lastError: null,
              dirty: cur.localChangeSeq === changeSeqAtStart ? false : true,
            }
          : {}
      );
      if (done.enabled && done.dirty) {
        scheduleDebouncedSync(DEBOUNCE_SETTINGS_MIN).catch(() => {});
      }
      schedulePeriodicAlarm(done.enabled);
      return buildStatus(done);
    }

    throw new Error("Sync conflict retry limit reached (412)");
  } catch (err) {
    const updated = await updateSyncConfig((cur) =>
      sameTarget(cur) ? { lastError: err?.message || "Sync failed" } : {}
    );
    schedulePeriodicAlarm(updated.enabled);
    return buildStatus(updated);
  }
}

export function syncNow(opts = {}) {
  if (syncInFlight) return syncInFlight;
  syncInFlight = runSyncCycle(opts).finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

async function buildStatus(cfgOverride) {
  const [cfg, seen] = await Promise.all([
    cfgOverride ? Promise.resolve(cfgOverride) : readSyncConfig(),
    readLocalSeen(),
  ]);
  const endpoint = cfg.endpoint || DEFAULT_SYNC_ENDPOINT;
  return {
    enabled: Boolean(cfg.enabled),
    endpoint,
    isCustomEndpoint: endpoint !== DEFAULT_SYNC_ENDPOINT,
    key: cfg.key || "",
    lastRev: cfg.lastRev || 0,
    lastSyncAt: cfg.lastSyncAt || 0,
    lastError: cfg.lastError || null,
    dirty: Boolean(cfg.dirty),
    syncing: Boolean(syncInFlight),
    seenCount: seen.entries.length,
  };
}

async function pushSeenFromContent(entries) {
  const current = await readLocalSeen();
  const merged = mergeSeenEntries(current.entries, current.clearedAt, entries, 0);
  if (seenSetsEqual(current.entries, merged.entries)) {
    return { count: current.entries.length };
  }
  await storageSet(chrome.storage.local, {
    [SEEN_LOCAL_KEY]: { entries: merged.entries, clearedAt: merged.clearedAt },
  });
  await markLocalDirty();
  await scheduleDebouncedSync(DEBOUNCE_SEEN_MIN);
  return { count: merged.entries.length };
}

async function clearSeenGlobal(clearedAtSec = Math.floor(Date.now() / 1000)) {
  const current = await readLocalSeen();
  const clearedAt = Math.max(current.clearedAt, Math.floor(clearedAtSec));
  await storageSet(chrome.storage.local, {
    [SEEN_LOCAL_KEY]: { entries: [], clearedAt },
  });
  await markLocalDirty();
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

async function wipeRemoteSlot() {
  const cfg = await readSyncConfig();
  if (!cfg.endpoint || !cfg.key) {
    throw new Error("No sync endpoint/key configured");
  }
  const parsed = parseSetupInput(cfg.endpoint, cfg.key);
  if (!(await hasHostPermission(parsed.origin))) {
    throw new Error("Permission missing for endpoint");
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
  schedulePeriodicAlarm(false);
  const updated = await writeSyncConfig({
    enabled: false,
    lastEtag: null,
    lastRev: 0,
    lastSyncAt: 0,
    lastError: null,
    dirty: false,
  });
  return buildStatus(updated);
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
    return readLocalSeen();
  }

  // Extension popup / privileged messages only
  if (!isExtensionPage) return undefined;

  if (msg.type === "CT_SYNC_GET_STATUS") {
    return buildStatus();
  }
  if (msg.type === "CT_CLEAR_SEEN_GLOBAL") {
    return clearSeenGlobal();
  }
  if (msg.type === "CT_SYNC_SAVE") {
    if (!msg.enabled) {
      schedulePeriodicAlarm(false);
      const updated = await writeSyncConfig({
        enabled: false,
        lastError: null,
      });
      return buildStatus(updated);
    }
    try {
      const parsed = parseSetupInput(msg.endpoint, msg.key);
      if (!parsed.key) throw new Error("Sync key is required");
      if (syncInFlight) await syncInFlight.catch(() => {});
      const prev = await readSyncConfig();
      const changedTarget = prev.endpoint !== parsed.endpoint || prev.key !== parsed.key;
      const resetRev = changedTarget || Boolean(msg.resetRev);
      await writeSyncConfig({
        enabled: true,
        endpoint: parsed.endpoint,
        key: parsed.key,
        lastEtag: resetRev ? null : prev.lastEtag,
        lastRev: resetRev ? 0 : prev.lastRev || 0,
        lastError: null,
        dirty: true,
      });
      schedulePeriodicAlarm(true);
      return syncNow({ isAuto: false });
    } catch (err) {
      const cur = await readSyncConfig();
      return buildStatus({ ...cur, lastError: err?.message || "Invalid sync settings" });
    }
  }
  if (msg.type === "CT_SYNC_NOW") {
    return syncNow({ isAuto: false });
  }
  if (msg.type === "CT_SYNC_WIPE_REMOTE") {
    try {
      if (syncInFlight) await syncInFlight.catch(() => {});
      return await wipeRemoteSlot();
    } catch (err) {
      const updated = await writeSyncConfig({ lastError: err?.message || "Wipe failed" });
      return buildStatus(updated);
    }
  }

  return undefined;
}

export function initSyncBackground() {
  if (typeof chrome === "undefined") return;

  // Track local settings edits -> stamp per-key LWW timestamps & schedule debounced push
  try {
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area !== "sync" || !changes[STORAGE_KEY]?.newValue) return;
      readLocalSettingsWithMeta()
        .then(({ changed }) => {
          if (!changed) return;
          return markLocalDirty().then(() => scheduleDebouncedSync(DEBOUNCE_SETTINGS_MIN));
        })
        .catch(() => {});
    });
  } catch {}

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
