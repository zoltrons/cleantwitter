import {
  DEFAULT_SYNC_ENDPOINT,
  DEFAULTS,
  DNR_RULESET_ID,
  LANGUAGE_PRESETS,
  STORAGE_KEY,
  normalizeBlockedLangs,
} from "./config.js";
import { generateSyncKey, parseSetupInput } from "./sync-core.js";

const PRESET_CODES = new Set(LANGUAGE_PRESETS.map((p) => p.code));
let settings = { ...DEFAULTS, blockedLangs: [] };

const chipsContainer = document.getElementById("lang-chips");
const customInput = document.getElementById("custom-langs");
const langCountBadge = document.getElementById("lang-count");
const clearLangsBtn = document.getElementById("clear-langs-btn");
const seenCountLabel = document.getElementById("seen-count-label");
const clearSeenBtn = document.getElementById("clear-seen-btn");
const syncDetails = document.getElementById("sync-details");
const syncPill = document.getElementById("sync-pill");
const syncStatus = document.getElementById("sync-status");
const syncServerDetails = document.getElementById("sync-server-details");
const syncServerLabel = document.getElementById("sync-server-label");
const syncEndpointInput = document.getElementById("sync-endpoint");
const syncResetEndpointBtn = document.getElementById("sync-reset-endpoint");
const syncKeyInput = document.getElementById("sync-key");
const syncToggleKeyBtn = document.getElementById("sync-toggle-key");
const syncGenKeyBtn = document.getElementById("sync-gen-key");
const syncSaveBtn = document.getElementById("sync-save-btn");
const syncNowBtn = document.getElementById("sync-now-btn");
const syncCopyBtn = document.getElementById("sync-copy-btn");
const syncDisableBtn = document.getElementById("sync-disable-btn");
const syncWipeBtn = document.getElementById("sync-wipe-btn");
let lastSyncError = null;
let lastSyncState = { enabled: false, endpoint: DEFAULT_SYNC_ENDPOINT, key: "" };
let wipeConfirmTimer = null;

