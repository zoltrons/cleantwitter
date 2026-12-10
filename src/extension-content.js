import { DEFAULTS, STORAGE_KEY } from "./config.js";
import { bootRuntime, clearSeenForYou, getSeenCount } from "./runtime.js";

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

bootRuntime(
  (cb) => {
    try {
      chrome.storage.sync.get(STORAGE_KEY, (res) => {
        if (!chrome.runtime.lastError && res && res[STORAGE_KEY]) {
          cb(res[STORAGE_KEY]);
        }
      });
    } catch {}
  },
  (cb) => {
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "sync" && changes[STORAGE_KEY]?.newValue) {
          cb({ ...DEFAULTS, ...changes[STORAGE_KEY].newValue });
        }
      });
    } catch {}
  },
  resolveTcoViaBackground
);

try {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "CT_GET_SEEN_COUNT") {
      sendResponse({ count: getSeenCount() });
      return;
    }
    if (msg.type === "CT_CLEAR_SEEN") {
      clearSeenForYou();
      sendResponse({ ok: true, count: 0 });
    }
  });
} catch {}
