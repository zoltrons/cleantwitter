import { DEFAULTS, SEEN_LOCAL_KEY, SEEN_STORAGE_KEY, STORAGE_KEY, mergeSeenEntries } from "./config.js";
import {
  bootRuntime,
  clearSeenForYou,
  getSeenCount,
  mergeExternalSeen,
} from "./runtime.js";

function resolveTcoViaBackground(url, strictPrivacy) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        { type: "CT_RESOLVE_TCO", url, strictPrivacy },
        (res) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(res?.resolved || null);
        }
      );
    } catch {
      resolve(null);
    }
  });
}

function pushSeenToBackground(entries) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: "CT_SEEN_PUSH", entries }, (res) => {
        resolve(!chrome.runtime.lastError && typeof res?.count === "number");
      });
    } catch {
      resolve(false);
    }
  });
}

function notifySeenClearToBackground(clearedAt) {
  try {
    chrome.runtime.sendMessage({ type: "CT_SEEN_CLEAR", clearedAt }, () => {
      void chrome.runtime?.lastError;
    });
  } catch {}
}

bootRuntime(
  (cb) => {
    try {
      chrome.storage.local.get(STORAGE_KEY, (res) => {
        if (chrome.runtime.lastError) return;
        if (res?.[STORAGE_KEY]) {
          cb(res[STORAGE_KEY]);
          return;
        }
        if (chrome.storage.sync?.get) {
          chrome.storage.sync.get(STORAGE_KEY, (legacy) => {
            cb((!chrome.runtime.lastError && legacy?.[STORAGE_KEY]) || DEFAULTS);
          });
        } else {
          cb(DEFAULTS);
        }
      });
    } catch {}
  },
  (cb) => {
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes[STORAGE_KEY]?.newValue) {
          cb({ ...DEFAULTS, ...changes[STORAGE_KEY].newValue });
        }
        if (area === "local" && changes[SEEN_LOCAL_KEY]?.newValue) {
          const val = changes[SEEN_LOCAL_KEY].newValue;
          mergeExternalSeen(val.entries || [], val.clearedAt || 0, {
            applyToPreviouslySeen: false,
          });
        }
      });
    } catch {}
  },
  resolveTcoViaBackground,
  {
    onFlush: pushSeenToBackground,
    onClear: notifySeenClearToBackground,
  }
);

// Retire the old website cache only after the extension has accepted its reads.
try {
  chrome.runtime.sendMessage({ type: "CT_SEEN_GET_LOCAL" }, async (remote) => {
    if (chrome.runtime.lastError || !Array.isArray(remote?.entries)) return;
    mergeExternalSeen(remote.entries, remote.clearedAt, { applyToPreviouslySeen: true });
    try {
      const old = localStorage.getItem(SEEN_STORAGE_KEY);
      if (!old) return;
      const { entries } = mergeSeenEntries(JSON.parse(old), remote.clearedAt);
      if (!entries.length || await pushSeenToBackground(entries)) {
        localStorage.removeItem(SEEN_STORAGE_KEY);
      }
    } catch {}
  });
} catch {}

try {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "CT_GET_SEEN_COUNT") {
      sendResponse({ count: getSeenCount() });
      return;
    }
    if (msg.type === "CT_CLEAR_SEEN") {
      clearSeenForYou({ notifySync: !msg.fromSync });
      sendResponse({ ok: true, count: 0 });
    }
  });
} catch {}
