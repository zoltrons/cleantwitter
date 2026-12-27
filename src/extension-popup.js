import {
  DEFAULT_SYNC_ENDPOINT,
  DEFAULTS,
  LANGUAGE_PRESETS,
  SEEN_LOCAL_KEY,
  STORAGE_KEY,
  SYNC_CONFIG_KEY,
  normalizeBlockedLangs,
} from "./config.js";
import { MAX_SEEN_IDS, generateSyncKey, parseSetupInput, valuesEqual } from "./sync-core.js";

const PRESET_CODES = new Set(LANGUAGE_PRESETS.map((p) => p.code));
const SETTINGS_KEYS = Object.keys(DEFAULTS);
let settings = { ...DEFAULTS, blockedLangs: [] };

// Header & Tabs
const mainScroll = document.querySelector(".cr-main");
const headerSyncBtn = document.getElementById("header-sync-btn");
const headerSyncLabel = document.getElementById("header-sync-label");
const resetBtn = document.getElementById("reset-btn");
const tabs = [...document.querySelectorAll('[role="tab"]')];
const panels = [...document.querySelectorAll('[role="tabpanel"]')];
const filtersTabBadge = document.getElementById("filters-tab-badge");

// General & Filters controls
const themeSelect = document.getElementById("theme-select");
const thirdPartyAccess = document.getElementById("third-party-access");
const sidebarSubitems = document.getElementById("sidebar-subitems");
const chipsContainer = document.getElementById("lang-chips");
const customInput = document.getElementById("custom-langs");
const langCountBadge = document.getElementById("lang-count");
const clearLangsBtn = document.getElementById("clear-langs-btn");
const seenCountLabel = document.getElementById("seen-count-label");
const clearSeenBtn = document.getElementById("clear-seen-btn");

// Sync UI elements
const syncCard = document.getElementById("sync-card");
const syncIndicator = document.getElementById("sync-indicator");
const syncHeadline = document.getElementById("sync-headline");
const syncStatus = document.getElementById("sync-status");
const syncProgress = document.getElementById("sync-progress");
const syncNowBtn = document.getElementById("sync-now-btn");

const flowLocal = document.getElementById("flow-local");
const flowLocalMeta = document.getElementById("flow-local-meta");
const flowCrypto = document.getElementById("flow-crypto");
const flowCryptoMeta = document.getElementById("flow-crypto-meta");
const flowRelay = document.getElementById("flow-relay");
const flowRelayMeta = document.getElementById("flow-relay-meta");

const syncSettingsRow = document.getElementById("sync-settings-row");
const syncSettingsMeta = document.getElementById("sync-settings-meta");
const syncSeenMeta = document.getElementById("sync-seen-meta");
const syncSeenBar = document.getElementById("sync-seen-bar");
const syncClearSeenBtn = document.getElementById("sync-clear-seen-btn");
const syncActivityRow = document.getElementById("sync-activity-row");
const syncActivityMeta = document.getElementById("sync-activity-meta");

const syncServerDetails = document.getElementById("sync-server-details");
const syncHowDetails = document.getElementById("sync-how-details");
const syncServerLabel = document.getElementById("sync-server-label");
const syncEndpointInput = document.getElementById("sync-endpoint");
const syncResetEndpointBtn = document.getElementById("sync-reset-endpoint");
const syncKeyInput = document.getElementById("sync-key");
const syncKeyHint = document.getElementById("sync-key-hint");
const syncToggleKeyBtn = document.getElementById("sync-toggle-key");
const syncGenKeyBtn = document.getElementById("sync-gen-key");
const syncSaveBtn = document.getElementById("sync-save-btn");
const syncCopyBtn = document.getElementById("sync-copy-btn");
const syncCopyStatus = document.getElementById("sync-copy-status");
const syncDisableBtn = document.getElementById("sync-disable-btn");
const syncWipeBtn = document.getElementById("sync-wipe-btn");

let activeTabId = "tab-general";
let lastSyncState = {
  enabled: false,
  endpoint: DEFAULT_SYNC_ENDPOINT,
  key: "",
  lastRev: 0,
  lastSyncAt: 0,
  lastError: null,
  lastOp: null,
  lastSummary: "",
  dirty: false,
  syncing: false,
  syncPhase: null,
  nextAutoSyncAt: 0,
  seenCount: 0,
};
let syncBusy = false;
let liveTabSeenCount = null;
let copyFeedbackTimer = null;
let lastCopyAnnouncement = "";
let keyTouched = false;
const confirmTimers = new WeakMap();

/* --------------------------------------------------------------------------
   TABS (WAI-ARIA roving tabindex + beforematch find-in-page support)
   -------------------------------------------------------------------------- */
