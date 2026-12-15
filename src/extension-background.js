/* ==========================================================================
   CleanTwitter On-Demand MV3 Service Worker (0 MB RAM when idle)
   Resolves opaque embedded-card `t.co` URLs that X's API omits from JSON
   using a cookieless, refererless fetch (backed by DNR Cookie/Referer strip),
   then scrubs tracking params before returning the original destination URL.
   ========================================================================== */

import { cleanTrackingUrl } from "./config.js";

const TCO_RE = /^https?:\/\/t\.co\/[A-Za-z0-9]+$/i;
const META_REFRESH_RE = /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'>\s]+)/i;
const JS_REPLACE_RE = /location\.replace\(\s*["'](https?:\/\/[^"']+)["']\s*\)/i;
const TITLE_URL_RE = /<title>\s*(https?:\/\/[^<\s]+)\s*<\/title>/i;

const cache = new Map();
const MAX_CACHE = 1000;

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&#x2F;/gi, "/")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function extractRedirectFromHtml(html) {
  if (!html || typeof html !== "string") return null;
  const meta = html.match(META_REFRESH_RE);
  if (meta?.[1]) return decodeHtmlEntities(meta[1].trim());
  const js = html.match(JS_REPLACE_RE);
  if (js?.[1]) return js[1].replace(/\\\//g, "/").trim();
  const title = html.match(TITLE_URL_RE);
  if (title?.[1]) return decodeHtmlEntities(title[1].trim());
  return null;
}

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
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== "CT_RESOLVE_TCO" || typeof msg.url !== "string") return;
    // Only our content scripts on X may ask; content scripts are the least trusted extension context
    if (!/^https:\/\/(?:x|twitter)\.com\//.test(sender.url || "")) return;
    resolveTcoCookieless(msg.url, msg.strictPrivacy !== false)
      .then((resolved) => sendResponse({ resolved }))
      .catch(() => sendResponse({ resolved: null }));
    return true; // keep channel open for async response
  });
}
