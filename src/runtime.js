/* ==========================================================================
   CleanTwitter High-Performance Runtime
   - Pure CSS core via <html data-ct-*> flags at document_start (0ms FOUC)
   - Single rAF-batched MutationObserver scoped to <main> (no scroll listeners)
   - Classic Twitter Bird favicon + "Twitter" title
   - For You deduplication (passive IntersectionObserver + localStorage LRU)
   - t.co link unshortening (GraphQL passive tap + DOM title + tracking scrub)
   - 1-click Quick Clean Copy action button on every tweet
   - Dynamic Language Blocking (CSS rules + GraphQL lang + script fallback)
   ========================================================================== */

import {
  DEFAULTS,
  FLAG_ATTR_MAP,
  MAX_SEEN_IDS,
  SEEN_TTL_SEC,
  mergeSeenEntries,
  seenSetsEqual,
  SEEN_STORAGE_KEY,
  STORAGE_KEY,
  canonicalTweetUrl,
  cleanTrackingUrl,
  normalizeBlockedLangs,
} from "./config.js";

const BIRD_FAVICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
      '<path fill="#1DA1F2" d="M23.643 4.937c-.835.37-1.732.62-2.675.733a4.67 4.67 0 0 0 2.048-2.578 9.3 9.3 0 0 1-2.958 1.13 4.66 4.66 0 0 0-7.938 4.25 13.229 13.229 0 0 1-9.602-4.868c-.4.69-.63 1.49-.63 2.342A4.66 4.66 0 0 0 3.96 9.824a4.647 4.647 0 0 1-2.11-.583v.06a4.66 4.66 0 0 0 3.737 4.568 4.692 4.692 0 0 1-2.104.08 4.661 4.661 0 0 0 4.352 3.234 9.348 9.348 0 0 1-5.786 1.995c-.376 0-.747-.022-1.112-.065a13.175 13.175 0 0 0 7.14 2.093c8.57 0 13.255-7.098 13.255-13.254 0-.2-.005-.402-.014-.602a9.47 9.47 0 0 0 2.323-2.41z"/>' +
      "</svg>"
  );

const COPY_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>' +
  '<path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>' +
  "</svg>";

const REFRESH_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
  '<path d="M12 4.5a7.5 7.5 0 0 0-7.39 6.25H6.64a5.5 5.5 0 0 1 9.87-2.25H14v2h6v-6h-2v2.3A7.48 7.48 0 0 0 12 4.5zm-8 8.75v6h2v-2.3a7.5 7.5 0 0 0 13.39-3.7h-2.03a5.5 5.5 0 0 1-9.87 2.25H10v-2H4z"/>' +
  "</svg>";

const CHECK_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<polyline points="20 6 9 17 4 12"/>' +
  "</svg>";

const WTF_LINK = 'a[href*="/i/connect_people"]';
// Public profile rows lack the virtualized home feed's data-index.
const POST_SELECTOR = 'li[data-index] > div[data-href], div[role="article"][data-href*="/status/"]';
const TCO_RE = /^https?:\/\/t\.co\/[A-Za-z0-9]+/i;
const STATUS_ID_RE = /\/status\/(\d+)/;
const SEEN_DWELL_MS = 1500; // Must stay visible >= 1.5s to count as genuinely read
const MIN_VISIBLE_FORYOU_FLOOR = 3; // Never starve live For You feed below 3 posts
const MAX_META_CACHE = 4000;

// Unmistakable non-Latin script detectors for auto-translated tweets whose DOM lacks [lang]
const SCRIPT_DETECTORS = [
  ["ja", /[\u3040-\u309F\u30A0-\u30FF]/],
  ["ko", /[\uAC00-\uD7AF]/],
  ["ar", /[\u0600-\u06FF]/],
  ["hi", /[\u0900-\u097F]/],
  ["ru", /[\u0400-\u04FF]/],
  ["he", /[\u0590-\u05FF]/],
  ["th", /[\u0E00-\u0E7F]/],
  ["el", /[\u0370-\u03FF]/],
  ["zh", /[\u4E00-\u9FFF]/],
];

let currentSettings = { ...DEFAULTS, blockedLangs: [] };
let titleObserver = null;
let origFaviconHref = null;
let domObserver = null;
let domObserverTarget = null;
let seenIntersectionObserver = null;
const observedWrappers = new Map(); // row -> { id, timer }
let rafPending = false;
const pendingNodes = new Set();

// Passive metadata caches fed by page-hook.js
const tcoMap = new Map();
const tweetLangMap = new Map();
const inflightTco = new Map();
let asyncTcoResolver = null;

// For You deduplication state
let seenStore = new Map(); // tweetId -> unix timestamp (seconds)
const readPositions = new Map(); // Keep the original row on Back, even if X remounts it.
let seenDirty = false;
let seenFlushTimer = null;
let wasForYouActive = false;
let seenSyncHooks = null;
let settingsLoaded = false;
let seenExpiryTimer = null;
const pendingReads = new Map();

function boundedMapSet(map, key, value, max = MAX_META_CACHE) {
  if (map.size >= max && !map.has(key)) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, value);
}

/* --------------------------------------------------------------------------
   SETTINGS APPLICATION & PURE CSS FLAGS
   -------------------------------------------------------------------------- */
export function applySettings(settings) {
  const prevBlocked = currentSettings.blockedLangs || [];
  const privacyEnabled = currentSettings.strictPrivacy;
  const nextBlocked = normalizeBlockedLangs(settings?.blockedLangs ?? currentSettings.blockedLangs);
  currentSettings = { ...DEFAULTS, ...settings, blockedLangs: nextBlocked };

  publishRecentIds();
  const root = document.documentElement;
  if (!root) return;

  root.setAttribute("data-ct-theme", currentSettings.theme || "dim");
  for (const [key, attr] of Object.entries(FLAG_ATTR_MAP)) {
    root.setAttribute(attr, currentSettings[key] ? "1" : "0");
  }

  syncBranding();
  syncBlockedLangCss();

  if (currentSettings.hideForYou) {
    scheduleFollowingSwitch();
  }

  if (document.body) {
    syncTweetLabels();
    revealSensitive();
    // Re-sync live DOM features when toggled in popup
    if (!currentSettings.unshortenTco) {
      restoreOriginalTcoLinks();
    }
    if (
      prevBlocked.join(",") !== nextBlocked.join(",") ||
      (!privacyEnabled && currentSettings.strictPrivacy) ||
      currentSettings.hideAds ||
      currentSettings.unshortenTco ||
      currentSettings.quickCopy ||
      currentSettings.dedupeForYou
    ) {
      processSubtree(document.querySelector("main") || document.body);
    }
    if (!currentSettings.dedupeForYou) {
      clearLiveDedupeMarks();
    }
  }
}

/* --------------------------------------------------------------------------
   1. CLASSIC TWITTER BIRD FAVICON & TITLE
   -------------------------------------------------------------------------- */
function syncBranding() {
  if (currentSettings.classicBird) {
    applyFavicon(BIRD_FAVICON);
    fixTitle();
    attachTitleObserver();
  } else {
    if (titleObserver) {
      titleObserver.disconnect();
      titleObserver = null;
    }
    if (origFaviconHref) {
      applyFavicon(origFaviconHref);
    }
  }
}

function applyFavicon(href) {
  if (!document.head) return;
  let link = document.querySelector('link[rel~="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  if (!origFaviconHref && link.href && link.href !== BIRD_FAVICON) {
    origFaviconHref = link.href;
  }
  if (link.href !== href) {
    link.href = href;
  }
}

function rewriteTitleText(t) {
  if (!t) return t;
  let next = t;
  if (next === "X") {
    next = "Twitter";
  } else if (next.endsWith(" / X")) {
    next = next.slice(0, -4) + " / Twitter";
  }
  if (next.includes(' on X: "')) {
    next = next.replace(' on X: "', ' on Twitter: "');
  }
  return next;
}

