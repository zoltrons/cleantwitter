/* ==========================================================================
   CleanTwitter MAIN-World Hook
   Runs at document_start in the page JS context (world: "MAIN").
   1. Strict Privacy Shield: neutralizes telemetry beacons, jot/ces logs,
      ad-attribution requests, and clipboard/URL tracking params with 0 retries.
   2. Auto-Refresh Blocker: blocks unwanted background HomeTimeline /
      HomeLatestTimeline polling & tab-focus auto-refreshes while preserving
      initial loads, infinite scroll (cursor), tab clicks, and manual refreshes.
   3. Zero-Gap GraphQL Pre-Filter: strips promoted ads, blocked-language tweets,
      and previously-seen For You repeats BEFORE React/TanStack Virtual renders
      them (0px gap, 0 wasted renders, safety floor so For You never starves).
   4. Passive Metadata Tap: extracts `t.co` -> `expanded_url` and tweet `lang`
      from all X API JSON responses with zero extra network requests.
   ========================================================================== */

import {
  FLAG_ATTR_MAP,
  MAX_SEEN_IDS,
  SEEN_TTL_SEC,
  mergeSeenEntries,
  SEEN_STORAGE_KEY,
  STORAGE_KEY,
  cleanTrackingUrl,
  normalizeBlockedLangs,
} from "./config.js";

const TELEMETRY_PATTERNS = [
  /\/(?:i\/api\/)?(?:1\.1|2)\/jot\//i,
  /\/(?:i\/api\/)?1\.1\/(?:graphql\/)?ces\//i,
  /\/(?:i\/api\/)?1\.1\/promoted_content\/log\.json/i,
  /\/(?:i\/api\/)?1\.1\/branch\/init\.json/i,
  /\/(?:i\/api\/)?1\.1\/onboarding\/attribution/i,
  /\/(?:i\/api\/)?1\.1\/telemetry\//i,
  /\/(?:i\/api\/)?1\.1\/metrics\//i,
  /\/(?:i\/api\/)?1\.1\/client_error\//i,
  /^https?:\/\/(?:analytics|ads-api)\.(?:x|twitter)\.com\//i,
  /^https?:\/\/(?:static\.)?ads-twitter\.com\//i,
  /^https?:\/\/t\.co\/(?:1\/)?i\/adsct/i,
  /^https?:\/\/(?:www\.)?google-analytics\.com\//i,
  /^https?:\/\/(?:www\.)?googletagmanager\.com\//i,
  /^https?:\/\/api2\.branch\.io\//i,
  /^https?:\/\/(?:[a-z0-9-]+\.)*sentry\.io\//i,
  /\/(?:i\/api\/)?1\.1\/(?:scribe|attribution)(?:[/.?]|$)/i,
  /\/(?:i\/api\/1\.1\/|1\.1\/|i\/)csp_report/i,
  /^https?:\/\/ads\.(?:x|twitter)\.com\//i,
];

// Keys that only exist (non-null) on ad entries, in both snake_case and camelCase XDS payloads
const PROMO_KEY_RE = /^(?:promoted_?metadata|promoted_?content|ad_?metadata)$/i;
const ENTRY_ARRAY_KEYS = new Set(["entries", "items", "moduleItems", "module_items"]);

const API_INSPECT_RE = /(?:\/i\/api)?\/(?:graphql|1\.1|2)\//i;
const GRAPHQL_RE = /(?:\/i\/api)?\/graphql\//i;
const API_HOST_RE = /^https:\/\/api\.x\.com\/(?=(?:graphql|1\.1|2|fleets)\/)/;
// Sidebar cards CleanTwitter hides anyway: answer locally instead of paying a round trip + render.
// grokTabEducationQuery refetches in a loop and exploreSidebarQuery shows an empty card, so both stay live.
const HIDDEN_WIDGET_OPS = {
  newsSidebarQuery: "hideNews",
  whoToFollowListQuery: "hideWhoToFollow",
  sportsRailScoresFollowsQuery: "hideTrends",
  usePremiumPaywallOnLoadMutation: "hidePremium",
  grokAccountJwtQuery: "hideGrok",
  xLegacySubscriptionsInventoryQuery: "hidePremium",
};
// Live Spaces rings on avatars: polled on every page, answered locally with "nothing live"
const SPACES_POLL_RE = /\/fleets\/v1\/(avatar_content|fleetline)(?:[/?#]|$)/;
const SPACES_EMPTY = {
  avatar_content: '{"users":{},"refresh_delay_secs":3600}',
  fleetline: '{"hydrated_threads":[],"refresh_delay_secs":3600,"threads":[]}',
};
const GRAPHQL_OP_RE = /\/graphql\/[^/?#]+\/([A-Za-z]+)(?:[/?#]|$)/;
const AUTOPLAY_PREFS_RE = /\/graphql\/[^/?#]+\/(?:videoPreferencesQuery|autoplaySettingsQuery)(?:[/?#]|$)/i;
const HOME_TIMELINE_RE = /^\/(?:i\/api\/)?graphql\/[^/]+\/(HomeTimeline|HomeLatestTimeline)\/?$/;
const TCO_RE = /^https?:\/\/t\.co\/[A-Za-z0-9]+/i;
// X beacons web-vitals logs ("perftown") with an ads impression id here; beacon-only, so data calls stay safe
const BEACON_TELEMETRY_RE = /\/1\.1\/graphql\/viewer_context\.json/i;
const MIN_FORYOU_BATCH_FLOOR = 3; // Never starve For You batch below 3 organic tweets
const EXPLICIT_REFRESH_WINDOW_MS = 2500;

export function isTelemetryUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  for (let i = 0; i < TELEMETRY_PATTERNS.length; i++) {
    if (TELEMETRY_PATTERNS[i].test(rawUrl)) return true;
  }
  return false;
}

export function normalizeTcoUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const m = rawUrl.match(TCO_RE);
  if (!m) return null;
  return m[0].replace(/^http:/i, "https:");
}

let cachedSettingsRaw = null;
let cachedSettingsObj = {};
function readCachedSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === cachedSettingsRaw) return cachedSettingsObj;
    cachedSettingsRaw = raw;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        cachedSettingsObj = parsed;
        return parsed;
      }
    }
    cachedSettingsObj = {};
  } catch {}
  return {};
}