function selectTab(tabId, { focus = false } = {}) {
  activeTabId = tabId;
  for (const tab of tabs) {
    const selected = tab.id === tabId;
    tab.setAttribute("aria-selected", selected ? "true" : "false");
    tab.tabIndex = selected ? 0 : -1;
    if (selected && focus) tab.focus();
  }
  for (const panel of panels) {
    const visible = panel.getAttribute("aria-labelledby") === tabId;
    panel.hidden = visible ? false : "until-found";
  }
  if (mainScroll) mainScroll.scrollTop = 0;
}

for (const tab of tabs) {
  tab.addEventListener("click", () => selectTab(tab.id));
  tab.addEventListener("keydown", (event) => {
    const idx = tabs.indexOf(tab);
    let next = -1;
    if (event.key === "ArrowRight") next = (idx + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    if (next !== -1) {
      event.preventDefault();
      selectTab(tabs[next].id, { focus: true });
    }
  });
}

for (const panel of panels) {
  panel.addEventListener("beforematch", () => {
    const tabId = panel.getAttribute("aria-labelledby");
    if (tabId) selectTab(tabId);
  });
}

/* --------------------------------------------------------------------------
   SHARED HELPERS
   -------------------------------------------------------------------------- */
function armConfirm(btn, confirmText, idleText, ms) {
  if (!btn) return false;
  if (btn.dataset.armed !== "1") {
    btn.dataset.armed = "1";
    btn.textContent = confirmText;
    clearTimeout(confirmTimers.get(btn));
    confirmTimers.set(
      btn,
      setTimeout(() => {
        delete btn.dataset.armed;
        btn.textContent = idleText;
      }, ms)
    );
    return false;
  }
  clearTimeout(confirmTimers.get(btn));
  delete btn.dataset.armed;
  btn.textContent = idleText;
  return true;
}

function sendBg(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(res || null);
      });
    } catch {
      resolve(null);
    }
  });
}

function queryActiveXTab(msg, cb) {
  try {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabsList) => {
      const tab = tabsList?.[0];
      if (!tab?.id || !/^https:\/\/(?:x|twitter)\.com\//.test(tab.url || "")) {
        cb?.(null);
        return;
      }
      chrome.tabs.sendMessage(tab.id, msg, (res) => {
        if (chrome.runtime.lastError) cb?.(null);
        else cb?.(res);
      });
    });
  } catch {
    cb?.(null);
  }
}

/* --------------------------------------------------------------------------
   SETTINGS & LANGUAGE CONTROLS
   -------------------------------------------------------------------------- */
function buildLanguageChips() {
  if (!chipsContainer) return;
  chipsContainer.innerHTML = "";
  for (const preset of LANGUAGE_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cr-chip";
    btn.dataset.lang = preset.code;
    btn.title = `Block ${preset.name} (${preset.code})`;
    btn.textContent = preset.label;
    btn.setAttribute("aria-pressed", "false");
    btn.addEventListener("click", () => toggleLanguage(preset.code));
    chipsContainer.appendChild(btn);
  }
}

function toggleLanguage(code) {
  const blocked = new Set(normalizeBlockedLangs(settings.blockedLangs));
  if (blocked.has(code)) blocked.delete(code);
  else blocked.add(code);
  settings = { ...settings, blockedLangs: [...blocked] };
  renderLanguages();
  renderSyncSettingsMeta();
  save("blockedLangs");
}

function renderLanguages() {
  const blocked = normalizeBlockedLangs(settings.blockedLangs);
  const blockedSet = new Set(blocked);

  if (chipsContainer) {
    for (const btn of chipsContainer.querySelectorAll(".cr-chip")) {
      btn.setAttribute("aria-pressed", blockedSet.has(btn.dataset.lang) ? "true" : "false");
    }
  }

  if (customInput && document.activeElement !== customInput) {
    customInput.value = blocked.filter((c) => !PRESET_CODES.has(c)).join(", ");
  }

  if (langCountBadge) {
    langCountBadge.textContent = String(blocked.length);
    langCountBadge.hidden = blocked.length === 0;
  }
  if (filtersTabBadge) {
    filtersTabBadge.textContent = String(blocked.length);
    filtersTabBadge.hidden = blocked.length === 0;
  }
  if (clearLangsBtn) {
    clearLangsBtn.hidden = blocked.length === 0;
  }
}

function countCustomSettings() {
  let changed = 0;
  for (const key of SETTINGS_KEYS) {
    if (!valuesEqual(settings[key], DEFAULTS[key])) changed++;
  }
  return changed;
}

function renderSyncSettingsMeta() {
  if (!syncSettingsMeta) return;
  const custom = countCustomSettings();
  const base = custom > 0 ? `${custom} custom` : "Defaults";
  if (lastSyncState.enabled && lastSyncState.dirty) {
    syncSettingsMeta.textContent = `${base} · unsynced`;
  } else {
    syncSettingsMeta.textContent = `${base} · ${SETTINGS_KEYS.length} total`;
  }
}

