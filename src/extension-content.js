import { DEFAULTS, SEEN_LOCAL_KEY, STORAGE_KEY } from "./config.js";
import {
  bootRuntime,
  clearSeenForYou,
  getSeenCount,
  getSeenEntries,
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
  if (!Array.isArray(entries) || entries.length === 0) return;
  try {
    chrome.runtime.sendMessage({ type: "CT_SEEN_PUSH", entries }, () => {
      void chrome.runtime?.lastError;
    });
  } catch {}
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
        if (!chrome.runtime.lastError && res && res[STORAGE_KEY]) {
          cb(res[STORAGE_KEY]);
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

// Hydrate seen store from extension local storage (includes remote-synced seen tweets)
// and seed background storage with any pre-existing localStorage entries.
try {
  chrome.runtime.sendMessage({ type: "CT_SEEN_GET_LOCAL" }, (remote) => {
    if (chrome.runtime.lastError) return;
    const localBefore = getSeenEntries();
    if (remote && (Array.isArray(remote.entries) || typeof remote.clearedAt === "number")) {
      mergeExternalSeen(remote.entries || [], remote.clearedAt || 0, {
        applyToPreviouslySeen: true,
      });
    }
    if (localBefore.length > 0) {
      pushSeenToBackground(localBefore);
    }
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