function fixTitle() {
  if (!currentSettings.classicBird) return;
  const fixedDoc = rewriteTitleText(document.title);
  if (fixedDoc && fixedDoc !== document.title) {
    document.title = fixedDoc;
  }
  // React 19 may hoist multiple <title> tags into <head>; keep every one consistent
  const titles = document.head?.querySelectorAll?.("title");
  if (!titles) return;
  for (let i = 0; i < titles.length; i++) {
    const fixed = rewriteTitleText(titles[i].textContent);
    if (fixed && fixed !== titles[i].textContent) {
      titles[i].textContent = fixed;
    }
  }
}

function attachTitleObserver() {
  if (titleObserver) return;
  const target = document.head || document.querySelector("title");
  if (!target) return;
  titleObserver = new MutationObserver((mutations) => {
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (m.target?.nodeName === "TITLE" || m.target?.parentNode?.nodeName === "TITLE") {
        fixTitle();
        return;
      }
      if (m.addedNodes) {
        for (let j = 0; j < m.addedNodes.length; j++) {
          if (m.addedNodes[j].nodeName === "TITLE") {
            fixTitle();
            return;
          }
        }
      }
    }
  });
  // Observe <head> subtree so both in-place text edits and React 19 hoisted <title> elements are caught
  titleObserver.observe(target, { childList: true, characterData: true, subtree: true });
}

/* --------------------------------------------------------------------------
   2. OPTIONAL CHRONOLOGICAL AUTO-SWITCH (Only when hideForYou === true)
   -------------------------------------------------------------------------- */
let followingAttempts = 0;
let followingTimer = null;

function scheduleFollowingSwitch() {
  if (location.pathname !== "/home" && location.pathname !== "/") return;
  followingAttempts = 0;
  clearTimeout(followingTimer);
  trySwitchToFollowing();
}

function trySwitchToFollowing() {
  if (!currentSettings.hideForYou) return;
  if (location.pathname !== "/home" && location.pathname !== "/") return;

  const forYou = document.querySelector('button[role="tab"][data-pinned-timeline="for-you"]');
  const following = document.querySelector('button[role="tab"][data-pinned-timeline="following"]');

  if (forYou && following) {
    if (forYou.getAttribute("aria-selected") === "true") {
      following.click();
    }
    return;
  }

  if (followingAttempts < 6) {
    followingAttempts += 1;
    followingTimer = setTimeout(trySwitchToFollowing, 100 * followingAttempts);
  }
}

/* --------------------------------------------------------------------------
   3. LANGUAGE BLOCKING (Dynamic CSS + GraphQL Lang + Script Fallback)
   -------------------------------------------------------------------------- */
export function buildBlockedLangCss(langs) {
  const clean = normalizeBlockedLangs(langs);
  if (clean.length === 0) return "";
  const selectors = [];
  const childSelectors = [];
  for (const code of clean) {
    // runtime.js stamps data-ct-lang (API lang > DOM [lang] > script detection).
    // No :has() here: it made every DOM change inside a post re-run style matching.
    // Collapse to 1px (not display:none) so TanStack Virtual's ResizeObserver shrinks the row cleanly!
    const group = [
      `div[data-href][data-ct-lang="${code}"]`,
      `div[data-href][data-ct-lang^="${code}-"]`,
    ];
    for (const sel of group) {
      selectors.push(sel);
      childSelectors.push(`${sel} > *`);
    }
  }
  return (
    `${selectors.join(",\n")} {\n` +
    `  transition: none !important;\n` +
    `  height: 1px !important;\n` +
    `  min-height: 0 !important;\n` +
    `  max-height: 1px !important;\n` +
    `  padding: 0 !important;\n` +
    `  margin: 0 !important;\n` +
    `  border: 0 !important;\n` +
    `  overflow: hidden !important;\n` +
    `  opacity: 0 !important;\n` +
    `  pointer-events: none !important;\n` +
    `  visibility: hidden !important;\n` +
    `}\n` +
    `${childSelectors.join(",\n")} {\n` +
    `  display: none !important;\n` +
    `}\n`
  );
}

function syncBlockedLangCss() {
  const root = document.head || document.documentElement;
  if (!root) return;
  let styleEl = document.getElementById("cleantwitter-lang-css");
  const css = buildBlockedLangCss(currentSettings.blockedLangs);
  if (!css) {
    if (styleEl) styleEl.textContent = "";
    return;
  }
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = "cleantwitter-lang-css";
    root.appendChild(styleEl);
  }
  if (styleEl.textContent !== css) {
    styleEl.textContent = css;
  }
}

function isInsideQuoteCard(el, wrapper) {
  const card = el.closest?.('div[role="link"][data-href], [data-href*="/status/"]');
  if (card && card !== wrapper && wrapper.contains(card)) return true;
  const outerArticle = wrapper.querySelector("article");
  const elArticle = el.closest?.("article");
  return Boolean(outerArticle && elArticle && elArticle !== outerArticle);
}

function isBlockedLang(lang) {
  if (!lang || !currentSettings.blockedLangs.length) return false;
  const lower = lang.toLowerCase();
  return currentSettings.blockedLangs.some((code) => lower === code || lower.startsWith(`${code}-`));
}

function isHiddenByFilter(wrapper) {
  if (!wrapper) return true;
  if (currentSettings.hideAds && wrapper.hasAttribute("data-ct-ad")) return true;
  if (currentSettings.hideWhoToFollow && wrapper.hasAttribute("data-ct-wtf")) return true;
  return isBlockedLang(wrapper.getAttribute("data-ct-lang"));
}

function detectScriptLang(wrapper) {
  const textEls = wrapper.querySelectorAll('div[dir="auto"]');
  let sample = "";
  for (let i = 0; i < textEls.length; i++) {
    if (isInsideQuoteCard(textEls[i], wrapper)) continue;
    const t = textEls[i].textContent;
    if (t && t.length > sample.length) sample = t;
  }
  if (!sample) return null;
  for (let i = 0; i < SCRIPT_DETECTORS.length; i++) {
    const [code, re] = SCRIPT_DETECTORS[i];
    if (re.test(sample)) return code;
  }
  return null;
}

function stampWrapperLanguage(wrapper, tweetId, refresh = false) {
  if (!wrapper || !tweetId) return false;
  const prev = wrapper.getAttribute("data-ct-lang");
  // Never hide the focused tweet on its own status detail page
  const dataHref = wrapper.getAttribute("data-href");
  if (dataHref && dataHref === location.pathname) {
    wrapper.removeAttribute("data-ct-lang");
    return prev !== null;
  }

  const apiLang = tweetLangMap.get(tweetId);
  if (apiLang) {
    if (prev !== apiLang) {
      wrapper.setAttribute("data-ct-lang", apiLang);
      return true;
    }
    return false;
  }

  if (currentSettings.blockedLangs.length === 0) {
    if (refresh && prev !== null) {
      wrapper.removeAttribute("data-ct-lang");
      return true;
    }
    return false;
  }
  if (!refresh && prev !== null) return false;
  // Only outer post text carries [lang] on a div; ignore UI buttons and embedded quote cards
  const langEls = wrapper.querySelectorAll('[data-testid="tweetText"][lang], div[dir="auto"][lang]');
  let domLang = null;
  for (let i = 0; i < langEls.length; i++) {
    if (isInsideQuoteCard(langEls[i], wrapper)) continue;
    const code = langEls[i].getAttribute("lang")?.toLowerCase();
    if (code) {
      domLang = code;
      break;
    }
  }
  const lang = domLang || detectScriptLang(wrapper);
  if (!lang) {
    wrapper.removeAttribute("data-ct-lang");
    return prev !== null;
  }
  if (prev !== lang) {
    wrapper.setAttribute("data-ct-lang", lang);
    return true;
  }
  return false;
}