function renderUI() {
  if (themeSelect) themeSelect.value = settings.theme || "dim";
  for (const input of document.querySelectorAll('input[type="checkbox"][data-key]')) {
    input.checked = Boolean(settings[input.dataset.key]);
  }
  if (sidebarSubitems) sidebarSubitems.dataset.muted = settings.zenMode ? "1" : "0";
  renderLanguages();
  renderSyncSettingsMeta();
}

async function save(key) {
  const patch = key ? { [key]: settings[key] } : settings;
  const res = await sendBg({ type: "CT_SYNC_SETTINGS", patch });
  const error = document.getElementById("settings-error");
  error.hidden = Boolean(res?.ok);
  error.textContent = res?.ok ? "" : res?.error || "Settings could not be saved. Try again.";
}

function renderSeenCount(count) {
  const n = typeof count === "number" && count >= 0 ? count : 0;
  if (seenCountLabel) {
    seenCountLabel.textContent =
      n === 1 ? "1 seen post stored" : `${n.toLocaleString()} seen posts stored`;
  }
  if (clearSeenBtn) clearSeenBtn.disabled = n === 0;
  if (syncSeenMeta) syncSeenMeta.textContent = `${n.toLocaleString()} / ${MAX_SEEN_IDS.toLocaleString()}`;
  if (syncSeenBar) syncSeenBar.value = Math.min(n, MAX_SEEN_IDS);
  if (syncClearSeenBtn) syncClearSeenBtn.hidden = n === 0;
}

function effectiveSeenCount(bgCount) {
  const bg = typeof bgCount === "number" && bgCount >= 0 ? bgCount : 0;
  return liveTabSeenCount === null ? bg : Math.max(bg, liveTabSeenCount);
}

function refreshSeenCount() {
  queryActiveXTab({ type: "CT_GET_SEEN_COUNT" }, (res) => {
    if (res && typeof res.count === "number") {
      liveTabSeenCount = res.count;
      renderSeenCount(effectiveSeenCount(lastSyncState.seenCount));
      return;
    }
    sendBg({ type: "CT_SYNC_GET_STATUS" }).then((st) => {
      if (st && typeof st.seenCount === "number") {
        renderSeenCount(effectiveSeenCount(st.seenCount));
      }
    });
  });
}

async function clearSeenEverywhere() {
  const res = await sendBg({ type: "CT_CLEAR_SEEN_GLOBAL" });
  if (!res?.ok) {
    applySyncResponse(res, "Could not clear history");
    return;
  }
  liveTabSeenCount = 0;
  renderSeenCount(0);
  const st = await sendBg({ type: "CT_SYNC_GET_STATUS" });
  if (st) renderSyncStatus(st);
}

/* --------------------------------------------------------------------------
   INTERACTIVE SYNC STATUS & PIPELINE RENDERING
   -------------------------------------------------------------------------- */
function formatRelativeTime(ms) {
  if (!ms) return "never";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 10) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function formatCountdown(targetMs) {
  if (!targetMs) return "";
  const sec = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
  if (sec <= 1) return "now";
  if (sec < 60) return `${sec}s`;
  return `${Math.ceil(sec / 60)}m`;
}

function phaseLabel(phase) {
  switch (phase) {
    case "checking":
      return "Checking relay…";
    case "merging":
      return "Merging updates…";
    case "encrypting":
      return "Encrypting…";
    case "uploading":
      return "Uploading…";
    default:
      return "Syncing…";
  }
}

function currentInputEndpoint() {
  return (syncEndpointInput?.value || "").trim() || DEFAULT_SYNC_ENDPOINT;
}

function hasUnsavedSyncEdits(st = lastSyncState) {
  const inputKey = (syncKeyInput?.value || "").trim();
  const inputEp = currentInputEndpoint().replace(/\/+$/, "");
  const activeEp = (st.endpoint || DEFAULT_SYNC_ENDPOINT).replace(/\/+$/, "");
  return inputKey !== (st.key || "") || inputEp !== activeEp;
}

function hostLabel(endpoint) {
  try {
    return new URL(endpoint || DEFAULT_SYNC_ENDPOINT).host;
  } catch {
    return "remote server";
  }
}

function updateServerLabel(endpoint) {
  const effective = (endpoint || "").trim() || DEFAULT_SYNC_ENDPOINT;
  const isCustom = effective !== DEFAULT_SYNC_ENDPOINT;
  if (syncServerLabel) {
    try {
      syncServerLabel.textContent = isCustom ? new URL(effective).host : "Default";
    } catch {
      syncServerLabel.textContent = "Custom";
    }
  }
  if (syncCopyBtn && !copyFeedbackTimer) {
    syncCopyBtn.textContent = isCustom ? "Copy link" : "Copy key";
  }
}