function getBoolFlag(attrName, configKey, defaultVal = true) {
  try {
    const attr = document.documentElement?.getAttribute(attrName);
    if (attr === "0") return false;
    if (attr === "1") return true;
    const cached = readCachedSettings();
    if (typeof cached[configKey] === "boolean") return cached[configKey];
  } catch {}
  return defaultVal;
}

function getBlockedLangSet() {
  try {
    const cached = readCachedSettings();
    const list = normalizeBlockedLangs(cached.blockedLangs);
    return new Set(list);
  } catch {
    return new Set();
  }
}

function isPrivacyEnabled() {
  return getBoolFlag("data-ct-privacy", "strictPrivacy", true);
}

function isAutoRefreshBlocked() {
  return getBoolFlag("data-ct-no-autorefresh", "blockAutoRefresh", true);
}

function isAutoplayBlocked() {
  return getBoolFlag("data-ct-no-autoplay", "noAutoplay", true);
}

function isAdsHidden() {
  return getBoolFlag("data-ct-no-ads", "hideAds", true);
}

function isForYouDedupeEnabled() {
  return (
    getBoolFlag("data-ct-dedupe-foryou", "dedupeForYou", true) &&
    !getBoolFlag("data-ct-no-foryou", "hideForYou", false)
  );
}

function isTcoUrl(url) {
  return typeof url === "string" && TCO_RE.test(url);
}

let cachedSeenRaw = null;
let cachedSeenIds = new Set();
let cachedSeenUntil = 0;

/** Snapshot previously-seen For You tweet IDs (cached by raw storage string to avoid re-parsing). */
function loadPriorSeenSnapshot() {
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    const raw = localStorage.getItem(SEEN_STORAGE_KEY);
    if (raw === cachedSeenRaw && nowSec < cachedSeenUntil) return cachedSeenIds;
    const { entries } = mergeSeenEntries(JSON.parse(raw || "[]"), 0, [], 0, nowSec);
    cachedSeenRaw = raw;
    cachedSeenIds = new Set(entries.map(([id]) => id));
    cachedSeenUntil = entries.length ? entries[0][1] + SEEN_TTL_SEC : Infinity;
    return cachedSeenIds;
  } catch {}
  return new Set();
}

/** Extract GraphQL `variables` object from either a GET query string or a POST JSON body. */
export function parseGraphqlVariables(url, body) {
  try {
    if (typeof body === "string" && body.trim().startsWith("{")) {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed.variables === "object" && parsed.variables !== null) {
        return parsed.variables;
      }
      if (typeof parsed?.variables === "string") {
        return JSON.parse(parsed.variables);
      }
    }
  } catch {}

  try {
    if (typeof url === "string" && url.includes("variables=")) {
      const u = new URL(url, globalThis.document?.baseURI || "https://x.com");
      const rawVars = u.searchParams.get("variables");
      if (rawVars) return JSON.parse(rawVars);
    }
  } catch {}

  return null;
}

function mergeSeenIds(vars, seenIds, limit = 300) {
  const own = Array.isArray(vars.seenTweetIds) ? vars.seenTweetIds : [];
  vars.seenTweetIds = [...new Set([...own, ...seenIds.slice(-limit)])];
}

export function addSeenTweetIds(body, seenIds) {
  if (typeof body !== "string" || seenIds.length === 0) return body;
  try {
    const parsed = JSON.parse(body);
    const encoded = typeof parsed?.variables === "string";
    const vars = encoded ? JSON.parse(parsed.variables) : parsed?.variables;
    if (!vars || typeof vars !== "object" || Array.isArray(vars)) return body;
    mergeSeenIds(vars, seenIds);
    if (encoded) parsed.variables = JSON.stringify(vars);
    return JSON.stringify(parsed);
  } catch {
    return body;
  }
}

function canReportSeen(url) {
  return getHomeTimelineOp(url) === "HomeTimeline" && isForYouDedupeEnabled();
}

function addSeenToQuery(url, priorSeen) {
  const vars = parseGraphqlVariables(url);
  if (!vars || typeof vars !== "object" || Array.isArray(vars)) return url;
  const u = new URL(url, globalThis.document?.baseURI || "https://x.com");
  // Allow for 20 digits plus encoded quotes and comma, keeping the request below 8 KiB.
  const limit = Math.min(300, Math.floor((8000 - u.href.length) / 29));
  if (limit < 1) return url;
  const ids = [...priorSeen()];
  if (!ids.length) return url;
  mergeSeenIds(vars, ids, limit);
  u.searchParams.set("variables", JSON.stringify(vars));
  return u.href.length < 8192 ? u.href : url;
}

/** X reads viewer.data_saver_preferences.video_autoplay ("Always" | "Off" | "WiFiOnly"); force "Off". */
export function forceAutoplayOff(jsonText) {
  try {
    const root = JSON.parse(jsonText);
    if (!root?.data || typeof root.data !== "object") return { text: jsonText, modified: false };
    const viewer = root.data.viewer && typeof root.data.viewer === "object" ? root.data.viewer : {};
    viewer.data_saver_preferences = { enabled: false, ...viewer.data_saver_preferences, video_autoplay: "Off" };
    root.data.viewer = viewer;
    return { text: JSON.stringify(root), modified: true };
  } catch {
    return { text: jsonText, modified: false };
  }
}