/* --------------------------------------------------------------------------
   3b. DOM AD DETECTION (fallback for ads the network filter missed)
   2026 XDS ads have no "Promoted" label: they are the only fully-rendered posts
   without a timestamp permalink to themselves, and their cards carry `twclid`.
   -------------------------------------------------------------------------- */
function hasDirectAdMarker(wrapper) {
  const markers = wrapper.querySelectorAll('a[href*="twclid="], [data-icon="icon-promoted-square-fill"]');
  for (let i = 0; i < markers.length; i++) {
    const el = markers[i];
    if (isInsideQuoteCard(el, wrapper)) continue;
    if (el.tagName !== "A" || /[?&]twclid=/.test(el.getAttribute("href") || "")) return true;
  }
  return false;
}

function classifyAdWrapper(wrapper, tweetId) {
  if (!wrapper || !tweetId) return null;
  if (hasDirectAdMarker(wrapper)) return "hard";
  if (!wrapper.parentElement?.hasAttribute("data-index")) return null;
  const article = wrapper.querySelector("article");
  // Only judge once the action bar exists, so half-rendered posts are never collapsed
  if (!article || !article.querySelector("[data-engagement-action], button.x-engagement-button")) return null;
  const links = article.querySelectorAll('a[href*="/status/"]');
  for (let i = 0; i < links.length; i++) {
    if (isInsideQuoteCard(links[i], wrapper)) continue;
    const href = links[i].getAttribute("href") || "";
    const q = href.search(/[?#]/);
    if ((q < 0 ? href : href.slice(0, q)).endsWith(`/status/${tweetId}`)) return null;
  }
  return "provisional";
}

export function isAdWrapper(wrapper, tweetId) {
  return classifyAdWrapper(wrapper, tweetId) !== null;
}

function stampAd(wrapper, tweetId) {
  if (!currentSettings.hideAds) return false;
  // Never hide the post on its own detail page
  if (wrapper.getAttribute("data-href") === location.pathname) {
    const had = wrapper.hasAttribute("data-ct-ad");
    wrapper.removeAttribute("data-ct-ad");
    return had;
  }
  // Hard marks (twclid / promoted icon) survive after twclid is stripped; provisional marks re-check as links arrive.
  const mark = wrapper.getAttribute("data-ct-ad");
  if (mark === tweetId) return false;
  const kind = classifyAdWrapper(wrapper, tweetId);
  const next = kind === "hard" ? tweetId : kind === "provisional" ? `?${tweetId}` : null;
  if (next === mark) return false;
  if (next) wrapper.setAttribute("data-ct-ad", next);
  else wrapper.removeAttribute("data-ct-ad");
  return true;
}

function stampWrapper(wrapper) {
  const id = extractTweetIdFromWrapper(wrapper);
  if (!id) return false;
  const adChanged = stampAd(wrapper, id);
  const langChanged = stampWrapperLanguage(wrapper, id);
  return adChanged || langChanged;
}

/* --------------------------------------------------------------------------
   4. t.co LINK UNSHORTENING & EXTERNAL LINK PRIVACY HARDENING
   -------------------------------------------------------------------------- */
function normalizeTcoKey(rawHref) {
  if (!rawHref) return null;
  const m = rawHref.match(TCO_RE);
  if (!m) return null;
  return m[0].replace(/^http:/i, "https:");
}

function validDestination(value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.hostname !== "t.co";
  } catch {
    return false;
  }
}

function isExternalHttpUrl(rawHref) {
  return (
    typeof rawHref === "string" &&
    /^https?:\/\//i.test(rawHref) &&
    !/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com(?:\/|$)/i.test(rawHref)
  );
}

function clearTcoMeta(anchor) {
  delete anchor.dataset.ctOrigTitle;
  delete anchor.dataset.ctOrigHref;
  delete anchor.dataset.ctExpandedHref;
  delete anchor.dataset.ctUnshortened;
}

function resolveExpandedUrl(anchor) {
  const rawHref = anchor.getAttribute("href") || "";
  const key = normalizeTcoKey(rawHref);
  if (!key) return null;

  // 1. Authoritative GraphQL / API map (handles link cards, inline links, bios)
  const fromApi = tcoMap.get(key);
  if (fromApi) return fromApi;

  // 2. XDS DOM `title` attribute (inline links carry the full expanded URL here)
  const title = anchor.getAttribute("title");
  if (validDestination(title)) return title;

  return null;
}

function isExternalLinkDone(anchor, rawHref) {
  if (anchor.dataset.ctExpandedHref && rawHref !== anchor.dataset.ctExpandedHref) return false;
  const isTco = TCO_RE.test(rawHref);
  if (isTco) {
    if (currentSettings.unshortenTco && validDestination(resolveExpandedUrl(anchor))) return false;
    if (
      currentSettings.strictPrivacy &&
      (anchor.hasAttribute("ping") ||
        anchor.getAttribute("referrerpolicy") !== "no-referrer" ||
        !anchor.relList.contains("noreferrer"))
    ) {
      return false;
    }
    return true;
  }
  if (!currentSettings.strictPrivacy) return true;
  return anchor.dataset.ctLinkDone === `1:${rawHref}` && !anchor.hasAttribute("ping");
}

export function processLinkElement(anchor) {
  if (!anchor || anchor.tagName !== "A") return;
  const rawHref = anchor.getAttribute("href");
  if (!rawHref) return;
  if (anchor.dataset.ctExpandedHref && rawHref !== anchor.dataset.ctExpandedHref) {
    clearTcoMeta(anchor);
  }
  const isTco = TCO_RE.test(rawHref);
  const doneKey = `${currentSettings.strictPrivacy ? "1" : "0"}:${rawHref}`;
  // Fast path: already processed with current privacy setting and not waiting on t.co expansion
  if (!isTco && anchor.dataset.ctLinkDone === doneKey && !(currentSettings.strictPrivacy && anchor.hasAttribute("ping"))) return;

  // Harden external links for privacy
  if (currentSettings.strictPrivacy && isExternalHttpUrl(rawHref)) {
    if (anchor.hasAttribute("ping")) anchor.removeAttribute("ping");
    const cleaned = cleanTrackingUrl(rawHref);
    if (cleaned !== rawHref) {
      // Mark the ad before its twclid marker disappears (ignore links inside quote cards)
      const wrapper = anchor.closest(POST_SELECTOR);
      const adId = wrapper && extractTweetIdFromWrapper(wrapper);
      if (
        adId &&
        wrapper.getAttribute("data-href") !== location.pathname &&
        /[?&]twclid=/.test(rawHref) &&
        currentSettings.hideAds &&
        !isInsideQuoteCard(anchor, wrapper)
      ) {
        wrapper.setAttribute("data-ct-ad", adId);
      }
      anchor.setAttribute("href", cleaned);
    }
    if (anchor.getAttribute("referrerpolicy") !== "no-referrer") {
      anchor.setAttribute("referrerpolicy", "no-referrer");
    }
    anchor.relList.add("noopener", "noreferrer");
    if (!isTco) anchor.dataset.ctLinkDone = `1:${cleaned}`;
  }

  if (!currentSettings.unshortenTco) return;
  if (!isTco) return;

  const expanded = resolveExpandedUrl(anchor);
  if (!validDestination(expanded)) return;

  const finalUrl = currentSettings.strictPrivacy ? cleanTrackingUrl(expanded) : expanded;
  if (!anchor.dataset.ctOrigHref) {
    anchor.dataset.ctOrigHref = rawHref;
    if (anchor.hasAttribute("title")) anchor.dataset.ctOrigTitle = anchor.getAttribute("title");
  }
  anchor.setAttribute("href", finalUrl);
  anchor.setAttribute("title", finalUrl);
  anchor.dataset.ctExpandedHref = finalUrl;
  anchor.dataset.ctUnshortened = "1";
  anchor.dataset.ctLinkDone = `${currentSettings.strictPrivacy ? "1" : "0"}:${finalUrl}`;
}

function restoreOriginalTcoLinks() {
  const links = document.querySelectorAll("a[data-ct-orig-href]");
  for (let i = 0; i < links.length; i++) {
    const a = links[i];
    const orig = a.dataset.ctOrigHref;
    const expanded = a.dataset.ctExpandedHref;
    if (orig && a.getAttribute("href") === expanded) a.setAttribute("href", orig);
    if (a.getAttribute("title") === expanded) {
      if (a.dataset.ctOrigTitle === undefined) a.removeAttribute("title");
      else a.setAttribute("title", a.dataset.ctOrigTitle);
    }
    clearTcoMeta(a);
    delete a.dataset.ctLinkDone;
  }
}

/* --------------------------------------------------------------------------
   5. QUICK CLEAN COPY LINK ACTION (ZERO TRACKING PARAMS)
   -------------------------------------------------------------------------- */
const RESERVED_PROFILE_PATHS = new Set([
  "home",
  "explore",
  "notifications",
  "messages",
  "search",
  "settings",
  "compose",
  "i",
  "hashtag",
  "tos",
  "privacy",
]);

function isDirectArticleNode(el, article) {
  if (!el || el.closest("article") !== article) return false;
  // Quote cards are div[role=link][data-href] inside the article: their links belong to the quoted tweet
  const card = el.closest("[data-href]");
  if (card && article.contains(card)) return false;
  return true;
}

function getArticleAuthorHandle(article) {
  const links = article.querySelectorAll('a[href^="/"]');
  for (let i = 0; i < links.length; i++) {
    const a = links[i];
    if (!isDirectArticleNode(a, article)) continue;
    const href = (a.getAttribute("href") || "").split(/[?#]/)[0];
    const m = href.match(/^\/([A-Za-z0-9_]{1,32})$/);
    if (!m) continue;
    const handle = m[1].toLowerCase();
    if (!RESERVED_PROFILE_PATHS.has(handle)) return handle;
  }
  return null;
}

export function getArticleCanonicalUrl(article) {
  if (!article) return null;
  const isNested = Boolean(article.parentElement?.closest("article"));

  if (!isNested) {
    const wrapperHref = article.closest("div[data-href]")?.getAttribute("data-href");
    const fromWrapper = canonicalTweetUrl(wrapperHref);
    if (fromWrapper) return fromWrapper;
  }

  const ownStatusLinks = [];
  const links = article.querySelectorAll('a[href*="/status/"]');
  for (let i = 0; i < links.length; i++) {
    const a = links[i];
    if (isDirectArticleNode(a, article)) ownStatusLinks.push(a);
  }

  // On a status detail page, the focal tweet has no div[data-href] wrapper and may contain
  // media-linked tweets (e.g. embedded video source) BEFORE its own timestamp link.
  // Match the current status page URL first before inspecting arbitrary status links.
  const pageUrl = canonicalTweetUrl(location.href);
  if (!isNested && pageUrl) {
    for (let i = 0; i < ownStatusLinks.length; i++) {
      if (canonicalTweetUrl(ownStatusLinks[i].getAttribute("href") || "") === pageUrl) {
        return pageUrl;
      }
    }
  }

  // Direct /analytics or /quotes links always belong to this article itself, never to media/quote links.
  for (let i = 0; i < ownStatusLinks.length; i++) {
    const href = ownStatusLinks[i].getAttribute("href") || "";
    if (/\/(?:analytics|quotes)(?:\/|\?|$)/.test(href)) {
      const clean = canonicalTweetUrl(href);
      if (clean) return clean;
    }
  }

  const authorHandle = getArticleAuthorHandle(article);
  let fallbackCandidate = null;
  for (let i = 0; i < ownStatusLinks.length; i++) {
    const a = ownStatusLinks[i];
    const href = a.getAttribute("href") || "";
    if (/\/(?:analytics|photo|video|quotes|retweets|likes)(?:\/|\?|$)/.test(href)) continue;
    const clean = canonicalTweetUrl(href);
    if (!clean) continue;
    // Prefer the article's own permalink (contains <time> or matches the article's author handle)
    const linkHandle = clean.slice("https://x.com/".length).split("/")[0].toLowerCase();
    if (a.querySelector("time") || (authorHandle && linkHandle === authorHandle)) {
      return clean;
    }
    if (!fallbackCandidate) fallbackCandidate = clean;
  }

  return !isNested && pageUrl ? pageUrl : fallbackCandidate || pageUrl;
}

async function copyTextToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  const ta = document.createElement("textarea");
  try {
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

const copyBtnByArticle = new WeakMap();

export function attachQuickCopy(article) {
  if (!article || !currentSettings.quickCopy) return;
  const cachedBtn = copyBtnByArticle.get(article);
  if (cachedBtn && cachedBtn.isConnected && article.contains(cachedBtn)) return;
  // Find the Share button belonging directly to this article (not a quoted nested article)
  const shareButtons = article.querySelectorAll('button[data-engagement-action="share"]');
  let shareBtn = null;
  for (let i = 0; i < shareButtons.length; i++) {
    if (shareButtons[i].closest("article") === article) {
      shareBtn = shareButtons[i];
      break;
    }
  }
  if (!shareBtn) {
    const iconShares = article.querySelectorAll('button.x-engagement-button use[href="#icon-share-ios"]');
    for (let i = 0; i < iconShares.length; i++) {
      const btn = iconShares[i].closest("button");
      if (btn && btn.closest("article") === article) {
        shareBtn = btn;
        break;
      }
    }
  }
  if (!shareBtn || !shareBtn.parentElement) return;
  const container = shareBtn.parentElement;
  const existing = container.querySelector(".ct-copy-btn");
  if (existing) {
    copyBtnByArticle.set(article, existing);
    return;
  }

  // Wear the Share button's own X classes so the action bar stays uniform; ct-copy-btn is only a marker
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `${shareBtn.className} ct-copy-btn`;
  btn.setAttribute("data-ct-copy", "1");
  btn.setAttribute("aria-label", "Copy clean link");
  btn.setAttribute("title", "Copy clean link (no tracking)");

  const pill = document.createElement("span");
  pill.className = shareBtn.firstElementChild?.className || "";
  pill.innerHTML = COPY_ICON_SVG;
  btn.appendChild(pill);

  // Copied = X's repost green, hover included (a plain text-green-500 loses to hover:text-brand)
  const paint = (copied) => {
    for (const [idle, done] of [["text-secondary", "text-green-500"], ["hover:text-brand", "hover:text-green-500"]]) {
      btn.classList.replace(copied ? idle : done, copied ? done : idle);
    }
    pill.classList.replace(copied ? "before:bg-brand/10" : "before:bg-green-500/10", copied ? "before:bg-green-500/10" : "before:bg-brand/10");
  };

  let resetTimer = null;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const cleanUrl = getArticleCanonicalUrl(article);
    if (!cleanUrl) return;
    copyTextToClipboard(cleanUrl).then((copied) => {
      if (!copied) {
        btn.removeAttribute("data-copied");
        paint(false);
        btn.setAttribute("aria-label", "Copy failed. Try again");
        pill.innerHTML = COPY_ICON_SVG;
        return;
      }
      btn.setAttribute("data-copied", "1");
      paint(true);
      btn.setAttribute("aria-label", "Clean link copied");
      pill.innerHTML = CHECK_ICON_SVG;
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        btn.removeAttribute("data-copied");
        paint(false);
        btn.setAttribute("aria-label", "Copy clean link");
        pill.innerHTML = COPY_ICON_SVG;
      }, 1400);
    });
  });

  // Insert right next to Share (Bookmark · Quick Copy · Share)
  container.insertBefore(btn, shareBtn);
  copyBtnByArticle.set(article, btn);
}