function setKeyHint(text, isError = false) {
  if (!syncKeyHint) return;
  if (!text) {
    syncKeyHint.hidden = true;
    syncKeyHint.textContent = "";
    delete syncKeyHint.dataset.error;
    syncKeyInput?.removeAttribute("aria-invalid");
    return;
  }
  syncKeyHint.hidden = false;
  syncKeyHint.textContent = text;
  if (isError) {
    syncKeyHint.dataset.error = "1";
    syncKeyInput?.setAttribute("aria-invalid", "true");
  } else {
    delete syncKeyHint.dataset.error;
    syncKeyInput?.removeAttribute("aria-invalid");
  }
}

function validateSyncInputsInline() {
  if (!keyTouched || !syncKeyInput) return;
  const rawKey = syncKeyInput.value.trim();
  const rawEp = syncEndpointInput?.value.trim() || "";
  if (!rawKey && !rawEp) {
    setKeyHint("");
    return;
  }
  try {
    parseSetupInput(rawEp, rawKey);
    setKeyHint("");
  } catch (err) {
    setKeyHint(err.message, true);
  }
}

function computeVisualState(st) {
  if (st.syncing || syncBusy) return "syncing";
  if (st.lastError) return "err";
  if (!st.enabled) return "off";
  if (st.dirty) return "dirty";
  return "ok";
}

function hydrateSyncInputs(st) {
  const effectiveEndpoint = st.endpoint || DEFAULT_SYNC_ENDPOINT;
  const isCustom = effectiveEndpoint !== DEFAULT_SYNC_ENDPOINT;
  if (syncEndpointInput) {
    syncEndpointInput.placeholder = DEFAULT_SYNC_ENDPOINT;
    if (!syncEndpointInput.value && isCustom) syncEndpointInput.value = effectiveEndpoint;
  }
  if (syncKeyInput && !syncKeyInput.value && st.key) {
    syncKeyInput.value = st.key;
  }
  if (syncServerDetails && isCustom) syncServerDetails.open = true;
}

function renderHeaderSync(st, state) {
  if (headerSyncBtn && headerSyncLabel) {
    headerSyncBtn.dataset.state = state;
    if (state === "syncing") {
      headerSyncLabel.textContent = "Syncing…";
      headerSyncBtn.title = phaseLabel(st.syncPhase);
    } else if (state === "err") {
      headerSyncLabel.textContent = "Sync error";
      headerSyncBtn.title = st.lastError || "Sync failed";
    } else if (state === "dirty") {
      const cd = formatCountdown(st.nextAutoSyncAt);
      headerSyncLabel.textContent = cd ? `Pending · ${cd}` : "Pending";
      headerSyncBtn.title = "Local changes queued — click to open Sync";
    } else if (state === "ok") {
      headerSyncLabel.textContent = "Synced";
      headerSyncBtn.title = st.lastSyncAt
        ? `Synced ${formatRelativeTime(st.lastSyncAt)} (rev ${st.lastRev})`
        : "Sync active";
    } else {
      headerSyncLabel.textContent = "Sync off";
      headerSyncBtn.title = "Open Sync settings";
    }
  }
}

function renderFlowPipeline(st, state) {
  if (!flowLocal || !flowCrypto || !flowRelay) return;

  if (state === "off") {
    flowLocal.dataset.stepState = "idle";
    flowLocalMeta.textContent = "Local only";
    flowCrypto.dataset.stepState = "idle";
    flowCryptoMeta.textContent = "64 KB";
    flowRelay.dataset.stepState = "idle";
    flowRelayMeta.textContent = "Off";
    return;
  }

  if (state === "syncing") {
    const p = st.syncPhase || "checking";
    flowLocal.dataset.stepState = p === "merging" ? "active" : "ok";
    flowLocalMeta.textContent = p === "merging" ? "Merging" : "Ready";
    flowCrypto.dataset.stepState =
      p === "encrypting" ? "active" : p === "uploading" || p === "merging" ? "ok" : "idle";
    flowCryptoMeta.textContent =
      p === "encrypting" ? "Encrypting" : p === "merging" ? "Decrypted" : "64 KB";
    flowRelay.dataset.stepState = p === "checking" || p === "uploading" ? "active" : "ok";
    flowRelayMeta.textContent =
      p === "uploading" ? "Uploading" : p === "checking" ? "Checking" : st.lastRev ? `Rev ${st.lastRev}` : "Ready";
    return;
  }

  if (state === "err") {
    const isCryptoErr = /key|decrypt/i.test(st.lastError || "");
    flowLocal.dataset.stepState = st.dirty ? "dirty" : "ok";
    flowLocalMeta.textContent = st.dirty ? "Unsynced" : "Saved";
    flowCrypto.dataset.stepState = isCryptoErr ? "err" : "idle";
    flowCryptoMeta.textContent = isCryptoErr ? "Key error" : "64 KB";
    flowRelay.dataset.stepState = isCryptoErr ? "idle" : "err";
    flowRelayMeta.textContent = isCryptoErr ? "Rejected" : "Error";
    return;
  }

  if (state === "dirty") {
    const cd = formatCountdown(st.nextAutoSyncAt);
    flowLocal.dataset.stepState = "dirty";
    flowLocalMeta.textContent = cd ? `In ${cd}` : "Edited";
    flowCrypto.dataset.stepState = "idle";
    flowCryptoMeta.textContent = "Queued";
    flowRelay.dataset.stepState = "ok";
    flowRelayMeta.textContent = st.lastRev ? `Rev ${st.lastRev}` : "Ready";
    return;
  }

  flowLocal.dataset.stepState = "ok";
  flowLocalMeta.textContent = "Synced";
  flowCrypto.dataset.stepState = "ok";
  flowCryptoMeta.textContent = "64 KB";
  flowRelay.dataset.stepState = "ok";
  flowRelayMeta.textContent = st.lastRev ? `Rev ${st.lastRev}` : "Connected";
}

