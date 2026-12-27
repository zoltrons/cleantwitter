/* ==========================================================================
   CleanTwitter On-Demand MV3 Service Worker (0 MB RAM when idle)
   Resolves opaque embedded-card `t.co` URLs that X's API omits from JSON
   using a cookieless, refererless fetch (backed by DNR Cookie/Referer strip),
   then scrubs tracking params before returning the original destination URL.
   ========================================================================== */

import { cleanTrackingUrl, extractRedirectFromHtml } from "./config.js";
import { handleSyncMessage, initSyncBackground } from "./sync-engine.js";

export { extractRedirectFromHtml };

const TCO_RE = /^https?:\/\/t\.co\/[A-Za-z0-9]+$/i;

const cache = new Map();
const MAX_CACHE = 1000;

async function resolveTcoCookieless(rawUrl, stripTrackers = true) {
  const normalized = String(rawUrl || "").trim().replace(/^http:/i, "https:");
  if (!TCO_RE.test(normalized)) return null;

  if (cache.has(normalized)) {
    const cached = cache.get(normalized);
    return stripTrackers ? cleanTrackingUrl(cached) : cached;
  }

  try {
    const res = await fetch(normalized, {
      method: "GET",
      signal: AbortSignal.timeout(6000),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "manual",
      cache: "no-store",
    });

    let dest = res.headers.get("location");
    if (!dest && res.ok) {
      const html = await res.text();
      dest = extractRedirectFromHtml(html);
    }

    if (dest && /^https?:\/\//i.test(dest) && !TCO_RE.test(dest)) {
      if (cache.size >= MAX_CACHE) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(normalized, dest);
      return stripTrackers ? cleanTrackingUrl(dest) : dest;
    }
  } catch {}

  return null;
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  initSyncBackground();

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "CT_RESOLVE_TCO" && typeof msg.url === "string") {
      // Only our content scripts on X may ask; content scripts are the least trusted extension context
      if (!/^https:\/\/(?:x|twitter)\.com\//.test(sender.url || "")) return;
      resolveTcoCookieless(msg.url, msg.strictPrivacy !== false)
        .then((resolved) => sendResponse({ resolved }))
        .catch(() => sendResponse({ resolved: null }));
      return true; // keep channel open for async response
    }

    if (
      typeof msg.type === "string" &&
      msg.type !== "CT_SYNC_STATE" &&
      (msg.type.startsWith("CT_SYNC_") || msg.type.startsWith("CT_SEEN_") || msg.type === "CT_CLEAR_SEEN_GLOBAL")
    ) {
      handleSyncMessage(msg, sender)
        .then((res) => {
          if (res !== undefined) sendResponse(res);
        })
        .catch((err) => sendResponse({ error: err?.message || "Sync error" }));
      return true;
    }
  });
}