/* --------------------------------------------------------------------------
   6. FOR YOU DEDUPLICATION (Prevent Repeats Across Refreshes & In-Feed)
   -------------------------------------------------------------------------- */
function storedReads() {
  try {
    return JSON.parse(localStorage.getItem(SEEN_STORAGE_KEY) || "[]");
  } catch {
    return [];
  }
}

function publishRecentIds() {
  if (!seenSyncHooks || !settingsLoaded) return;
  clearTimeout(seenExpiryTimer);
  const recent = currentSettings.dedupeForYou && !currentSettings.hideForYou
    ? [...seenStore].slice(-300).filter(([, ts]) => ts > Math.floor(Date.now() / 1000) - SEEN_TTL_SEC) : [];
  window.postMessage({ __ct: "seen", ids: recent.map(([id]) => id) }, location.origin);
  if (recent.length) {
    const expires = (recent[0][1] + SEEN_TTL_SEC) * 1000;
    seenExpiryTimer = setTimeout(publishRecentIds, Math.max(1, expires - Date.now()));
  }
}

export function loadSeenStore() {
  seenStore = seenSyncHooks ? new Map() : new Map(mergeSeenEntries(storedReads()).entries);
  readPositions.clear();
}

export function flushSeenStore() {
  if (!seenDirty) return;
  clearTimeout(seenFlushTimer);
  seenFlushTimer = null;
  if (seenSyncHooks) {
    seenDirty = false;
    const batch = [...pendingReads];
    publishRecentIds();
    if (batch.length) {
      seenSyncHooks.onFlush(batch).then((saved) => {
        for (const [id, ts] of batch) {
          if (saved && pendingReads.get(id) === ts) pendingReads.delete(id);
        }
        if (!saved && pendingReads.size) scheduleSeenFlush();
      });
    }
    return;
  }
  // Other x.com tabs write here too, so keep their reads on every flush.
  const { entries } = mergeSeenEntries([...seenStore], 0, storedReads());
  seenStore = new Map(entries);
  try {
    localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(entries));
    seenDirty = false;
  } catch {}
}