function renderSyncCard(st, state) {
  if (syncCard) syncCard.dataset.state = state;
  if (syncIndicator) syncIndicator.dataset.state = state;
  if (syncProgress) syncProgress.hidden = state !== "syncing";

  if (syncHeadline && syncStatus) {
    if (state === "syncing") {
      syncHeadline.textContent = phaseLabel(st.syncPhase);
      syncStatus.textContent = st.lastRev ? `Current rev ${st.lastRev}` : "Connecting to relay…";
    } else if (state === "err") {
      syncHeadline.textContent = "Sync failed";
      syncStatus.textContent = st.lastError;
    } else if (state === "dirty") {
      const cd = formatCountdown(st.nextAutoSyncAt);
      const revPart = st.lastRev ? ` · Rev ${st.lastRev}` : "";
      syncHeadline.textContent = "Unsynced local changes";
      syncStatus.textContent = cd ? `Auto-sync in ${cd}${revPart}` : `Queued for next sync${revPart}`;
    } else if (state === "ok") {
      const when = st.lastSyncAt ? `Synced ${formatRelativeTime(st.lastSyncAt)}` : "Connected";
      const revPart = st.lastRev ? ` · Rev ${st.lastRev}` : "";
      const nextPart = st.nextAutoSyncAt ? ` · Next ${formatCountdown(st.nextAutoSyncAt)}` : "";
      syncHeadline.textContent = "Up to date";
      syncStatus.textContent = `${when}${revPart}${nextPart}`;
    } else {
      syncHeadline.textContent = "Sync is off";
      syncStatus.textContent = "Settings and seen posts stay on this device.";
    }
  }

  renderFlowPipeline(st, state);
}

function renderSyncActions(st, state) {
  const needsPermission = Boolean(st.lastError && /permission/i.test(st.lastError));
  const needsReset = Boolean(!needsPermission && st.lastError && /missing|rollback/i.test(st.lastError));
  const editsPending = hasUnsavedSyncEdits(st);

  if (syncNowBtn) {
    syncNowBtn.hidden = !st.enabled;
    syncNowBtn.textContent = state === "err" ? "Retry" : "Sync now";
  }
  if (syncSaveBtn) {
    if (!st.enabled) {
      syncSaveBtn.hidden = false;
      syncSaveBtn.textContent = "Turn on sync";
    } else if (needsPermission) {
      syncSaveBtn.hidden = false;
      syncSaveBtn.textContent = "Grant & sync";
    } else if (needsReset) {
      syncSaveBtn.hidden = false;
      syncSaveBtn.textContent = "Reset & push";
    } else if (editsPending) {
      syncSaveBtn.hidden = false;
      syncSaveBtn.textContent = "Save & sync";
    } else {
      syncSaveBtn.hidden = true;
    }
  }
  const hasKey = Boolean((syncKeyInput?.value || st.key || "").trim());
  const hasRemote = Boolean(st.enabled || st.lastRev > 0 || st.lastSyncAt > 0);
  const isBusy = state === "syncing";
  if (syncCopyBtn) syncCopyBtn.hidden = !hasKey;
  if (syncDisableBtn) syncDisableBtn.hidden = !st.enabled;
  if (syncWipeBtn) {
    syncWipeBtn.hidden = editsPending || !(hasKey && hasRemote);
    syncWipeBtn.title = "Delete saved data on " + hostLabel(st.endpoint);
    if (editsPending) {
      clearTimeout(confirmTimers.get(syncWipeBtn));
      delete syncWipeBtn.dataset.armed;
      syncWipeBtn.textContent = "Delete remote";
    }
  }
  for (const btn of [syncSaveBtn, syncNowBtn, syncDisableBtn, syncWipeBtn]) {
    if (btn) btn.disabled = isBusy;
  }
}