function buildLanguageChips() {
  if (!chipsContainer) return;
  chipsContainer.innerHTML = "";
  for (const preset of LANGUAGE_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ct-chip";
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
  if (blocked.has(code)) {
    blocked.delete(code);
  } else {
    blocked.add(code);
  }
  settings = { ...settings, blockedLangs: [...blocked] };
  renderLanguages();
  save();
}

function renderLanguages() {
  const blocked = normalizeBlockedLangs(settings.blockedLangs);
  const blockedSet = new Set(blocked);

  if (chipsContainer) {
    for (const btn of chipsContainer.querySelectorAll(".ct-chip")) {
      const active = blockedSet.has(btn.dataset.lang);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  if (customInput && document.activeElement !== customInput) {
    const customCodes = blocked.filter((c) => !PRESET_CODES.has(c));
    customInput.value = customCodes.join(", ");
  }

  if (langCountBadge) {
    langCountBadge.textContent = String(blocked.length);
    langCountBadge.hidden = blocked.length === 0;
  }
  if (clearLangsBtn) {
    clearLangsBtn.hidden = blocked.length === 0;
  }
}

function renderUI() {
  for (const radio of document.querySelectorAll('input[name="theme"]')) {
    radio.checked = radio.value === (settings.theme || "dim");
  }
  for (const input of document.querySelectorAll('input[type="checkbox"][data-key]')) {
    const key = input.dataset.key;
    input.checked = Boolean(settings[key]);
  }
  renderLanguages();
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

function save() {
  chrome.storage.sync.set({ [STORAGE_KEY]: settings });
  syncPrivacyRuleset(Boolean(settings.strictPrivacy));
}

function queryActiveXTab(msg, cb) {
  try {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs?.[0];
      if (!tab?.id || !/^https:\/\/(?:x|twitter)\.com\//.test(tab.url || "")) {
        cb?.(null);
        return;
      }
      chrome.tabs.sendMessage(tab.id, msg, (res) => {
        if (chrome.runtime.lastError) {
          cb?.(null);
          return;
        }
        cb?.(res);
      });
    });
  } catch {
    cb?.(null);
  }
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

function refreshSeenCount() {
  queryActiveXTab({ type: "CT_GET_SEEN_COUNT" }, (res) => {
    if (!seenCountLabel) return;
    if (res && typeof res.count === "number") {
      seenCountLabel.textContent = `${res.count} seen posts remembered`;
      return;
    }
    sendBg({ type: "CT_SYNC_GET_STATUS" }).then((st) => {
      if (!seenCountLabel) return;
      if (st && typeof st.seenCount === "number") {
        seenCountLabel.textContent = `${st.seenCount} seen posts remembered`;
      } else {
        seenCountLabel.textContent = "Seen memory active on For You";
      }
    });
  });
}

function formatRelativeTime(ms) {
  if (!ms) return "never";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 10) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

function updateServerLabel(endpoint) {
  const effective = (endpoint || "").trim() || DEFAULT_SYNC_ENDPOINT;
  const isCustom = effective !== DEFAULT_SYNC_ENDPOINT;
  if (syncServerLabel) {
    try {
      const host = new URL(effective).host;
      syncServerLabel.textContent = isCustom
        ? `Server: Custom (${host})`
        : "Server: Built-in zero-knowledge relay";
    } catch {
      syncServerLabel.textContent = "Server: Custom";
    }
  }
  if (syncCopyBtn) {
    syncCopyBtn.textContent = isCustom ? "Copy Setup" : "Copy Key";
  }
}

function renderSyncStatus(st, hydrateInputs = false) {
  if (!st || !syncPill || !syncStatus) return;
  lastSyncError = st.lastError || null;
  lastSyncState = { ...lastSyncState, ...st };

  const effectiveEndpoint = st.endpoint || DEFAULT_SYNC_ENDPOINT;
  const isCustom = effectiveEndpoint !== DEFAULT_SYNC_ENDPOINT;

  if (hydrateInputs) {
    if (syncEndpointInput) {
      syncEndpointInput.placeholder = DEFAULT_SYNC_ENDPOINT;
      if (!syncEndpointInput.value && isCustom) {
        syncEndpointInput.value = effectiveEndpoint;
      }
    }
    if (syncKeyInput && !syncKeyInput.value && st.key) {
      syncKeyInput.value = st.key;
    }
    if (syncServerDetails && isCustom) {
      syncServerDetails.open = true;
    }
    if (syncDetails && st.lastError) {
      syncDetails.open = true;
    }
  }

  updateServerLabel(syncEndpointInput?.value || effectiveEndpoint);

  if (st.lastError) {
    syncPill.textContent = "Error";
    syncPill.dataset.state = "err";
    syncStatus.textContent = st.lastError;
    syncStatus.dataset.error = "1";
  } else if (st.enabled) {
    syncPill.textContent = st.syncing ? "Syncing..." : "On";
    syncPill.dataset.state = "ok";
    const when = st.lastSyncAt ? `Synced ${formatRelativeTime(st.lastSyncAt)}` : "Connected";
    const revTag = st.lastRev ? ` · rev ${st.lastRev}` : "";
    syncStatus.textContent = `${when}${revTag} · ${st.seenCount ?? 0} seen · 64 KB E2EE`;
    delete syncStatus.dataset.error;
  } else {
    syncPill.textContent = "Off";
    delete syncPill.dataset.state;
    syncStatus.textContent =
      "Zero-knowledge E2EE sync (fixed 64 KB padded blob, anti-rollback, zero accounts).";
    delete syncStatus.dataset.error;
  }

  if (syncSaveBtn) {
    syncSaveBtn.textContent = st.enabled ? "Save" : "Enable & Sync";
  }
  if (syncNowBtn) syncNowBtn.hidden = !st.enabled;
  if (syncCopyBtn) syncCopyBtn.hidden = !st.key;
  if (syncDisableBtn) syncDisableBtn.hidden = !st.enabled;
  if (syncWipeBtn) syncWipeBtn.hidden = !st.key;
}

function setSyncBusy(busy) {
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

buildLanguageChips();

chrome.storage.sync.get(STORAGE_KEY, (res) => {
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

for (const radio of document.querySelectorAll('input[name="theme"]')) {
  radio.addEventListener("change", () => {
    if (radio.checked) {
      settings = { ...settings, theme: radio.value };
      save();
    }
  });
}

for (const input of document.querySelectorAll('input[type="checkbox"][data-key]')) {
  input.addEventListener("change", () => {
    const key = input.dataset.key;
    settings = { ...settings, [key]: input.checked };
    save();
  });
}

let customTimer = null;
customInput?.addEventListener("input", () => {
  clearTimeout(customTimer);
  customTimer = setTimeout(() => {
    const presetSelected = normalizeBlockedLangs(settings.blockedLangs).filter((c) =>
      PRESET_CODES.has(c)
    );
    const customSelected = normalizeBlockedLangs(customInput.value);
    settings = {
      ...settings,
      blockedLangs: normalizeBlockedLangs([...presetSelected, ...customSelected]),
    };
    renderLanguages();
    save();
  }, 220);
});

clearLangsBtn?.addEventListener("click", () => {
  settings = { ...settings, blockedLangs: [] };
  if (customInput) customInput.value = "";
  renderLanguages();
  save();
});

clearSeenBtn?.addEventListener("click", () => {
  sendBg({ type: "CT_CLEAR_SEEN_GLOBAL" }).then((res) => {
    if (seenCountLabel) {
      seenCountLabel.textContent = res?.ok
        ? "0 seen posts remembered"
        : "Open x.com to clear seen memory";
    }
    sendBg({ type: "CT_SYNC_GET_STATUS" }).then((st) => renderSyncStatus(st));
  });
});

document.getElementById("reset-btn")?.addEventListener("click", () => {
  settings = { ...DEFAULTS, blockedLangs: [] };
  if (customInput) customInput.value = "";
  renderUI();
  save();
});

// Keep popup UI in sync if remote sync pulls updated settings while popup is open
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && changes[STORAGE_KEY]?.newValue) {
      settings = {
        ...DEFAULTS,
        ...changes[STORAGE_KEY].newValue,
        blockedLangs: normalizeBlockedLangs(changes[STORAGE_KEY].newValue.blockedLangs),
      };
      renderUI();
    }
  });
} catch {}

// Auto-split pasted "https://worker.workers.dev#<syncKey>" into either field
function handleCombinedPaste(raw) {
  const hashIdx = raw.indexOf("#");
  if (hashIdx === -1 || !/^https?:\/\//i.test(raw.trim())) return false;
  const ep = raw.slice(0, hashIdx).trim();
  const k = raw.slice(hashIdx + 1).trim();
  if (!ep || !k) return false;
  if (syncEndpointInput) {
    syncEndpointInput.value = ep === DEFAULT_SYNC_ENDPOINT ? "" : ep;
  }
  if (syncKeyInput) syncKeyInput.value = k;
  if (syncServerDetails && ep !== DEFAULT_SYNC_ENDPOINT) syncServerDetails.open = true;
  updateServerLabel(ep);
  return true;
}

syncEndpointInput?.addEventListener("input", () => {
  if (!handleCombinedPaste(syncEndpointInput.value)) {
    updateServerLabel(syncEndpointInput.value);
  }
});

syncKeyInput?.addEventListener("input", () => {
  handleCombinedPaste(syncKeyInput.value);
});

syncResetEndpointBtn?.addEventListener("click", () => {
  if (syncEndpointInput) syncEndpointInput.value = "";
  updateServerLabel(DEFAULT_SYNC_ENDPOINT);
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
});

syncSaveBtn?.addEventListener("click", async () => {
  if (!syncKeyInput) return;
  let parsed;
  try {
    parsed = parseSetupInput(syncEndpointInput?.value || "", syncKeyInput.value);
    if (!parsed.key) {
      parsed.key = generateSyncKey();
    }
    if (syncEndpointInput) {
      syncEndpointInput.value = parsed.isCustomEndpoint ? parsed.endpoint : "";
    }
    syncKeyInput.value = parsed.key;
  } catch (err) {
    renderSyncStatus({ ...lastSyncState, lastError: err.message });
    return;
  }

  // Must request optional host permission directly inside user click gesture
  const granted = await requestOriginPermission(parsed.origin);
  if (!granted) {
    renderSyncStatus({
      ...lastSyncState,
      lastError: `Permission denied for ${parsed.origin}`,
    });
    return;
  }

  const shouldResetRev = Boolean(lastSyncError && /missing|rollback/i.test(lastSyncError));
  setSyncBusy(true);
  if (syncPill) syncPill.textContent = "Syncing...";
  const st = await sendBg({
    type: "CT_SYNC_SAVE",
    enabled: true,
    endpoint: parsed.endpoint,
    key: parsed.key,
    resetRev: shouldResetRev,
  });
  setSyncBusy(false);
  renderSyncStatus(st);
  refreshSeenCount();
});

syncNowBtn?.addEventListener("click", async () => {
  setSyncBusy(true);
  if (syncPill) syncPill.textContent = "Syncing...";
  const st = await sendBg({ type: "CT_SYNC_NOW" });
  setSyncBusy(false);
  renderSyncStatus(st);
  refreshSeenCount();
});

syncCopyBtn?.addEventListener("click", async () => {
  const key = syncKeyInput?.value?.trim();
  if (!key) return;
  const customEp = syncEndpointInput?.value?.trim();
  const toCopy = customEp && customEp !== DEFAULT_SYNC_ENDPOINT ? `${customEp}#${key}` : key;
  try {
    await navigator.clipboard.writeText(toCopy);
    const orig = syncCopyBtn.textContent;
    syncCopyBtn.textContent = "Copied!";
    setTimeout(() => {
      syncCopyBtn.textContent = orig;
    }, 1400);
  } catch {}
});

syncDisableBtn?.addEventListener("click", async () => {
  setSyncBusy(true);
  const st = await sendBg({ type: "CT_SYNC_SAVE", enabled: false });
  setSyncBusy(false);
  renderSyncStatus(st);
});

syncWipeBtn?.addEventListener("click", async () => {
  if (!syncWipeBtn) return;
  // Two-click inline confirmation (window.confirm dismisses Chromium extension popups)
  if (syncWipeBtn.dataset.armed !== "1") {
    syncWipeBtn.dataset.armed = "1";
    syncWipeBtn.textContent = "Confirm Wipe?";
    clearTimeout(wipeConfirmTimer);
    wipeConfirmTimer = setTimeout(() => {
      delete syncWipeBtn.dataset.armed;
      syncWipeBtn.textContent = "Wipe";
    }, 4000);
    return;
  }
  clearTimeout(wipeConfirmTimer);
  delete syncWipeBtn.dataset.armed;
  syncWipeBtn.textContent = "Wipe";
  setSyncBusy(true);
  const st = await sendBg({ type: "CT_SYNC_WIPE_REMOTE" });
  setSyncBusy(false);
  renderSyncStatus(st);
});

sendBg({ type: "CT_SYNC_GET_STATUS" }).then((st) => renderSyncStatus(st, true));