export function getSeenEntries() {
  return mergeSeenEntries([...seenStore]).entries;
}

/** Merge reads without moving the post currently being read in this tab. */
export function mergeExternalSeen(entries, clearedAt = 0, { applyToPreviouslySeen = false } = {}) {
  const before = [...seenStore];
  const { entries: merged } = mergeSeenEntries(before, 0, entries, clearedAt);
  if (seenSetsEqual(before, merged) && (merged.length || !clearedAt)) return merged;

  const next = new Map(merged);
  if (!applyToPreviouslySeen && isForYouActive()) {
    for (const wrapper of document.querySelectorAll(POST_SELECTOR)) {
      const id = extractTweetIdFromWrapper(wrapper);
      if (next.has(id) && !seenStore.has(id) && !wrapper.hasAttribute("data-ct-deduped")) {
        readPositions.set(id, wrapper.closest("li[data-index]")?.dataset.index);
      }
    }
  }
  for (const id of readPositions.keys()) {
    if (!next.has(id)) readPositions.delete(id);
  }
  seenStore = next;
  for (const [id, ts] of pendingReads) {
    if (!next.has(id) || ts <= clearedAt) pendingReads.delete(id);
  }
  if (!merged.length && clearedAt > 0) {
    clearSeenForYou({ notifySync: false });
  } else {
    if (seenSyncHooks) publishRecentIds();
    else {
      try {
        localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(merged));
      } catch {}
    }
    if (document.body) evaluateForYouDedupe();
  }
  return merged;
}

function scheduleSeenFlush() {
  seenDirty = true;
  if (seenFlushTimer) return;
  seenFlushTimer = setTimeout(flushSeenStore, 3000);
}

export function markTweetSeen(tweetId, index) {
  if (!tweetId) return;
  const nowSec = Math.floor(Date.now() / 1000);
  seenStore.delete(tweetId);
  seenStore.set(tweetId, nowSec);
  if (seenSyncHooks) boundedMapSet(pendingReads, tweetId, nowSec, MAX_SEEN_IDS);
  boundedMapSet(readPositions, tweetId, index, MAX_SEEN_IDS);
  if (seenStore.size > MAX_SEEN_IDS) {
    const oldest = seenStore.keys().next().value;
    if (oldest !== undefined) seenStore.delete(oldest);
  }
  scheduleSeenFlush();
}

export function getSeenCount() {
  return getSeenEntries().length;
}

function resetSeenState() {
  seenStore.clear();
  pendingReads.clear();
  clearTimeout(seenExpiryTimer);
  readPositions.clear();
  stopSeenObserver();
  seenDirty = false;
  clearTimeout(seenFlushTimer);
  seenFlushTimer = null;
  try {
    window.postMessage({ __ct: "clear_seen" }, location.origin);
  } catch {}
  clearLiveDedupeMarks();
  if (document.body) evaluateForYouDedupe();
}

export function clearSeenForYou({ notifySync = true } = {}) {
  try {
    localStorage.removeItem(SEEN_STORAGE_KEY);
  } catch {}
  resetSeenState();
  if (notifySync) {
    try {
      seenSyncHooks?.onClear?.(Math.floor(Date.now() / 1000));
    } catch {}
  }
}

function clearLiveDedupeMarks() {
  const deduped = document.querySelectorAll('[data-ct-deduped="1"]');
  for (let i = 0; i < deduped.length; i++) {
    deduped[i].removeAttribute("data-ct-deduped");
  }
}

export function isForYouActive() {
  if (!currentSettings.dedupeForYou || currentSettings.hideForYou) return false;
  if (location.pathname !== "/home" && location.pathname !== "/") return false;
  const forYouTab = document.querySelector('button[role="tab"][data-pinned-timeline="for-you"]');
  return Boolean(forYouTab && forYouTab.getAttribute("aria-selected") === "true");
}

function stopSeenObserver() {
  seenIntersectionObserver?.disconnect();
  seenIntersectionObserver = null;
  for (const row of observedWrappers.values()) clearTimeout(row.timer);
  observedWrappers.clear();
}

function ensureSeenObserver() {
  if (seenIntersectionObserver || typeof IntersectionObserver !== "function") return;
  seenIntersectionObserver = new IntersectionObserver((entries) => {
    if (document.hidden || !isForYouActive()) return;
    for (const entry of entries) {
      const wrapper = entry.target;
      const row = observedWrappers.get(wrapper);
      if (!row || row.id !== extractTweetIdFromWrapper(wrapper)) continue;
      if (
        !entry.isIntersecting ||
        entry.intersectionRatio < 0.5 ||
        wrapper.hasAttribute("data-ct-deduped") ||
        isHiddenByFilter(wrapper)
      ) {
        clearTimeout(row.timer);
        row.timer = null;
        if (isHiddenByFilter(wrapper)) {
          seenIntersectionObserver.unobserve(wrapper);
          observedWrappers.delete(wrapper);
        }
      } else if (!row.timer && !seenStore.has(row.id)) {
        row.timer = setTimeout(() => {
          row.timer = null;
          if (
            !document.hidden &&
            wrapper.isConnected &&
            isForYouActive() &&
            extractTweetIdFromWrapper(wrapper) === row.id &&
            !wrapper.hasAttribute("data-ct-deduped") &&
            !isHiddenByFilter(wrapper)
          ) {
            markTweetSeen(row.id, wrapper.closest("li[data-index]")?.dataset.index);
            seenIntersectionObserver.unobserve(wrapper);
            observedWrappers.delete(wrapper);
          } else if (isHiddenByFilter(wrapper)) {
            seenIntersectionObserver.unobserve(wrapper);
            observedWrappers.delete(wrapper);
          }
        }, SEEN_DWELL_MS);
      }
    }
  }, { threshold: 0.5 });
}