/** api.x.com is cross-origin to x.com, so every new URL pays a CORS preflight (~270ms measured). */
/** pbs.twimg.com photos as WebP (35-43% smaller measured); "orig" has no WebP variant (404). */
export function webpImageUrls(value) {
  if (typeof value !== "string" || !value.includes("pbs.twimg.com/media/")) return value;
  return value.replace(/https:\/\/pbs\.twimg\.com\/media\/[^\s,]+/g, (url) =>
    /[?&]name=orig(?:&|$)/.test(url) ? url : url.replace(/([?&])format=jpg(?=&|$)/, "$1format=webp")
  );
}

export function sameOriginApiUrl(url) {
  return typeof url === "string" && API_HOST_RE.test(url) ? url.replace(API_HOST_RE, "https://x.com/i/api/") : null;
}

/** Setting key that hides the card this GraphQL query feeds, or null. */
export function hiddenWidgetFlag(url) {
  const op = typeof url === "string" && GRAPHQL_OP_RE.exec(url)?.[1];
  return (op && Object.hasOwn(HIDDEN_WIDGET_OPS, op) && HIDDEN_WIDGET_OPS[op]) || null;
}

export function getHomeTimelineOp(url) {
  if (typeof url !== "string" || !url.includes("/Home")) return null;
  try {
    const u = new URL(url, globalThis.document?.baseURI || "https://x.com");
    if (!/^https:\/\/(?:api\.)?(?:x|twitter)\.com$/.test(u.origin)) return null;
    return HOME_TIMELINE_RE.exec(u.pathname)?.[1] || null;
  } catch {
    return null;
  }
}

function isLangBlocked(lang, blockedSet) {
  if (!lang || !blockedSet || blockedSet.size === 0) return false;
  const lower = String(lang).toLowerCase();
  if (blockedSet.has(lower)) return true;
  const dash = lower.indexOf("-");
  if (dash > 0 && blockedSet.has(lower.slice(0, dash))) return true;
  return false;
}

function unwrapTweetResult(itemContent) {
  const res = itemContent?.tweet_results?.result;
  if (!res || typeof res !== "object") return null;
  if (res.__typename === "TweetWithVisibilityResults" && res.tweet) {
    return res.tweet;
  }
  return res;
}

function getEntryMeta(entry) {
  if (!entry || typeof entry !== "object") return { isCursor: false, tweetId: null, lang: null };
  const entryId = typeof entry.entryId === "string" ? entry.entryId : "";
  const content = entry.content;

  // Never filter cursors!
  if (
    entryId.startsWith("cursor-") ||
    content?.cursorType ||
    content?.entryType === "TimelineTimelineCursor" ||
    content?.__typename === "TimelineTimelineCursor"
  ) {
    return { isCursor: true, tweetId: null, lang: null };
  }

  const itemContent = content?.itemContent;

  const tweet = unwrapTweetResult(itemContent);
  const tweetId =
    (typeof tweet?.rest_id === "string" && tweet.rest_id) ||
    (typeof tweet?.legacy?.id_str === "string" && tweet.legacy.id_str) ||
    null;
  const lang = typeof tweet?.legacy?.lang === "string" ? tweet.legacy.lang.toLowerCase() : null;

  return { isCursor: false, tweetId, lang };
}

/** True for timeline entries/items that carry ad markers (entryId or promoted metadata within 4 levels). */
export function isPromotedEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  const entryId = entry.entryId ?? entry.entry_id;
  if (typeof entryId === "string") {
    if (entryId.startsWith("cursor-")) return false;
    if (entryId.includes("promoted")) return true;
  }
  const stack = [[entry, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (!val || typeof val !== "object") continue;
      if (PROMO_KEY_RE.test(key) && Object.keys(val).length > 0) return true;
      // Don't descend into tweet bodies: organic tweets never carry ad keys deeper down
      if (depth < 4 && !Array.isArray(val) && key !== "legacy" && key !== "core") stack.push([val, depth + 1]);
    }
  }
  return false;
}

/** Remove promoted entries from every timeline-shaped array in a parsed API payload. Returns removed count. */
export function stripPromotedEntries(root) {
  let removed = 0;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (!val || typeof val !== "object") continue;
      if (Array.isArray(val) && ENTRY_ARRAY_KEYS.has(key)) {
        const kept = val.filter((e) => !isPromotedEntry(e));
        if (kept.length !== val.length) {
          removed += val.length - kept.length;
          node[key] = kept;
        }
        for (const e of kept) if (e && typeof e === "object") stack.push(e);
      } else {
        stack.push(val);
      }
    }
  }
  return removed;
}

/** Strip ads from any X API JSON text (search, replies, profiles, lists...). */
export function filterAdsPayload(jsonText) {
  if (typeof jsonText !== "string" || !/promoted|ad_?metadata/i.test(jsonText)) {
    return { text: jsonText, modified: false };
  }
  try {
    const root = JSON.parse(jsonText);
    if (stripPromotedEntries(root) > 0) return { text: JSON.stringify(root), modified: true };
  } catch {}
  return { text: jsonText, modified: false };
}