function renderSyncStatus(st, hydrate = false) {
  if (!st) return;
  lastSyncState = { ...lastSyncState, ...st };

  if (hydrate) hydrateSyncInputs(lastSyncState);
  updateServerLabel(syncEndpointInput?.value || lastSyncState.endpoint);

  const state = computeVisualState(lastSyncState);
  renderHeaderSync(lastSyncState, state);
  renderSyncCard(lastSyncState, state);
  renderSyncSettingsMeta();
  renderSeenCount(effectiveSeenCount(lastSyncState.seenCount));

  if (syncActivityRow && syncActivityMeta) {
    if (lastSyncState.lastSummary && lastSyncState.lastSyncAt) {
      syncActivityRow.hidden = false;
      syncActivityMeta.textContent = `${lastSyncState.lastSummary} · ${formatRelativeTime(lastSyncState.lastSyncAt)}`;
    } else {
      syncActivityRow.hidden = true;
    }
  }

  renderSyncActions(lastSyncState, state);
}

function applySyncResponse(res, fallbackError = "Sync service unavailable") {
  setSyncBusy(false);
  if (!res) {
    renderSyncStatus({ ...lastSyncState, syncing: false, syncPhase: null, lastError: fallbackError });
    return;
  }
  if (res.error && !("enabled" in res)) {
    renderSyncStatus({ ...lastSyncState, syncing: false, syncPhase: null, lastError: res.error });
    return;
  }
  renderSyncStatus({ ...res, syncing: Boolean(res.syncing) });
}

function setSyncBusy(busy) {
  syncBusy = busy;
  for (const btn of [syncSaveBtn, syncNowBtn, syncDisableBtn, syncWipeBtn]) {
    if (btn) btn.disabled = busy;
  }
}

function requestOriginPermission(origin) {
  return new Promise((resolve) => {
    try {
      if (!chrome.permissions?.request) {
        resolve(true);
        return;
      }
      chrome.permissions.request({ origins: [`${origin}/*`] }, (granted) => {
        resolve(Boolean(!chrome.runtime?.lastError && granted));
      });
    } catch {
      resolve(false);
    }
  });
}

async function triggerSyncNow() {
  if (syncBusy || !lastSyncState.enabled) return;
  setSyncBusy(true);
  renderSyncStatus({ ...lastSyncState, syncing: true, syncPhase: "checking" });
  const st = await sendBg({ type: "CT_SYNC_NOW" });
  applySyncResponse(st);
  refreshSeenCount();
}

/* --------------------------------------------------------------------------
   EVENT WIRING
   -------------------------------------------------------------------------- */
buildLanguageChips();

// Host permissions belong to this browser and must never follow synced preferences.
const allHttps = { origins: ["https://*/*"] };
function refreshHostAccess() {
  if (!thirdPartyAccess) return;
  chrome.permissions?.contains?.(allHttps, (allowed) => {
    thirdPartyAccess.checked = Boolean(!chrome.runtime.lastError && allowed);
  });
}
refreshHostAccess();
thirdPartyAccess?.addEventListener("change", () => {
  const action = thirdPartyAccess.checked ? "request" : "remove";
  if (!chrome.permissions?.[action]) {
    thirdPartyAccess.checked = false;
    return;
  }
  chrome.permissions[action](allHttps, () => {
    void chrome.runtime.lastError;
    refreshHostAccess();
  });
});

chrome.storage.local.get(STORAGE_KEY, (res) => {
  if (!chrome.runtime.lastError && res && res[STORAGE_KEY]) {
    settings = {
      ...DEFAULTS,
      ...res[STORAGE_KEY],
      blockedLangs: normalizeBlockedLangs(res[STORAGE_KEY].blockedLangs),
    };
  }
  renderUI();
  refreshSeenCount();
});

themeSelect?.addEventListener("change", () => {
  settings = { ...settings, theme: themeSelect.value };
  renderSyncSettingsMeta();
  save("theme");
});

for (const input of document.querySelectorAll('input[type="checkbox"][data-key]')) {
  input.addEventListener("change", () => {
    const key = input.dataset.key;
    settings = { ...settings, [key]: input.checked };
    if (key === "zenMode" && sidebarSubitems) {
      sidebarSubitems.dataset.muted = input.checked ? "1" : "0";
    }
    renderSyncSettingsMeta();
    save(key);
  });
}

customInput?.addEventListener("input", () => {
  const preset = settings.blockedLangs.filter((code) => PRESET_CODES.has(code));
  settings.blockedLangs = normalizeBlockedLangs([...preset, ...normalizeBlockedLangs(customInput.value)]);
  renderLanguages();
  renderSyncSettingsMeta();
  save("blockedLangs");
});

clearLangsBtn?.addEventListener("click", () => {
  settings = { ...settings, blockedLangs: [] };
  if (customInput) customInput.value = "";
  renderLanguages();
  renderSyncSettingsMeta();
  save("blockedLangs");
});