function extractTweetIdFromWrapper(wrapper) {
  const dataHref = wrapper?.getAttribute?.("data-href");
  if (!dataHref) return null;
  const m = dataHref.match(STATUS_ID_RE);
  return m ? m[1] : null;
}

function evaluateForYouDedupe() {
  const active = isForYouActive();
  if (!active) {
    if (wasForYouActive) {
      wasForYouActive = false;
      stopSeenObserver();
      clearLiveDedupeMarks();
    }
    return;
  }

  wasForYouActive = true;

  ensureSeenObserver();
  // Observing the same DOM element twice won't start a timer for its new tweet.
  for (const [w, row] of observedWrappers) {
    if (
      !w.isConnected ||
      extractTweetIdFromWrapper(w) !== row.id ||
      seenStore.has(row.id) ||
      isHiddenByFilter(w)
    ) {
      clearTimeout(row.timer);
      seenIntersectionObserver.unobserve(w);
      observedWrappers.delete(w);
    }
  }
  const cutoff = Math.floor(Date.now() / 1000) - SEEN_TTL_SEC;
  const wrappers = document.querySelectorAll(POST_SELECTOR);
  const liveSeenInFeed = new Set();
  const softPriorWrappers = [];
  let visibleCount = 0;

  for (let i = 0; i < wrappers.length; i++) {
    const wrapper = wrappers[i];
    if (isHiddenByFilter(wrapper)) continue;
    const id = extractTweetIdFromWrapper(wrapper);
    if (!id) continue;

    // X prepends new batches on refresh, then remounts old rows at higher indices.
    if (seenStore.get(id) <= cutoff) {
      seenStore.delete(id);
      readPositions.delete(id);
    }
    const seen = seenStore.has(id);
    const readIndex = seen ? readPositions.get(id) : undefined;
    const moved = readIndex != null && readIndex !== wrapper.closest("li[data-index]")?.dataset.index;
    if (liveSeenInFeed.has(id) || moved) {
      if (wrapper.getAttribute("data-ct-deduped") !== "1") {
        wrapper.setAttribute("data-ct-deduped", "1");
      }
      continue;
    }

    liveSeenInFeed.add(id);

    // Reads from earlier loads and other devices remain subject to the feed floor.
    if (seen && !readPositions.has(id)) {
      softPriorWrappers.push(wrapper);
      if (wrapper.getAttribute("data-ct-deduped") !== "1") {
        wrapper.setAttribute("data-ct-deduped", "1");
      }
      continue;
    }

    visibleCount++;
    if (wrapper.hasAttribute("data-ct-deduped")) {
      wrapper.removeAttribute("data-ct-deduped");
    }
    if (!seen && !document.hidden && seenIntersectionObserver && !observedWrappers.has(wrapper)) {
      observedWrappers.set(wrapper, { id, timer: null });
      seenIntersectionObserver.observe(wrapper);
    }
  }

  // Safety floor: if prior-session dedupe would leave the viewport starved, rescue newest items
  if (visibleCount < MIN_VISIBLE_FORYOU_FLOOR && softPriorWrappers.length > 0) {
    const needed = Math.min(MIN_VISIBLE_FORYOU_FLOOR - visibleCount, softPriorWrappers.length);
    for (let i = 0; i < needed; i++) {
      softPriorWrappers[i].removeAttribute("data-ct-deduped");
    }
  }
}

/* --------------------------------------------------------------------------
   7. SINGLE rAF-BATCHED DOM ENHANCER (Zero Scroll Listeners)
   -------------------------------------------------------------------------- */
// Feed "Who to follow" module ends in a /i/connect_people link. Mark the item's own root (not the
// recycled li) so CSS can hide it without a costly timeline :has() rule.
function markWhoToFollow(node) {
  const links = node.matches?.(WTF_LINK) ? [node] : node.querySelectorAll?.(WTF_LINK) || [];
  for (let i = 0; i < links.length; i++) {
    links[i].closest("li[data-index] > div")?.setAttribute("data-ct-wtf", "1");
  }
}

export function processSubtree(root) {
  if (!root || root.nodeType !== 1) return;
  markWhoToFollow(root);

  // 1. Timeline item wrappers (language stamping)
  const wrappers = root.matches?.(POST_SELECTOR)
    ? [root]
    : root.querySelectorAll(POST_SELECTOR);
  for (let i = 0; i < wrappers.length; i++) {
    stampWrapper(wrappers[i]);
  }

  // 2. Quick Copy buttons on articles
  if (currentSettings.quickCopy) {
    const articles = root.matches?.("article") ? [root] : root.querySelectorAll("article");
    for (let i = 0; i < articles.length; i++) {
      attachQuickCopy(articles[i]);
    }
  }

  // 3. t.co unshortening + external link privacy
  if (currentSettings.unshortenTco || currentSettings.strictPrivacy) {
    const links = root.matches?.("a[href]") ? [root] : root.querySelectorAll('a[href^="http"]');
    for (let i = 0; i < links.length; i++) {
      processLinkElement(links[i]);
    }
  }

  // 4. For You deduplication check
  evaluateForYouDedupe();
}

function flushPendingDom() {
  rafPending = false;
  if (pendingNodes.size === 0) return;
  if (currentSettings.unblurMedia) revealSensitive();
  const batchSet = new Set(pendingNodes);
  pendingNodes.clear();

  let hasTimelineChange = false;
  let hasTextarea = false;
  for (const node of batchSet) {
    if (!node.isConnected) continue;
    if (node.classList?.contains("ct-copy-btn")) continue;

    // A parent inserted in the same frame already covers all its descendants.
    let parent = node.parentElement;
    while (parent && !batchSet.has(parent)) parent = parent.parentElement;
    if (parent) continue;
    if (!hasTextarea && (node.tagName === "TEXTAREA" || node.querySelector?.("textarea"))) {
      hasTextarea = true;
    }
    markWhoToFollow(node);

    // Fast targeted work on just the added subtree
    const wrappers = node.matches?.(POST_SELECTOR)
      ? [node]
      : node.querySelectorAll?.(POST_SELECTOR) || [];
    if (wrappers.length > 0) {
      hasTimelineChange = true;
      for (let j = 0; j < wrappers.length; j++) stampWrapper(wrappers[j]);
    } else {
      // Late-rendered parts (action bar, card, timestamp) land inside an existing post: re-check only that post
      const outer = node.closest?.(POST_SELECTOR);
      if (outer && stampWrapper(outer)) hasTimelineChange = true;
    }

    if (currentSettings.quickCopy) {
      const parentArticle = node.closest("article");
      if (parentArticle) attachQuickCopy(parentArticle);
      const articles = node.querySelectorAll("article");
      for (let j = 0; j < articles.length; j++) {
        attachQuickCopy(articles[j]);
      }
    }

    if (currentSettings.unshortenTco || currentSettings.strictPrivacy) {
      const links = node.matches?.('a[href^="http"]')
        ? [node]
        : node.querySelectorAll?.('a[href^="http"]') || [];
      for (let j = 0; j < links.length; j++) {
        processLinkElement(links[j]);
      }
    }
  }

  if (hasTextarea) {
    syncTweetLabels();
  }

  if (hasTimelineChange) {
    evaluateForYouDedupe();
  }
}