function filterHomeTimelineRoot(root, opName, opts) {
  const {
    hideAds = true,
    dedupeForYou = true,
    blockedLangs = new Set(),
    priorSeen = new Set(),
    deliveredInSession = new Set(),
  } = opts || {};

  const isForYou = opName === "HomeTimeline";
  const wantDedupe = isForYou && dedupeForYou;
  const wantLang = blockedLangs && blockedLangs.size > 0;
  if (!hideAds && !wantDedupe && !wantLang) return false;

  let modified = hideAds && stripPromotedEntries(root) > 0;
  const instructions =
    root?.data?.home?.home_timeline_urt?.instructions ||
    root?.data?.home?.home_latest_timeline_urt?.instructions;
  if (!Array.isArray(instructions)) return modified;

  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i];
    if (!inst || !Array.isArray(inst.entries)) continue;

    const kept = [];
    const softPriorSeen = new Map(); // One rescue candidate per tweet.
    let organicKeptCount = 0;

    for (let j = 0; j < inst.entries.length; j++) {
      const entry = inst.entries[j];
      const meta = getEntryMeta(entry);

      if (meta.isCursor) {
        kept.push(entry);
        continue;
      }

      // 2. Hard filter: Blocked languages
      if (wantLang && meta.lang && isLangBlocked(meta.lang, blockedLangs)) {
        modified = true;
        continue;
      }

      // 3. For You deduplication
      if (wantDedupe && meta.tweetId) {
        // Exact duplicate already delivered during THIS session -> always drop
        if (deliveredInSession.has(meta.tweetId)) {
          modified = true;
          continue;
        }
        // Previously seen in an earlier session -> soft-drop (respecting safety floor)
        if (priorSeen.has(meta.tweetId)) {
          if (!softPriorSeen.has(meta.tweetId) && softPriorSeen.size < MIN_FORYOU_BATCH_FLOOR) {
            softPriorSeen.set(meta.tweetId, entry);
          }
          modified = true;
          continue;
        }
        deliveredInSession.add(meta.tweetId);
        organicKeptCount++;
        kept.push(entry);
        continue;
      }

      if (meta.tweetId) organicKeptCount++;
      kept.push(entry);
    }

    // Safety floor: if dropping prior-session tweets starved a batch, keep enough to stay healthy
    if (organicKeptCount < MIN_FORYOU_BATCH_FLOOR && softPriorSeen.size) {
      let insertIdx = kept.length;
      while (insertIdx > 0 && getEntryMeta(kept[insertIdx - 1]).isCursor) insertIdx--;
      for (const [id, entry] of softPriorSeen) {
        if (organicKeptCount >= MIN_FORYOU_BATCH_FLOOR) break;
        kept.splice(insertIdx++, 0, entry);
        deliveredInSession.add(id);
        organicKeptCount++;
      }
    }

    // Keep only the most recent deliveries in long-lived tabs.
    while (deliveredInSession.size > MAX_SEEN_IDS) {
      deliveredInSession.delete(deliveredInSession.values().next().value);
    }
    inst.entries = kept;
  }

  return modified;
}

/**
 * Filter HomeTimeline / HomeLatestTimeline GraphQL JSON BEFORE React renders it:
 * - Removes promoted ads -> 0px gap
 * - Removes blocked-language tweets -> 0px gap
 * - On HomeTimeline (For You) only: removes exact in-session duplicates & prior-session
 *   seen tweets while enforcing MIN_FORYOU_BATCH_FLOOR so the feed never starves!
 * - Always preserves cursor entries so infinite scroll never breaks.
 */
export function filterHomeTimelinePayload(jsonText, opName, opts) {
  if (!jsonText || typeof jsonText !== "string") return { text: jsonText, modified: false };
  const isForYou = opName === "HomeTimeline";
  const { hideAds = true, dedupeForYou = true, blockedLangs = new Set() } = opts || {};
  if (!hideAds && !(isForYou && dedupeForYou) && !(blockedLangs && blockedLangs.size > 0)) {
    return { text: jsonText, modified: false };
  }
  let root;
  try {
    root = JSON.parse(jsonText);
  } catch {
    return { text: jsonText, modified: false };
  }
  const modified = filterHomeTimelineRoot(root, opName, opts);
  return modified ? { text: JSON.stringify(root), modified: true } : { text: jsonText, modified: false };
}

/**
 * Walk a parsed X API JSON payload iteratively to harvest:
 * - t.co -> expanded_url mappings (tweets, cards, bios, profiles)
 * - tweetId -> ISO language code mappings (even for auto-translated tweets)
 */
export function extractApiMetadataFromRoot(root) {
  const tco = {};
  const langs = {};
  if (!root || typeof root !== "object") {
    return { tco, langs, count: 0 };
  }

  let count = 0;
  const stack = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        if (item && typeof item === "object") stack.push(item);
      }
      continue;
    }

    // 1. Standard entity URL pair (supports both snake_case and camelCase XDS GraphQL)
    const rawShort =
      (typeof node.url === "string" && isTcoUrl(node.url) && node.url) ||
      (typeof node.short_url === "string" && isTcoUrl(node.short_url) && node.short_url) ||
      (typeof node.shortUrl === "string" && isTcoUrl(node.shortUrl) && node.shortUrl) ||
      null;
    const rawExpanded =
      (typeof node.expanded_url === "string" && node.expanded_url) ||
      (typeof node.expandedUrl === "string" && node.expandedUrl) ||
      (typeof node.destination_url === "string" && node.destination_url) ||
      (typeof node.destinationUrl === "string" && node.destinationUrl) ||
      null;

    if (
      rawShort &&
      rawExpanded &&
      (rawExpanded.startsWith("http://") || rawExpanded.startsWith("https://")) &&
      !isTcoUrl(rawExpanded)
    ) {
      const key = normalizeTcoUrl(rawShort);
      if (key && !tco[key]) {
        tco[key] = rawExpanded;
        count++;
      }
    }

    // 2. Card binding values fallback (snake_case & camelCase)
    const bindingValues = node.binding_values || node.bindingValues;
    if (rawShort && bindingValues) {
      const key = normalizeTcoUrl(rawShort);
      if (key && !tco[key]) {
        const list = Array.isArray(bindingValues)
          ? bindingValues
          : Object.entries(bindingValues).map(([k, value]) => ({ key: k, value }));
        for (let i = 0; i < list.length; i++) {
          const entry = list[i];
          const val = entry?.value?.string_value || entry?.value?.stringValue;
          if (typeof val !== "string") continue;
          if (
            (entry.key === "website_dest_url" ||
              entry.key === "expanded_url" ||
              entry.key === "expandedUrl" ||
              entry.key === "dest_url" ||
              entry.key === "card_url") &&
            (val.startsWith("http://") || val.startsWith("https://")) &&
            !isTcoUrl(val)
          ) {
            tco[key] = val;
            count++;
            break;
          }
          if (entry.key === "unified_card" && val.startsWith("{")) {
            try {
              stack.push(JSON.parse(val));
            } catch {}
          }
        }
      }
    }

    if (typeof node.lang === "string" && node.lang.length >= 2 && node.lang.length <= 8) {
      const id =
        (typeof node.id_str === "string" && /^\d+$/.test(node.id_str) && node.id_str) ||
        (typeof node.idStr === "string" && /^\d+$/.test(node.idStr) && node.idStr) ||
        (typeof node.rest_id === "string" && /^\d+$/.test(node.rest_id) && node.rest_id) ||
        (typeof node.restId === "string" && /^\d+$/.test(node.restId) && node.restId);
      if (id && !langs[id]) {
        langs[id] = node.lang.toLowerCase();
        count++;
      }
    }

    const wrapId =
      (typeof node.rest_id === "string" && /^\d+$/.test(node.rest_id) && node.rest_id) ||
      (typeof node.restId === "string" && /^\d+$/.test(node.restId) && node.restId);
    if (
      wrapId &&
      node.legacy &&
      typeof node.legacy.lang === "string" &&
      !langs[wrapId]
    ) {
      langs[wrapId] = node.legacy.lang.toLowerCase();
      count++;
    }

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const child = node[keys[i]];
      if (child && typeof child === "object") stack.push(child);
    }
  }

  return { tco, langs, count };
}