clearSeenBtn?.addEventListener("click", clearSeenEverywhere);
syncClearSeenBtn?.addEventListener("click", clearSeenEverywhere);

resetBtn?.addEventListener("click", () => {
  if (!armConfirm(resetBtn, "Confirm?", "Reset", 3500)) return;
  settings = { ...DEFAULTS, blockedLangs: [] };
  if (customInput) customInput.value = "";
  renderUI();
  save();
});

headerSyncBtn?.addEventListener("click", () => {
  if (activeTabId !== "tab-sync") selectTab("tab-sync");
  else if (lastSyncState.enabled) triggerSyncNow();
});

flowLocal?.addEventListener("click", () => {
  if (lastSyncState.enabled && lastSyncState.dirty) triggerSyncNow();
  else selectTab("tab-general");
});

flowCrypto?.addEventListener("click", () => {
  if (syncHowDetails) syncHowDetails.open = !syncHowDetails.open;
});

flowRelay?.addEventListener("click", () => {
  if (lastSyncState.enabled) triggerSyncNow();
  else syncKeyInput?.focus();
});

syncSettingsRow?.addEventListener("click", () => selectTab("tab-general"));

// Auto-split pasted "https://worker.workers.dev#<syncKey>" into either field
function handleCombinedPaste(raw) {
  const hashIdx = raw.indexOf("#");
  if (hashIdx === -1 || !/^https?:\/\//i.test(raw.trim())) return false;
  const ep = raw.slice(0, hashIdx).trim();
  const k = raw.slice(hashIdx + 1).trim();
  if (!ep || !k) return false;
  if (syncEndpointInput) syncEndpointInput.value = ep === DEFAULT_SYNC_ENDPOINT ? "" : ep;
  if (syncKeyInput) syncKeyInput.value = k;
  if (syncServerDetails && ep !== DEFAULT_SYNC_ENDPOINT) syncServerDetails.open = true;
  updateServerLabel(ep);
  return true;
}

syncEndpointInput?.addEventListener("input", () => {
  keyTouched = true;
  if (!handleCombinedPaste(syncEndpointInput.value)) {
    updateServerLabel(syncEndpointInput.value);
  }
  validateSyncInputsInline();
  renderSyncActions(lastSyncState, computeVisualState(lastSyncState));
});

syncKeyInput?.addEventListener("input", () => {
  keyTouched = true;
  handleCombinedPaste(syncKeyInput.value);
  validateSyncInputsInline();
  renderSyncActions(lastSyncState, computeVisualState(lastSyncState));
});

syncResetEndpointBtn?.addEventListener("click", () => {
  if (syncEndpointInput) syncEndpointInput.value = "";
  updateServerLabel(DEFAULT_SYNC_ENDPOINT);
  validateSyncInputsInline();
  renderSyncActions(lastSyncState, computeVisualState(lastSyncState));
});

syncToggleKeyBtn?.addEventListener("click", () => {
  if (!syncKeyInput || !syncToggleKeyBtn) return;
  const hidden = syncKeyInput.type === "password";
  syncKeyInput.type = hidden ? "text" : "password";
  syncToggleKeyBtn.textContent = hidden ? "Hide" : "Show";
});

syncGenKeyBtn?.addEventListener("click", () => {
  if (!syncKeyInput) return;
  syncKeyInput.value = generateSyncKey();
  syncKeyInput.type = "text";
  if (syncToggleKeyBtn) syncToggleKeyBtn.textContent = "Hide";
  keyTouched = true;
  setKeyHint("New key generated. Copy it to link another browser.", false);
  renderSyncActions(lastSyncState, computeVisualState(lastSyncState));
});

syncSaveBtn?.addEventListener("click", async () => {
  if (!syncKeyInput) return;
  let parsed;
  try {
    parsed = parseSetupInput(syncEndpointInput?.value || "", syncKeyInput.value);
    if (!parsed.key) {
      parsed.key = generateSyncKey();
      syncKeyInput.type = "text";
      if (syncToggleKeyBtn) syncToggleKeyBtn.textContent = "Hide";
      setKeyHint("Generated a new sync key. Copy it for your other browsers.", false);
    } else {
      setKeyHint("");
    }
    if (syncEndpointInput) {
      syncEndpointInput.value = parsed.isCustomEndpoint ? parsed.endpoint : "";
    }
    syncKeyInput.value = parsed.key;
  } catch (err) {
    keyTouched = true;
    setKeyHint(err.message, true);
    renderSyncStatus({ ...lastSyncState, syncing: false, syncPhase: null, lastError: err.message });
    return;
  }

  // Must request optional host permission directly inside user click gesture
  const granted = await requestOriginPermission(parsed.origin);
  if (!granted) {
    renderSyncStatus({
      ...lastSyncState,
      syncing: false,
      syncPhase: null,
      lastError: `Permission denied for ${parsed.origin}`,
    });
    return;
  }

  const needsPermission = Boolean(lastSyncState.lastError && /permission/i.test(lastSyncState.lastError));
  const shouldResetRev = Boolean(
    !needsPermission && lastSyncState.lastError && /missing|rollback/i.test(lastSyncState.lastError)
  );
  setSyncBusy(true);
  renderSyncStatus({ ...lastSyncState, syncing: true, syncPhase: "checking" });
  const st = await sendBg({
    type: "CT_SYNC_SAVE",
    enabled: true,
    endpoint: parsed.endpoint,
    key: parsed.key,
    resetRev: shouldResetRev,
  });
  applySyncResponse(st);
  refreshSeenCount();
});

syncNowBtn?.addEventListener("click", triggerSyncNow);

// Copy key/setup link (never disables button, uses live status region)
syncCopyBtn?.addEventListener("click", async () => {
  const key = (syncKeyInput?.value || lastSyncState.key || "").trim();
  if (!key) return;
  const customEp = syncEndpointInput?.value?.trim();
  const isCustom = Boolean(customEp && customEp !== DEFAULT_SYNC_ENDPOINT);
  const toCopy = isCustom ? `${customEp}#${key}` : key;
  const defaultLabel = isCustom ? "Copy link" : "Copy key";
  clearTimeout(copyFeedbackTimer);

  let msg = "Copied";
  try {
    await navigator.clipboard.writeText(toCopy);
    syncCopyBtn.textContent = "Copied";
  } catch {
    msg = "Copy failed";
    syncCopyBtn.textContent = "Copy failed";
  }

  if (syncCopyStatus) {
    let announce = msg;
    if (announce === lastCopyAnnouncement) announce += "\u00A0";
    lastCopyAnnouncement = announce;
    syncCopyStatus.textContent = "";
    requestAnimationFrame(() => {
      syncCopyStatus.textContent = announce;
    });
  }

  copyFeedbackTimer = setTimeout(() => {
    copyFeedbackTimer = null;
    syncCopyBtn.textContent = defaultLabel;
    if (syncCopyStatus) syncCopyStatus.textContent = "";
  }, 1800);
});

syncDisableBtn?.addEventListener("click", async () => {
  setSyncBusy(true);
  const st = await sendBg({ type: "CT_SYNC_SAVE", enabled: false });
  applySyncResponse(st);
});

syncWipeBtn?.addEventListener("click", async () => {
  if (hasUnsavedSyncEdits()) return;
  const { endpoint, key } = lastSyncState;
  if (!armConfirm(syncWipeBtn, "Delete from " + hostLabel(endpoint) + "?", "Delete remote", 4000)) return;
  setSyncBusy(true);
  const st = await sendBg({ type: "CT_SYNC_WIPE_REMOTE", endpoint, key });
  applySyncResponse(st);
});

/* --------------------------------------------------------------------------
   LIVE REACTIVITY (storage changes, background sync phases, countdown tick)
   -------------------------------------------------------------------------- */
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[STORAGE_KEY]?.newValue) {
      settings = {
        ...DEFAULTS,
        ...changes[STORAGE_KEY].newValue,
        blockedLangs: normalizeBlockedLangs(changes[STORAGE_KEY].newValue.blockedLangs),
      };
      renderUI();
    }
    if (area === "local" && (changes[SYNC_CONFIG_KEY] || changes[SEEN_LOCAL_KEY])) {
      if (changes[SEEN_LOCAL_KEY]) liveTabSeenCount = null;
      sendBg({ type: "CT_SYNC_GET_STATUS" }).then((st) => {
        if (st) renderSyncStatus(st);
      });
    }
  });
} catch {}

try {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "CT_SYNC_STATE" && msg.status) {
      renderSyncStatus(msg.status);
    }
  });
} catch {}

// Refresh countdown & relative timestamps every second while popup is open
const tickId = setInterval(() => {
  if (
    lastSyncState.enabled &&
    !syncBusy &&
    (lastSyncState.dirty || lastSyncState.lastSyncAt || lastSyncState.nextAutoSyncAt)
  ) {
    const state = computeVisualState(lastSyncState);
    renderHeaderSync(lastSyncState, state);
    renderSyncCard(lastSyncState, state);
    if (syncActivityRow && !syncActivityRow.hidden && lastSyncState.lastSummary && lastSyncState.lastSyncAt) {
      syncActivityMeta.textContent = `${lastSyncState.lastSummary} · ${formatRelativeTime(lastSyncState.lastSyncAt)}`;
    }
  }
}, 1000);
window.addEventListener("pagehide", () => clearInterval(tickId));

// Initial hydration
sendBg({ type: "CT_SYNC_GET_STATUS" }).then((st) => {
  if (st) renderSyncStatus(st, true);
});
