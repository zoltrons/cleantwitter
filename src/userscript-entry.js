import { DEFAULTS, STORAGE_KEY, cleanTrackingUrl, normalizeBlockedLangs } from "./config.js";
import { extractRedirectFromHtml } from "./extension-background.js";
import { installPageHooks } from "./page-hook.js";
import { applySettings, bootRuntime, clearSeenForYou, getSeenCount } from "./runtime.js";

// Injected by scripts/build.ts at build time
const CLEAN_CSS = __CLEANTWITTER_CSS__;

// Inject CSS synchronously at document-start for zero FOUC
function injectStyles() {
  const style = document.createElement("style");
  style.id = "cleantwitter-style";
  style.textContent = CLEAN_CSS;
  (document.head || document.documentElement).appendChild(style);
}

injectStyles();

// Install privacy shield + passive GraphQL t.co/lang tap into the page context
installPageHooks(typeof unsafeWindow !== "undefined" ? unsafeWindow : window);

function readGMSettings() {
  try {
    if (typeof GM_getValue === "function") {
      const raw = GM_getValue(STORAGE_KEY, null);
      if (raw && typeof raw === "object") {
        return { ...DEFAULTS, ...raw, blockedLangs: normalizeBlockedLangs(raw.blockedLangs) };
      }
      if (typeof raw === "string") {
        const parsed = JSON.parse(raw);
        return { ...DEFAULTS, ...parsed, blockedLangs: normalizeBlockedLangs(parsed.blockedLangs) };
      }
    }
  } catch {}
  return { ...DEFAULTS, blockedLangs: [] };
}

function writeGMSettings(next) {
  const normalized = { ...DEFAULTS, ...next, blockedLangs: normalizeBlockedLangs(next.blockedLangs) };
  try {
    if (typeof GM_setValue === "function") {
      GM_setValue(STORAGE_KEY, normalized);
    }
  } catch {}
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {}
  applySettings(normalized);
}

function resolveTcoViaGM(url, strictPrivacy) {
  if (typeof GM_xmlhttpRequest !== "function") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      GM_xmlhttpRequest({
        method: "GET",
        url,
        anonymous: true,
        timeout: 6000,
        headers: { Referer: "" },
        onload: (res) => {
          const finalUrl = res.finalUrl && !/^https?:\/\/t\.co\//i.test(res.finalUrl)
            ? res.finalUrl
            : extractRedirectFromHtml(res.responseText || "");
          if (finalUrl && /^https?:\/\//i.test(finalUrl)) {
            resolve(strictPrivacy ? cleanTrackingUrl(finalUrl) : finalUrl);
          } else {
            resolve(null);
          }
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null),
      });
    } catch {
      resolve(null);
    }
  });
}

let current = readGMSettings();

bootRuntime(
  (cb) => cb(current),
  null,
  resolveTcoViaGM
);

// Register lightweight Tampermonkey / Violentmonkey menu toggles
if (typeof GM_registerMenuCommand === "function") {
  const THEMES = ["dim", "lights-out", "native"];
  const MENU_ITEMS = [
    ["strictPrivacy", "Strict Privacy Shield"],
    ["unshortenTco", "Replace t.co Links"],
    ["quickCopy", "Quick Clean Copy Button"],
    ["blockAutoRefresh", "Block Auto-Refresh"],
    ["noAutoplay", "No Video Autoplay"],
    ["hideSpaces", "Hide Live Spaces Rings"],
    ["webpImages", "Load Photos as WebP"],
    ["unblurMedia", "Remove NSFW Warnings"],
    ["dedupeForYou", "Prevent For You Repeats"],
    ["hideForYou", "Hide For You Tab (Following Only)"],
    ["classicBird", "Twitter Bird & Title"],
    ["classicAccents", "Twitter Blue & Tweet Button"],
    ["classicFont", "Classic System Font"],
    ["hideGrok", "Hide Grok AI"],
    ["hidePremium", "Hide Premium & Creator Studio"],
    ["hideAds", "Hide Promoted Ads"],
    ["hideViews", "Hide View Counts"],
    ["hidePaidChecks", "Hide Paid Blue Checks"],
    ["hideTrends", "Hide Trends"],
    ["zenMode", "Zen Mode (Center Feed)"],
  ];

  GM_registerMenuCommand(`Theme: ${current.theme} (click to cycle)`, () => {
    const idx = THEMES.indexOf(current.theme);
    current = { ...current, theme: THEMES[(idx + 1) % THEMES.length] };
    writeGMSettings(current);
    location.reload();
  });

  GM_registerMenuCommand(
    `Block Languages: ${current.blockedLangs.length ? current.blockedLangs.join(", ") : "None"}`,
    () => {
      const input = prompt(
        "Enter ISO language codes to block (comma-separated, e.g. ar, hi, ja, ru). Leave empty to clear:",
        current.blockedLangs.join(", ")
      );
      if (input === null) return;
      current = { ...current, blockedLangs: normalizeBlockedLangs(input) };
      writeGMSettings(current);
    }
  );

  GM_registerMenuCommand("Clear Seen For You History", () => {
    const count = getSeenCount();
    clearSeenForYou();
    alert(`Cleared ${count} remembered For You posts.`);
  });

  for (const [key, label] of MENU_ITEMS) {
    GM_registerMenuCommand(`${current[key] ? "✓" : "✗"} ${label}`, () => {
      current = { ...current, [key]: !current[key] };
      writeGMSettings(current);
      location.reload();
    });
  }
}