function attachDomObserver() {
  const target = document.querySelector("main") || document.body;
  if (!target || domObserverTarget === target) return;

  if (domObserver) domObserver.disconnect();
  domObserverTarget = target;

  domObserver = new MutationObserver((mutations) => {
    // Virtualized feeds can mount a row inside rAF. Waiting for the next rAF
    // exposes it for one paint and lets the virtualizer measure its full height.
    const filtering = currentSettings.blockedLangs.length > 0;
    const languageRows = new Set();
    let added = false;
    for (let i = 0; i < mutations.length; i++) {
      const mutation = mutations[i];
      if (mutation.type === "attributes") {
        if (mutation.attributeName === "data-index") {
          if (currentSettings.dedupeForYou && mutation.target.tagName === "LI") {
            pendingNodes.add(mutation.target);
            added = true;
          }
          continue;
        }
        if (
          mutation.attributeName === "href" ||
          mutation.attributeName === "ping" ||
          mutation.attributeName === "title"
        ) {
          const target = mutation.target;
          if (target.tagName !== "A") continue;
          const rawHref = target.getAttribute("href") || "";
          if (mutation.attributeName === "href") {
            if (target.dataset.ctExpandedHref && rawHref !== target.dataset.ctExpandedHref) {
              clearTcoMeta(target);
            }
            const row = target.closest(POST_SELECTOR);
            if (row && (row.getAttribute("data-ct-ad")?.startsWith("?") || /[?&]twclid=/.test(rawHref))) {
              pendingNodes.add(row);
              added = true;
            }
          }
          if (
            (currentSettings.unshortenTco || currentSettings.strictPrivacy) &&
            isExternalHttpUrl(rawHref) &&
            !isExternalLinkDone(target, rawHref)
          ) {
            pendingNodes.add(target);
            added = true;
          }
          continue;
        }
        const row = mutation.target.closest(POST_SELECTOR);
        if (row) languageRows.add(row);
        if (mutation.attributeName === "data-href") {
          const target = mutation.target;
          if (!target.matches(POST_SELECTOR) || !extractTweetIdFromWrapper(target)) {
            target.removeAttribute("data-ct-lang");
            target.removeAttribute("data-ct-ad");
          } else {
            pendingNodes.add(target);
            added = true;
          }
        }
        continue;
      }
      const nodes = mutation.addedNodes;
      for (let j = 0; j < nodes.length; j++) {
        const n = nodes[j];
        if (n.nodeType !== 1) continue;
        if (n.classList?.contains("ct-copy-btn") || n.id === "cleantwitter-lang-css") continue;
        if (filtering) {
          const row = n.closest(POST_SELECTOR);
          if (row) languageRows.add(row);
          for (const child of n.querySelectorAll(POST_SELECTOR)) languageRows.add(child);
        }
        pendingNodes.add(n);
        added = true;
      }
    }
    let langChanged = false;
    for (const row of languageRows) {
      if (row.isConnected && stampWrapperLanguage(row, extractTweetIdFromWrapper(row), true)) {
        langChanged = true;
      }
    }
    if (langChanged && isForYouActive()) {
      evaluateForYouDedupe();
    }
    if (added && !rafPending) {
      rafPending = true;
      (typeof requestAnimationFrame === "function" ? requestAnimationFrame : setTimeout)(
        flushPendingDom,
        0
      );
    }
  });

  domObserver.observe(target, {
    childList: true,
    subtree: true,
    attributeFilter: ["data-href", "data-index", "lang", "href", "ping", "title"],
    attributes: true,
  });

  // Upgrade observer target from body -> main once SPA mounts <main>
  if (target === document.body) {
    const checkMain = () => {
      const m = document.querySelector("main");
      if (m && domObserverTarget !== m) {
        attachDomObserver();
        processSubtree(m);
      }
    };
    setTimeout(checkMain, 400);
    setTimeout(checkMain, 1500);
  }
}

/** Ingest t.co & tweet language metadata extracted by page-hook.js */
export function ingestApiMetadata(payload) {
  if (!payload || typeof payload !== "object") return;
  let tcoAdded = false;
  let langAdded = false;

  if (payload.tco && typeof payload.tco === "object") {
    for (const [k, v] of Object.entries(payload.tco)) {
      if (normalizeTcoKey(k) === k && !tcoMap.has(k) && validDestination(v)) {
        boundedMapSet(tcoMap, k, v);
        tcoAdded = true;
      }
    }
  }

  if (payload.langs && typeof payload.langs === "object") {
    for (const [id, lang] of Object.entries(payload.langs)) {
      if (/^\d+$/.test(id) && typeof lang === "string" && /^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(lang) && !tweetLangMap.has(id)) {
        boundedMapSet(tweetLangMap, id, lang.toLowerCase());
        langAdded = true;
      }
    }
  }

  if (!document.body) return;

  if (tcoAdded && currentSettings.unshortenTco) {
    const tcoLinks = document.querySelectorAll('a[href^="https://t.co/"], a[href^="http://t.co/"]');
    for (let i = 0; i < tcoLinks.length; i++) {
      processLinkElement(tcoLinks[i]);
    }
  }

  if (langAdded && currentSettings.blockedLangs.length > 0) {
    const wrappers = document.querySelectorAll(POST_SELECTOR);
    for (let i = 0; i < wrappers.length; i++) {
      stampWrapper(wrappers[i]);
    }
    evaluateForYouDedupe();
  }
}

// Classic "Tweet" label + composer marker (X removed <form> from inline/reply composers).
// Stamps data-ct-composer="1" on the nearest common container of a composer textarea and its
// primary submit button so clean.css styles both the button and toolbar icons with 0 :has() cost.
const COMPOSER_TEXTAREA_SEL = 'main textarea, [role="dialog"] textarea';
function renameButtonLabel(span, on, from, to) {
  if (!span) return false;
  if (!on && !span.hasAttribute("data-ct-tweet")) return false;
  const text = span.firstChild;
  if (text?.nodeType !== 3 || text.nodeValue !== from) return false;
  text.nodeValue = to;
  span.toggleAttribute("data-ct-tweet", on);
  return true;
}

function findComposerContainer(textarea) {
  let el = textarea?.parentElement;
  for (let depth = 0; depth < 14 && el && el !== document.body && el.tagName !== "MAIN"; depth++) {
    if (el.querySelector('li[data-index]')) break;
    if (el.querySelector('button[data-slot="xds-button"].bg-btn-primary')) return el;
    if (el.getAttribute("role") === "dialog") break;
    el = el.parentElement;
  }
  return null;
}

function syncTweetLabels() {
  const on = currentSettings.classicAccents;
  const [from, to] = on ? ["Post", "Tweet"] : ["Tweet", "Post"];

  const sidebarSpan = document.querySelector("#sidebar-compose-post > span:last-child");
  if (renameButtonLabel(sidebarSpan, on, from, to)) {
    sidebarSpan.closest("#sidebar-compose-post")?.setAttribute("aria-label", to);
  }

  const seenContainers = new Set();
  for (const ta of document.querySelectorAll(COMPOSER_TEXTAREA_SEL)) {
    const container = findComposerContainer(ta);
    if (!container || seenContainers.has(container)) continue;
    seenContainers.add(container);
    if (container.getAttribute("data-ct-composer") !== "1") {
      container.setAttribute("data-ct-composer", "1");
    }
    // Home/compose post only: replies keep "Reply"
    if (ta.getAttribute("aria-label") !== "What's happening?") continue;
    const btnSpan = container.querySelector('button[data-slot="xds-button"].bg-btn-primary > span');
    renameButtonLabel(btnSpan, on, from, to);
  }
}

// NSFW warnings: press X's own buttons so X itself reveals the media (videos stay playable).
// Profile "Caution" screen: its "Yes, view profile" sits next to the /settings/content_you_see link.
// Post media: the blurred block's sibling overlay holds X's "Show" button. Grid cells have no
// button, so clean.css unblurs those.
function revealSensitive() {
  if (!currentSettings.unblurMedia) return;
  const press = (btn) => {
    if (!btn || btn.hasAttribute("data-ct-shown")) return;
    btn.setAttribute("data-ct-shown", ""); // one press per button, even if X keeps it around
    btn.click();
  };
  press(
    document.querySelector('main a[href="/settings/content_you_see"]')?.parentElement
      ?.querySelector('button[data-slot="xds-button"]')
  );
  for (const blur of document.querySelectorAll("main .blur-2xl[inert]")) {
    press(blur.parentElement?.nextElementSibling?.querySelector('button[data-slot="xds-button"]'));
  }
}

