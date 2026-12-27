// Shared default settings & pure helpers for CleanTwitter (2018-2020 Classic Edition)
// Toggle flags map directly to <html data-ct-*> attributes for 0ms pure-CSS switching.

export const DEFAULTS = Object.freeze({
  theme: "dim",            // "dim" (#15202B) | "lights-out" (#000000) | "native"
  classicBird: true,       // Restore Twitter Bird logo, favicon, and "Twitter" title
  classicAccents: true,    // Restore #1DA1F2 Twitter Blue buttons, active nav, tabs, circular avatars, "Tweet" label
  classicFont: true,       // Restore 2018-2020 system font stack (disable TwitterChirp)
  hideGrok: true,          // Remove Grok nav, dock, "Explain this post", composer image gen
  hidePremium: true,       // Remove Premium upsells, nav tab, Creator Studio
  cleanNav: true,          // Remove Calls, Follow, Articles from left nav (History holds Bookmarks + Likes: keep)
  hideAds: true,           // Collapse promoted timeline posts and promoted trends
  hideForYou: false,       // Keep "For you" tab visible by default (opt-in to hide)
  dedupeForYou: true,      // Prevent repeated & previously-seen tweets in "For you"
  blockAutoRefresh: true,  // Prevent X from auto-refreshing & wiping timeline on focus/poll
  noAutoplay: true,        // Videos play only when clicked (X autoplay was ~90% of feed traffic)
  hideSpaces: true,        // No live Spaces rings on avatars (their polling was ~1/3 of all API calls)
  webpImages: true,        // Load timeline photos as WebP (35-43% smaller than JPEG)
  unblurMedia: false,      // Remove NSFW warnings: skip profile "Caution" screen, reveal blurred media (opt-in)
  strictPrivacy: true,     // Block telemetry/beacons/trackers, strip tracking params, no-referrer links
  unshortenTco: true,      // Replace t.co links with original expanded URLs (cleaned of trackers)
  quickCopy: true,         // Add 1-click clean link copy button (no ?s/&t tracking) to tweets
  hideViews: true,         // Hide post view count / analytics icon in tweet action bar
  hidePaidChecks: true,    // Hide paid X Premium checkmarks (keep Business & Gov badges)
  hideAllChecks: false,    // Hide ALL verification checkmarks
  hideDock: true,          // Hide bottom-right floating Chat/Grok dock
  hideNews: true,          // Hide AI "Today's News" sidebar card
  hideTrends: true,        // Hide "What's happening" / Trends sidebar card
  hideWhoToFollow: true,   // Hide "Who to follow" sidebar card
  hideFooter: true,        // Hide sidebar legal footer
  hideBookmarksBtn: false, // Hide bookmark icon in tweet action bar (2018-2020 style)
  zenMode: false,          // Hide entire right sidebar & center the 600px timeline
  blockedLangs: [],        // ISO-639-1 language codes to hide in timeline (e.g. ["ar", "hi"])
});

export const FLAG_ATTR_MAP = Object.freeze({
  classicBird: "data-ct-bird",
  classicAccents: "data-ct-accents",
  classicFont: "data-ct-font",
  hideGrok: "data-ct-no-grok",
  hidePremium: "data-ct-no-premium",
  cleanNav: "data-ct-clean-nav",
  hideAds: "data-ct-no-ads",
  hideForYou: "data-ct-no-foryou",
  dedupeForYou: "data-ct-dedupe-foryou",
  blockAutoRefresh: "data-ct-no-autorefresh",
  noAutoplay: "data-ct-no-autoplay",
  hideSpaces: "data-ct-no-spaces",
  webpImages: "data-ct-webp",
  unblurMedia: "data-ct-unblur",
  strictPrivacy: "data-ct-privacy",
  unshortenTco: "data-ct-unshorten",
  quickCopy: "data-ct-quick-copy",
  hideViews: "data-ct-no-views",
  hidePaidChecks: "data-ct-no-paid-checks",
  hideAllChecks: "data-ct-no-all-checks",
  hideDock: "data-ct-no-dock",
  hideNews: "data-ct-no-news",
  hideTrends: "data-ct-no-trends",
  hideWhoToFollow: "data-ct-no-wtf",
  hideFooter: "data-ct-no-footer",
  hideBookmarksBtn: "data-ct-no-bookmark",
  zenMode: "data-ct-zen",
});