export function extractApiMetadata(jsonText) {
  if (!jsonText || typeof jsonText !== "string" || jsonText.length < 20) {
    return { tco: {}, langs: {}, count: 0 };
  }
  if (!jsonText.includes("t.co/") && !jsonText.includes('"lang"')) {
    return { tco: {}, langs: {}, count: 0 };
  }
  try {
    return extractApiMetadataFromRoot(JSON.parse(jsonText));
  } catch {
    return { tco: {}, langs: {}, count: 0 };
  }
}

const MAX_SENT_META = 4000;

function resolveRequestUrl(input) {
  if (typeof input === "string") return input;
  if (input && typeof input.url === "string") return input.url; // Request
  if (input && typeof input.href === "string") return input.href; // URL
  return "";
}

function makeNoOpHomeTimelineBody(opName) {
  const key = opName === "HomeLatestTimeline" ? "home_latest_timeline_urt" : "home_timeline_urt";
  return JSON.stringify({
    data: {
      home: {
        [key]: {
          instructions: [],
        },
      },
    },
  });
}

/** Install all MAIN-world hooks once per window. */
export function installPageHooks(win = window, { privateHistory = false } = {}) {
  if (!win || win.__ctPageHooksInstalled) return;
  win.__ctPageHooksInstalled = true;

  let recentIds = new Set();
  const priorSeen = privateHistory ? () => recentIds : loadPriorSeenSnapshot;
  const deliveredInSession = new Set();
  const loadedTimelines = new Set();
  const sentTcoKeys = new Set();
  const sentLangKeys = new Set();
  let lastExplicitRefreshAt = 0;
  let sameOriginApi = win.location?.origin === "https://x.com"; // off for the session once /i/api is gone

  function emitMetadata(jsonText, parsedRoot) {
    const meta =
      parsedRoot && typeof parsedRoot === "object"
        ? extractApiMetadataFromRoot(parsedRoot)
        : extractApiMetadata(jsonText);
    if (!meta || meta.count === 0) return;
    const newTco = {};
    const newLangs = {};
    let added = 0;
    for (const [k, v] of Object.entries(meta.tco)) {
      if (sentTcoKeys.has(k)) continue;
      if (sentTcoKeys.size >= MAX_SENT_META) sentTcoKeys.clear();
      sentTcoKeys.add(k);
      newTco[k] = v;
      added++;
    }
    for (const [k, v] of Object.entries(meta.langs)) {
      if (sentLangKeys.has(k)) continue;
      if (sentLangKeys.size >= MAX_SENT_META) sentLangKeys.clear();
      sentLangKeys.add(k);
      newLangs[k] = v;
      added++;
    }
    if (added > 0) {
      try {
        win.postMessage?.({ __ct: "meta", tco: newTco, langs: newLangs }, win.location?.origin || "*");
      } catch {}
    }
  }

  // Listen for clear-seen command from isolated runtime / popup
  try {
    win.addEventListener?.("message", (event) => {
      if (event.source !== win || event.origin !== win.location.origin) return;
      if (privateHistory && event.data?.__ct === "seen" && Array.isArray(event.data.ids)) {
        recentIds = new Set(event.data.ids.slice(-300).filter((id) => typeof id === "string" && /^\d{1,20}$/.test(id)));
      }
      if (event.data?.__ct === "clear_seen") {
        recentIds.clear();
        deliveredInSession.clear();
      }
    });
  } catch {}

  // Detect explicit user refresh gestures (tab click, Home icon, "Show N posts", Retry)
  try {
    win.document?.addEventListener?.(
      "click",
      (e) => {
        const el = e.target?.closest?.("button, a");
        if (!el) return;
        const role = el.getAttribute("role");
        const href = el.getAttribute("href") || "";
        const text = (el.textContent || "").trim();
        if (
          role === "tab" ||
          href.endsWith("/home") ||
          el.querySelector?.('svg[data-icon="icon-logo-x"]') ||
          /^(?:Show\s+\d+\s+post|Retry|Refresh|Try again)/i.test(text)
        ) {
          lastExplicitRefreshAt = Date.now();
        }
      },
      { capture: true, passive: true }
    );
  } catch {}

  function canSkipAutoRefreshCheck(url) {
    const opName = getHomeTimelineOp(url);
    if (!opName) return true;
    if (!isAutoRefreshBlocked()) return true;

    // First load of this timeline or empty screen -> always allow!
    const hasRenderedItems = Boolean(win.document?.querySelector?.("main li[data-index]"));
    if (!loadedTimelines.has(opName) || !hasRenderedItems) {
      loadedTimelines.add(opName);
      return true;
    }

    // Explicit user click (tab switch, Home button, "Show N posts") -> allow!
    if (Date.now() - lastExplicitRefreshAt < EXPLICIT_REFRESH_WINDOW_MS) {
      return true;
    }

    return false;
  }

  function decodeSyncBody(body) {
    if (body == null) return { ok: true, text: null };
    if (typeof body === "string") return { ok: true, text: body };
    if (typeof URLSearchParams === "function" && body instanceof URLSearchParams) {
      return { ok: true, text: body.toString() };
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      try {
        return { ok: true, text: new TextDecoder().decode(body) };
      } catch {
        return { ok: false, text: null };
      }
    }
    return { ok: false, text: null };
  }

  function shouldBlockWithText(url, text, hasBody) {
    const vars = parseGraphqlVariables(url, text);
    // Infinite scroll pagination ALWAYS carries a cursor -> never block!
    if (vars && typeof vars.cursor === "string" && vars.cursor.length > 0) {
      return false;
    }
    // If a body was present but variables could not be parsed safely, let it through unchanged.
    if (hasBody && !vars) return false;
    // Background polling or tab-focus auto-refresh -> block cleanly!
    return true;
  }

  function shouldBlockAutoRefresh(url, body) {
    if (canSkipAutoRefreshCheck(url)) return false;
    const urlVars = parseGraphqlVariables(url, null);
    if (urlVars && typeof urlVars.cursor === "string" && urlVars.cursor.length > 0) return false;
    const decoded = decodeSyncBody(body);
    if (!decoded.ok) return false;
    return shouldBlockWithText(url, decoded.text, body != null && decoded.text !== "");
  }

  function shouldBlockFetchAutoRefresh(url, input, init) {
    if (canSkipAutoRefreshCheck(url)) return false;
    const urlVars = parseGraphqlVariables(url, null);
    if (urlVars && typeof urlVars.cursor === "string" && urlVars.cursor.length > 0) return false;
    const hasInitBody = init != null && init.body != null;
    const rawBody = hasInitBody ? init.body : typeof input === "object" ? input?.body : null;
    const decoded = decodeSyncBody(rawBody);
    if (decoded.ok) {
      return shouldBlockWithText(url, decoded.text, rawBody != null && decoded.text !== "");
    }
    if (hasInitBody) {
      if (typeof Blob === "function" && rawBody instanceof Blob) {
        return rawBody.text().then(
          (text) => shouldBlockWithText(url, text, text !== ""),
          () => false
        );
      }
      // ReadableStream / FormData cannot be inspected safely without consuming it.
      return false;
    }
    if (typeof input?.clone === "function") {
      try {
        return input
          .clone()
          .text()
          .then(
            (text) => shouldBlockWithText(url, text, text !== ""),
            () => false
          );
      } catch {
        return false;
      }
    }
    return false;
  }

  function filterApiText(url, rawText) {
    if (AUTOPLAY_PREFS_RE.test(url)) {
      return isAutoplayBlocked() ? forceAutoplayOff(rawText) : { text: rawText, modified: false };
    }
    const wantsMeta = rawText.includes("t.co/") || rawText.includes('"lang"');
    const homeOp = getHomeTimelineOp(url);
    if (homeOp) {
      const dedupeForYou = homeOp === "HomeTimeline" && isForYouDedupeEnabled();
      const opts = {
        hideAds: isAdsHidden(),
        dedupeForYou,
        blockedLangs: getBlockedLangSet(),
        priorSeen: dedupeForYou ? priorSeen() : undefined,
        deliveredInSession,
      };
      const needsFilter = opts.hideAds || dedupeForYou || opts.blockedLangs.size > 0;
      if (!needsFilter) {
        if (wantsMeta) queueMicrotask(() => emitMetadata(rawText));
        return { text: rawText, modified: false };
      }
      try {
        // Parse once and reuse for both filtering and metadata extraction
        const root = JSON.parse(rawText);
        const modified = filterHomeTimelineRoot(root, homeOp, opts);
        if (wantsMeta) queueMicrotask(() => emitMetadata(rawText, root));
        return modified ? { text: JSON.stringify(root), modified: true } : { text: rawText, modified: false };
      } catch {
        return { text: rawText, modified: false };
      }
    }
    const wantsAdCheck = isAdsHidden() && /promoted|ad_?metadata/i.test(rawText);
    if (!wantsAdCheck) {
      if (wantsMeta) queueMicrotask(() => emitMetadata(rawText));
      return { text: rawText, modified: false };
    }
    try {
      const root = JSON.parse(rawText);
      const removed = stripPromotedEntries(root);
      if (wantsMeta) queueMicrotask(() => emitMetadata(rawText, root));
      if (removed > 0) return { text: JSON.stringify(root), modified: true };
    } catch {}
    return { text: rawText, modified: false };
  }

  // 0. One-shot SSR inline <script> metadata scan (catches SSR-hydrated t.co cards)
  try {
    const scanSsrScripts = () => {
      const scripts = win.document?.querySelectorAll?.("script:not([src])");
      if (!scripts) return;
      const tco = {};
      let found = 0;
      const re =
        /"(?:url|short_?url|shortUrl)"\s*:\s*"(https?:\\?\/\\?\/t\.co\\?\/[A-Za-z0-9]+)"[^}]{0,400}?"(?:expanded_?url|expandedUrl|destination_?url|destinationUrl)"\s*:\s*"(https?:\\?\/\\?\/[^"]+)"/gi;
      for (let i = 0; i < scripts.length; i++) {
        const text = scripts[i].textContent;
        if (!text || !text.includes("t.co")) continue;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text)) !== null) {
          const shortUrl = normalizeTcoUrl(m[1].replace(/\\\//g, "/"));
          const expUrl = m[2].replace(/\\\//g, "/").replace(/\\u0026/gi, "&");
          if (shortUrl && expUrl && !isTcoUrl(expUrl) && !tco[shortUrl]) {
            tco[shortUrl] = expUrl;
            found++;
          }
        }
      }
      if (found > 0) {
        try {
          win.postMessage({ __ct: "meta", tco, langs: {} }, win.location.origin);
        } catch {}
      }
    };
    if (win.document?.readyState === "loading") {
      win.document.addEventListener("DOMContentLoaded", scanSsrScripts, { once: true });
    } else if (win.document) {
      queueMicrotask(scanSsrScripts);
    }
  } catch {}

  // 1. Clean tracking params from the current address bar immediately (no reload)
  try {
    if (isPrivacyEnabled() && win.location?.href && win.history?.replaceState) {
      const cleaned = cleanTrackingUrl(win.location.href);
      if (cleaned && cleaned !== win.location.href) {
        win.history.replaceState(win.history.state, "", cleaned);
      }
    }
  } catch {}

  // 2. Neutralize navigator.sendBeacon for telemetry endpoints
  try {
    const nav = win.navigator;
    if (nav && typeof nav.sendBeacon === "function") {
      const origBeacon = nav.sendBeacon.bind(nav);
      nav.sendBeacon = function ctSendBeacon(url, data) {
        if (isPrivacyEnabled() && (isTelemetryUrl(String(url || "")) || BEACON_TELEMETRY_RE.test(String(url || "")))) {
          return true;
        }
        return origBeacon(url, data);
      };
    }
  } catch {}

  // 3. Intercept fetch(): privacy shield + auto-refresh blocker + GraphQL pre-filter + metadata tap
  try {
    if (typeof win.fetch === "function") {
      const origFetch = win.fetch.bind(win);
      const fetchApi = (input, init) => {
        const local = sameOriginApi && sameOriginApiUrl(input);
        if (!local) return origFetch(input, init);
        return origFetch(local, init).then((res) => {
          // A missing route answers with HTML; a JSON 404 is a real API answer and stays
          if (res.status !== 404 || (res.headers.get("content-type") || "").includes("json")) return res;
          sameOriginApi = false; // X stopped serving /i/api: use api.x.com for the rest of the session
          return origFetch(input, init);
        });
      };
      win.fetch = function ctFetch(input, init) {
        const url = resolveRequestUrl(input);

        if (isPrivacyEnabled() && isTelemetryUrl(url)) {
          return Promise.resolve(
            new win.Response("{}", {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          );
        }

        const makeBlockedResponse = () =>
          new win.Response(makeNoOpHomeTimelineBody(getHomeTimelineOp(url)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });

        const runFetch = () => {
          const spacesPoll = SPACES_POLL_RE.exec(url)?.[1];
          if (spacesPoll && getBoolFlag(FLAG_ATTR_MAP.hideSpaces, "hideSpaces", true)) {
            return Promise.resolve(
              new win.Response(SPACES_EMPTY[spacesPoll], { status: 200, headers: { "content-type": "application/json" } })
            );
          }

          const widgetKey = hiddenWidgetFlag(url);
          if (widgetKey && getBoolFlag(FLAG_ATTR_MAP[widgetKey], widgetKey, true)) {
            return Promise.resolve(
              new win.Response('{"data":{}}', { status: 200, headers: { "content-type": "application/json" } })
            );
          }

          if (canReportSeen(url)) {
            if (typeof init?.body === "string") {
              init = { ...init, body: addSeenTweetIds(init.body, [...priorSeen()]) };
            } else if ((init?.method || input?.method || "GET").toUpperCase() === "GET") {
              const next = addSeenToQuery(url, priorSeen);
              if (next !== url) input = input?.url ? new win.Request(next, input) : next;
            }
          }

          const promise = fetchApi(input, init);
          if (!GRAPHQL_RE.test(url)) {
            // Non-GraphQL (REST, streaming Grok replies...) never carries timeline ads:
            // hand it to X untouched and only tap link metadata in the background
            if (API_INSPECT_RE.test(url)) {
              promise
                .then((res) => {
                  if (res?.ok && (res.headers?.get?.("content-type") || "").includes("json")) {
                    res.clone().text().then(emitMetadata).catch(() => {});
                  }
                })
                .catch(() => {});
            }
            return promise;
          }

          // Rewrite API JSON before X's code sees it: ads out (all timelines), home dedupe/lang, metadata tap
          return promise.then(async (res) => {
            if (!res || !res.ok) return res;
            const ct = res.headers?.get?.("content-type") || "";
            if (!ct.includes("json")) return res;
            try {
              const filtered = filterApiText(url, await res.clone().text());
              if (!filtered.modified) return res;
              const headers = new win.Headers(res.headers);
              headers.delete("content-length");
              return new win.Response(filtered.text, {
                status: res.status,
                statusText: res.statusText,
                headers,
              });
            } catch {
              return res;
            }
          });
        };

        const blockDecision = shouldBlockFetchAutoRefresh(url, input, init);
        if (blockDecision === true) {
          return Promise.resolve(makeBlockedResponse());
        }
        if (blockDecision && typeof blockDecision.then === "function") {
          return blockDecision.then((blocked) => (blocked ? makeBlockedResponse() : runFetch()));
        }
        return runFetch();
      };
    }
  } catch {}

  // 4. Intercept XMLHttpRequest: privacy shield + auto-refresh blocker + GraphQL filter + metadata tap
  try {
    const XHR = win.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;
      const origSetHeader = XHR.prototype.setRequestHeader;
      const origOverrideMime = XHR.prototype.overrideMimeType;
      const origAbort = XHR.prototype.abort;
      const rtDesc = Object.getOwnPropertyDescriptor(XHR.prototype, "responseText");
      const rDesc = Object.getOwnPropertyDescriptor(XHR.prototype, "response");

      XHR.prototype.open = function ctXhrOpen(method, url) {
        this.__ctUrl = typeof url === "string" ? url : String(url || "");
        this.__ctBlocked = isPrivacyEnabled() && isTelemetryUrl(this.__ctUrl);
        this.__ctMockBody = "{}";
        if (this.__ctBlocked) return;
        const next = method.toUpperCase() === "GET" && canReportSeen(this.__ctUrl)
          ? addSeenToQuery(this.__ctUrl, priorSeen) : this.__ctUrl;
        const local = sameOriginApi && sameOriginApiUrl(next);
        if (local || next !== this.__ctUrl) {
          const args = [...arguments];
          args[1] = local || next;
          return origOpen.apply(this, args);
        }
        return origOpen.apply(this, arguments);
      };

      XHR.prototype.setRequestHeader = function ctXhrSetHeader() {
        if (this.__ctBlocked) return;
        return origSetHeader.apply(this, arguments);
      };

      XHR.prototype.overrideMimeType = function ctXhrOverrideMime() {
        if (this.__ctBlocked) return;
        return origOverrideMime.apply(this, arguments);
      };

      XHR.prototype.abort = function ctXhrAbort() {
        if (this.__ctBlocked) return;
        return origAbort.apply(this, arguments);
      };

      XHR.prototype.send = function ctXhrSend(body) {
        if (!this.__ctBlocked && shouldBlockAutoRefresh(this.__ctUrl, body)) {
          this.__ctBlocked = true;
          this.__ctMockBody = makeNoOpHomeTimelineBody(getHomeTimelineOp(this.__ctUrl));
        }

        if (this.__ctBlocked) {
          const mockText = this.__ctMockBody || "{}";
          try {
            Object.defineProperty(this, "readyState", { value: 4, configurable: true });
            Object.defineProperty(this, "status", { value: 200, configurable: true });
            Object.defineProperty(this, "statusText", { value: "OK", configurable: true });
            Object.defineProperty(this, "responseText", { value: mockText, configurable: true });
            Object.defineProperty(this, "response", { value: mockText, configurable: true });
          } catch {}
          queueMicrotask(() => {
            try {
              const Evt = win.Event || Event;
              this.dispatchEvent?.(new Evt("readystatechange"));
              this.dispatchEvent?.(new Evt("load"));
              this.dispatchEvent?.(new Evt("loadend"));
            } catch {}
          });
          return;
        }

        // Instance getters run whenever X reads the body, regardless of listener order
        if (this.__ctUrl && API_INSPECT_RE.test(this.__ctUrl) && rtDesc?.get && rDesc?.get) {
          const xhr = this;
          let cached = null;
          const filteredText = () => {
            const raw =
              xhr.responseType === "json"
                ? JSON.stringify(rDesc.get.call(xhr))
                : rtDesc.get.call(xhr);
            if (xhr.readyState !== 4 || xhr.status < 200 || xhr.status >= 300 || typeof raw !== "string") {
              return raw;
            }
            if (cached === null) cached = filterApiText(xhr.__ctUrl, raw).text;
            return cached;
          };
          try {
            Object.defineProperty(xhr, "responseText", { get: filteredText, configurable: true });
            Object.defineProperty(xhr, "response", {
              configurable: true,
              get() {
                const type = xhr.responseType;
                if (type === "" || type === "text") return filteredText();
                if (type === "json" && xhr.readyState === 4) {
                  try {
                    return JSON.parse(filteredText());
                  } catch {}
                }
                return rDesc.get.call(xhr);
              },
            });
          } catch {}
        }
        if (typeof body === "string" && canReportSeen(this.__ctUrl)) {
          return origSend.call(this, addSeenTweetIds(body, [...priorSeen()]));
        }
        return origSend.apply(this, arguments);
      };
    }
  } catch {}

  // 4b. Photos as WebP + async image decoding for timeline photos (reduces bandwidth 35-43% & prevents scroll decode jank).
  // Only <img> and <video> (whose poster repeats the thumbnail, so both must match or the photo loads twice) are patched.
  try {
    const origSetAttribute = win.Element?.prototype?.setAttribute;
    const webp = (value) =>
      getBoolFlag(FLAG_ATTR_MAP.webpImages, "webpImages", true) ? webpImageUrls(String(value)) : value;
    const markAsyncDecode = (el, value) => {
      if (!el.hasAttribute("decoding") && typeof value === "string" && value.includes("pbs.twimg.com/")) {
        origSetAttribute.call(el, "decoding", "async");
      }
    };
    for (const [proto, props] of [
      [win.HTMLImageElement?.prototype, ["src", "srcset"]],
      [win.HTMLVideoElement?.prototype, ["poster"]],
    ]) {
      if (!proto || !origSetAttribute) continue;
      const isImg = proto === win.HTMLImageElement?.prototype;
      proto.setAttribute = function ctMediaSetAttribute(name, value) {
        if (isImg && name === "src") markAsyncDecode(this, value);
        return origSetAttribute.call(this, name, props.includes(name) ? webp(value) : value);
      };
      for (const prop of props) {
        const desc = Object.getOwnPropertyDescriptor(proto, prop);
        if (!desc?.set) continue;
        Object.defineProperty(proto, prop, {
          ...desc,
          set(value) {
            if (isImg && prop === "src") markAsyncDecode(this, value);
            desc.set.call(this, webp(value));
          },
        });
      }
    }
  } catch {}

  // 5. Scrub tracking params when X's native "Share -> Copy link" writes to clipboard
  try {
    const clip = win.navigator?.clipboard;
    if (clip && typeof clip.writeText === "function") {
      const origWriteText = clip.writeText.bind(clip);
      clip.writeText = function ctWriteText(text) {
        if (
          isPrivacyEnabled() &&
          typeof text === "string" &&
          /^https?:\/\/\S+$/.test(text.trim())
        ) {
          return origWriteText(cleanTrackingUrl(text.trim()));
        }
        return origWriteText(text);
      };
    }
  } catch {}
}