// Bottom-right refresh: a window in X's own dock (above Grok/Chat) wearing the dock's classes.
// Clicking the selected tab (or Home) is X's own reload; page-hook counts it as an explicit refresh.
export function attachRefreshButton() {
  const dock = document.querySelector('[data-slot="xds-dock"]');
  const xWindow = dock?.querySelector('[data-slot="xds-dock-window"]');
  const xLauncher = xWindow?.querySelector('[data-slot="xds-dock-launcher"]');
  if (!xLauncher || dock.querySelector(".ct-refresh")) return;
  const win = document.createElement("div");
  win.setAttribute("data-closed", ""); // drives X's data-closed:size-[52px] / rounded-[26px]
  win.className = `${xWindow.className} ct-refresh`;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.setAttribute("aria-label", "Refresh timeline");
  btn.title = "Refresh timeline";
  btn.className = xLauncher.className;
  btn.innerHTML = REFRESH_ICON_SVG;
  btn.addEventListener("click", () => {
    const target =
      location.pathname === "/home"
        ? document.querySelector('main [role="tab"][aria-selected="true"]')
        : null;
    (target || document.querySelector('nav a[href="/home"][aria-label]'))?.click();
    window.scrollTo({ top: 0 });
    const icon = btn.firstElementChild;
    icon.classList.add("animate-spin", "motion-reduce:animate-none");
    setTimeout(() => icon.classList.remove("animate-spin"), 1000); // one full 1s turn
  });
  win.appendChild(btn);
  dock.prepend(win);
}

function attachMessageBridge() {
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.__ct !== "meta") return;
    ingestApiMetadata(data);
  });
}

function attachTabSwitchListener() {
  document.addEventListener(
    "click",
    (e) => {
      const tab = e.target?.closest?.('button[role="tab"]');
      if (!tab) return;
      // Re-evaluate For You deduplication right after React switches tab aria-selected
      setTimeout(() => evaluateForYouDedupe(), 60);
      setTimeout(() => evaluateForYouDedupe(), 300);
    },
    { passive: true }
  );
}

function upgradeAllMatchingTco(tcoKey, expandedUrl) {
  if (!tcoKey || !expandedUrl) return;
  boundedMapSet(tcoMap, tcoKey, expandedUrl);
  if (!document.body) return;
  const links = document.querySelectorAll('a[href^="https://t.co/"], a[href^="http://t.co/"]');
  for (let i = 0; i < links.length; i++) {
    if (normalizeTcoKey(links[i].getAttribute("href")) === tcoKey) {
      processLinkElement(links[i]);
    }
  }
}

async function resolveTcoOnDemand(tcoKey) {
  if (!tcoKey || !asyncTcoResolver) return null;
  if (tcoMap.has(tcoKey)) return tcoMap.get(tcoKey);
  if (inflightTco.has(tcoKey)) return inflightTco.get(tcoKey);
  const pending = Promise.resolve()
    .then(() => asyncTcoResolver(tcoKey, Boolean(currentSettings.strictPrivacy)))
    .then((resolved) => {
      if (!validDestination(resolved)) return null;
      upgradeAllMatchingTco(tcoKey, resolved);
      return resolved;
    })
    .catch(() => null)
    .finally(() => inflightTco.delete(tcoKey));
  inflightTco.set(tcoKey, pending);
  return pending;
}

function attachLinkInteractionGuards() {
  // Resolve opaque cards only on activation. Hovering must not disclose interest to t.co.
  document.addEventListener(
    "click",
    (e) => {
      if (!e.isTrusted || !currentSettings.unshortenTco) return;
      const a = e.target?.closest?.("a[href]");
      if (!a) return;

      if (a.dataset.ctUnshortened === "1") {
        // Keep browser's native link navigation, block X's parent card React handler
        e.stopPropagation();
        return;
      }

      const rawHref = a.getAttribute("href") || "";
      if (!TCO_RE.test(rawHref) || !asyncTcoResolver) return;
      if (e.button !== 0) return;

      const key = normalizeTcoKey(rawHref);
      if (!key) return;

      e.preventDefault();
      e.stopPropagation();
      resolveTcoOnDemand(key).then((resolved) => {
        const dest = resolved
          ? currentSettings.strictPrivacy
            ? cleanTrackingUrl(resolved)
            : resolved
          : rawHref;
        window.open(dest, "_blank", "noopener,noreferrer");
      });
    },
    { capture: true }
  );
}

export function setTcoResolver(fn) {
  asyncTcoResolver = typeof fn === "function" ? fn : null;
}

/* --------------------------------------------------------------------------
   BOOT ENTRYPOINT
   -------------------------------------------------------------------------- */
export function bootRuntime(loadAsyncSettings, subscribeChanges, resolveTcoFn, seenHooks) {
  if (typeof resolveTcoFn === "function") {
    asyncTcoResolver = resolveTcoFn;
  }
  seenSyncHooks = seenHooks || null;
  settingsLoaded = false;
  loadSeenStore();
  attachMessageBridge();

  try {
    const cached = localStorage.getItem(STORAGE_KEY);
    if (cached) {
      applySettings(JSON.parse(cached));
    } else {
      applySettings(DEFAULTS);
    }
  } catch {
    applySettings(DEFAULTS);
  }

  function acceptSettings(saved) {
    if (!saved || typeof saved !== "object") return;
    settingsLoaded = true;
    applySettings(saved);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(currentSettings));
    } catch {}
  }
  loadAsyncSettings?.(acceptSettings);
  subscribeChanges?.(acceptSettings);

  function cleanAddressBar() {
    if (!currentSettings.strictPrivacy) return;
    const cleaned = cleanTrackingUrl(location.href);
    if (cleaned !== location.href) {
      try {
        history.replaceState(history.state, "", cleaned);
      } catch {}
    }
  }

  const onReady = () => {
    cleanAddressBar();
    syncBranding();
    syncBlockedLangCss();
    attachTabSwitchListener();
    attachLinkInteractionGuards();
    // The dock & compose modal mount outside <main>: re-sync cheaply on compose clicks & a visible-only 5s timer
    document.addEventListener(
      "click",
      (e) => {
        if (e.target?.closest?.('#sidebar-compose-post, button.x-engagement-button')) {
          setTimeout(syncTweetLabels, 120);
        }
      },
      { passive: true }
    );
    attachRefreshButton();
    syncTweetLabels();
    setInterval(() => {
      if (document.visibilityState === "hidden") return;
      if (!document.querySelector(".ct-refresh")) attachRefreshButton();
      syncTweetLabels();
      if (currentSettings.unblurMedia) revealSensitive();
    }, 5000);
    attachDomObserver();
    processSubtree(document.querySelector("main") || document.body);
    if (currentSettings.hideForYou) scheduleFollowingSwitch();
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", onReady, { once: true });
  } else {
    onReady();
  }

  // Persist seen tweets cleanly when hiding or leaving page
  window.addEventListener("pagehide", flushSeenStore);
  // "Clear seen" in another tab: drop this tab's copy too, or its next flush would restore it
  window.addEventListener("storage", (e) => {
    if (!seenSyncHooks && e.key === SEEN_STORAGE_KEY && e.newValue === null) {
      resetSeenState();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopSeenObserver();
      flushSeenStore();
    } else {
      evaluateForYouDedupe();
    }
  });

  // SPA navigation support
  const onNavigate = () => {
    fixTitle();
    cleanAddressBar();
    if (currentSettings.hideForYou) scheduleFollowingSwitch();
    setTimeout(() => {
      attachDomObserver();
      processSubtree(document.querySelector("main") || document.body);
    }, 100);
  };

  if ("navigation" in window && window.navigation?.addEventListener) {
    window.navigation.addEventListener("navigatesuccess", onNavigate);
  } else {
    window.addEventListener("popstate", onNavigate);
  }
}