export const LANGUAGE_PRESETS = Object.freeze([
  { code: "en", label: "EN", name: "English" },
  { code: "tr", label: "TR", name: "Turkish" },
  { code: "ar", label: "AR", name: "Arabic" },
  { code: "hi", label: "HI", name: "Hindi" },
  { code: "ja", label: "JA", name: "Japanese" },
  { code: "zh", label: "ZH", name: "Chinese" },
  { code: "ko", label: "KO", name: "Korean" },
  { code: "ru", label: "RU", name: "Russian" },
  { code: "es", label: "ES", name: "Spanish" },
  { code: "pt", label: "PT", name: "Portuguese" },
  { code: "fr", label: "FR", name: "French" },
  { code: "de", label: "DE", name: "German" },
  { code: "fa", label: "FA", name: "Persian" },
  { code: "id", label: "ID", name: "Indonesian" },
  { code: "ur", label: "UR", name: "Urdu" },
  { code: "th", label: "TH", name: "Thai" },
]);

export const STORAGE_KEY = "cleantwitter_settings_v1";
export const SEEN_STORAGE_KEY = "cleantwitter_seen_foryou_v1";
export const SEEN_LOCAL_KEY = "cleantwitter_seen_local_v1";
export const MAX_SEEN_IDS = 5000;
export const SEEN_TTL_SEC = 48 * 60 * 60;
export const SETTINGS_META_KEY = "cleantwitter_settings_meta_v1";
export const SYNC_CONFIG_KEY = "cleantwitter_sync_config_v1";
export const DEFAULT_SYNC_ENDPOINT = "https://cleantwitter-sync.2g8nbyrb.workers.dev";
export const DNR_RULESET_ID = "telemetry_blocker";

// Safe universal tracking query params (never touch search q/f/src, YouTube v, OAuth tokens, etc.)
const UNIVERSAL_TRACKING_PARAMS = new Set([
  "twclid",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "utm_name",
  "utm_reader",
  "utm_brand",
  "utm_pubreferrer",
  "utm_swu",
  "fbclid",
  "gclid",
  "gbraid",
  "wbraid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "yclid",
  "_hsenc",
  "_hsmi",
  "hsctatracking",
  "mkt_tok",
  "ref_src",
  "ref_url",
  "cn",
  "cxt",
  "oly_anon_id",
  "oly_enc_id",
  "vero_id",
  "spm",
]);

const X_HOSTS = new Set(["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]);
const STATUS_PATH_RE = /^\/([A-Za-z0-9_]{1,32})\/status\/(\d+)/;
const LANG_CODE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/;

/** Normalize and validate an array or comma-separated list of ISO language codes. */
export function normalizeBlockedLangs(input) {
  const list = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[\s,;]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const code = raw.trim().toLowerCase();
    if (!code || !LANG_CODE_RE.test(code) || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

/**
 * Strip tracking parameters from any HTTP(S) URL without breaking functional parameters.
 * On x.com / twitter.com /status/ URLs, also strips X's share tracking params (`s`, `t`).
 */
export function cleanTrackingUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return rawUrl;

  const host = parsed.hostname.toLowerCase();
  const isX = X_HOSTS.has(host);
  const isStatus = isX && STATUS_PATH_RE.test(parsed.pathname);
  const isYouTube = host === "youtu.be" || host.endsWith(".youtube.com") || host === "youtube.com";

  let changed = false;
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (
      UNIVERSAL_TRACKING_PARAMS.has(lower) ||
      (isStatus && (lower === "s" || lower === "t")) ||
      (isYouTube && lower === "si")
    ) {
      parsed.searchParams.delete(key);
      changed = true;
    }
  }

  return changed ? parsed.toString() : rawUrl;
}

/** Build a canonical, zero-tracking tweet URL from a path or full URL. */
export function canonicalTweetUrl(href) {
  if (!href || typeof href !== "string") return null;
  let pathname = href;
  if (href.startsWith("http://") || href.startsWith("https://")) {
    try {
      const u = new URL(href);
      if (!X_HOSTS.has(u.hostname.toLowerCase())) return null;
      pathname = u.pathname;
    } catch {
      return null;
    }
  }
  const m = pathname.match(STATUS_PATH_RE);
  if (!m) return null;
  return `https://x.com/${m[1]}/status/${m[2]}`;
}

const META_REFRESH_RE = /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'>\s]+)/i;
const JS_REPLACE_RE = /location\.replace\(\s*["'](https?:\/\/[^"']+)["']\s*\)/i;
const TITLE_URL_RE = /<title>\s*(https?:\/\/[^<\s]+)\s*<\/title>/i;

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&#x2F;/gi, "/")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Extract destination URL from t.co HTML redirect interstitials. */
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

export function mergeSeenEntries(localEntries, localClearedAt = 0, remoteEntries = [], remoteClearedAt = 0, nowSec = Math.floor(Date.now() / 1000)) {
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
      if (!Array.isArray(e) || typeof e[0] !== "string" || !Number.isFinite(e[1])) continue;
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
