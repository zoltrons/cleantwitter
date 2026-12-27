import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");
const DIST = join(ROOT, "dist");
const EXT = join(DIST, "extension"); // unpacked extension (load this folder in chrome://extensions)
const USR = join(ROOT, "userscript");
const UBO = join(ROOT, "ublock");
const VERSION = pkg.version; // single source of truth for every output

rmSync(EXT, { recursive: true, force: true });
mkdirSync(EXT, { recursive: true });
mkdirSync(USR, { recursive: true });
mkdirSync(UBO, { recursive: true });

// 1. Static extension files (manifest gets the package version), CSS and network rules
cpSync(join(SRC, "extension"), EXT, { recursive: true });
const manifest = await Bun.file(join(SRC, "extension", "manifest.json")).json();
await Bun.write(join(EXT, "manifest.json"), JSON.stringify({ ...manifest, version: VERSION }, null, 2) + "\n");

const rawCss = await Bun.file(join(SRC, "clean.css")).text();
// Light minify for the userscript: strip comments and whitespace, data URIs stay intact
const minifiedCss = rawCss
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\s*\n\s*/g, " ")
  .replace(/\s{2,}/g, " ")
  .replace(/\s*([{};,])\s*/g, "$1")
  .trim();
await Bun.write(join(EXT, "clean.css"), rawCss);
await Bun.write(join(EXT, "rules.json"), await Bun.file(join(SRC, "rules-network.json")).text());

// 2. Bundle the extension scripts
async function bundleScript(entrypoint: string, outfile: string, define?: Record<string, string>) {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: "browser",
    format: "iife",
    minify: true,
    define,
  });
  if (!result.success) {
    console.error("Build failed for", entrypoint, result.logs);
    process.exit(1);
  }
  const code = await result.outputs[0].text();
  await Bun.write(outfile, code);
  return code;
}

await bundleScript(
  join(SRC, "extension-background.js"),
  join(EXT, "background.js")
);
await bundleScript(
  join(SRC, "extension-page-hook.js"),
  join(EXT, "page-hook.js")
);
await bundleScript(
  join(SRC, "extension-content.js"),
  join(EXT, "content.js")
);
await bundleScript(
  join(SRC, "extension-popup.js"),
  join(EXT, "popup.js")
);

// 3. Build userscript/cleantwitter.user.js
const userscriptBody = await bundleScript(
  join(SRC, "userscript-entry.js"),
  join(DIST, ".userscript-body.js"),
  {
    __CLEANTWITTER_CSS__: JSON.stringify(minifiedCss),
  }
);

const USERSCRIPT_HEADER = `// ==UserScript==
// @name         CleanTwitter
// @namespace    https://github.com/zoltrons/cleantwitter
// @homepageURL  https://github.com/zoltrons/cleantwitter
// @supportURL   https://github.com/zoltrons/cleantwitter/issues
// @updateURL    https://github.com/zoltrons/cleantwitter/raw/main/userscript/cleantwitter.user.js
// @downloadURL  https://github.com/zoltrons/cleantwitter/raw/main/userscript/cleantwitter.user.js
// @version      ${VERSION}
// @description  X/Twitter cleaner and privacy shield: removes ads, blocks telemetry, strips tracking parameters, and restores the 2018-2020 Twitter look.
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      t.co
// ==/UserScript==

`;

await Bun.write(join(USR, "cleantwitter.user.js"), USERSCRIPT_HEADER + userscriptBody);
rmSync(join(DIST, ".userscript-body.js"), { force: true });

// 4. Generate uBlock Origin filter list (ublock/cleantwitter-ublock.txt)
const BIRD_MASK_URI =
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M23.643 4.937c-.835.37-1.732.62-2.675.733a4.67 4.67 0 0 0 2.048-2.578 9.3 9.3 0 0 1-2.958 1.13 4.66 4.66 0 0 0-7.938 4.25 13.229 13.229 0 0 1-9.602-4.868c-.4.69-.63 1.49-.63 2.342A4.66 4.66 0 0 0 3.96 9.824a4.647 4.647 0 0 1-2.11-.583v.06a4.66 4.66 0 0 0 3.737 4.568 4.692 4.692 0 0 1-2.104.08 4.661 4.661 0 0 0 4.352 3.234 9.348 9.348 0 0 1-5.786 1.995c-.376 0-.747-.022-1.112-.065a13.175 13.175 0 0 0 7.14 2.093c8.57 0 13.255-7.098 13.255-13.254 0-.2-.005-.402-.014-.602a9.47 9.47 0 0 0 2.323-2.41z'/%3E%3C/svg%3E")`;

const ublockList = `! Title: CleanTwitter
! Description: Blocks X telemetry, trackers and tracking parameters; hides ads, Grok, Premium and view counts; restores the 2018-2020 Twitter look.
! Homepage: https://github.com/zoltrons/cleantwitter
! Expires: 4 days
! Version: ${VERSION}
! License: MIT

! ============================================================================
! 1. STRICT PRIVACY — TELEMETRY, BEACONS, ATTRIBUTION & 3P TRACKER BLOCKING
!    Safe: never blocks core GraphQL, DMs/Chat, keyregistry, media, or search.
! ============================================================================
||x.com/i/api/1.1/jot/$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/jot/$xhr,ping,other,domain=x.com|twitter.com
||twitter.com/i/api/1.1/jot/$xhr,ping,other,domain=x.com|twitter.com
||api.twitter.com/1.1/jot/$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/2/jot/$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/2/jot/$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/1.1/ces/$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/ces/$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/1.1/graphql/ces/$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/graphql/ces/$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/1.1/promoted_content/log.json$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/promoted_content/log.json$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/1.1/branch/init.json$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/branch/init.json$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/1.1/onboarding/attribution$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/onboarding/attribution$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/1.1/telemetry/$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/telemetry/$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/1.1/metrics/$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/metrics/$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/1.1/client_error/$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/client_error/$xhr,ping,other,domain=x.com|twitter.com
||analytics.twitter.com^$domain=x.com|twitter.com
||analytics.x.com^$domain=x.com|twitter.com
||static.ads-twitter.com^$domain=x.com|twitter.com
||ads-twitter.com^$domain=x.com|twitter.com
||ads-api.x.com^$domain=x.com|twitter.com
||ads-api.twitter.com^$domain=x.com|twitter.com
||t.co/i/adsct$domain=x.com|twitter.com
||t.co/1/i/adsct$domain=x.com|twitter.com
||api2.branch.io^$domain=x.com|twitter.com
||google-analytics.com^$domain=x.com|twitter.com
||googletagmanager.com^$domain=x.com|twitter.com
||doubleclick.net^$domain=x.com|twitter.com
||googlesyndication.com^$domain=x.com|twitter.com
||googleadservices.com^$domain=x.com|twitter.com
||facebook.net^$domain=x.com|twitter.com
||bat.bing.com^$domain=x.com|twitter.com
||scorecardresearch.com^$domain=x.com|twitter.com
||quantserve.com^$domain=x.com|twitter.com
||sentry.io^$domain=x.com|twitter.com
||x.com/i/api/1.1/attribution/$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/attribution/$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/api/1.1/scribe$xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/scribe$xhr,ping,other,domain=x.com|twitter.com
||x.com/i/csp_report$csp_report,xhr,ping,domain=x.com|twitter.com
||x.com/i/api/1.1/csp_report$csp_report,xhr,ping,other,domain=x.com|twitter.com
||api.x.com/1.1/csp_report$csp_report,xhr,ping,other,domain=x.com|twitter.com
||ads.x.com^$domain=x.com|twitter.com
||ads.twitter.com^$domain=x.com|twitter.com

! Strip tracking query parameters cleanly on X navigations
||x.com^$doc,removeparam=/^(?:twclid|utm_[a-z]+|fbclid|gclid|ref_src|ref_url|cn|cxt)$/
||twitter.com^$doc,removeparam=/^(?:twclid|utm_[a-z]+|fbclid|gclid|ref_src|ref_url|cn|cxt)$/
||x.com/*/status/$doc,removeparam=/^(?:s|t)$/
||twitter.com/*/status/$doc,removeparam=/^(?:s|t)$/

! ============================================================================
! 2. GROK AI PURGE
! ============================================================================
x.com,twitter.com##nav[aria-label="Primary"] a[href*="/i/grok"]
x.com,twitter.com##[data-slot="xds-dock-window"]:has([data-icon="icon-logo-grok"])
x.com,twitter.com##article span:has(> button [data-icon="icon-logo-grok"])
x.com,twitter.com##article span:has(> svg[data-icon="icon-logo-grok"])
x.com,twitter.com##article button:has([data-icon="icon-logo-grok"])
x.com,twitter.com##[data-truncated-item]:has([data-icon="icon-logo-grok"])
x.com,twitter.com##aside > div > div > :has(a[href*="chat%2Fbots"], a[href*="/i/grok"])

! ============================================================================
! 3. PREMIUM, CREATOR STUDIO & LEFT NAV BLOAT
! ============================================================================
x.com,twitter.com##nav[aria-label="Primary"] a[href*="/i/premium_sign_up"]
x.com,twitter.com##nav[aria-label="Primary"] a[data-testid="premium-signup-tab"]
x.com,twitter.com##nav[aria-label="Primary"] a[href*="/i/jf/creators/studio"]
x.com,twitter.com##aside section:has(a[href*="/i/premium_sign_up"])
x.com,twitter.com##aside > div > div > :has(a[href*="/i/premium_sign_up"])
x.com,twitter.com##main [class*="callout"]:has(a[href*="/i/premium_sign_up"])
x.com,twitter.com##nav[aria-label="Primary"] a[href*="/i/calls"]
x.com,twitter.com##nav[aria-label="Primary"] a[href*="/i/connect_people"]
x.com,twitter.com##nav[aria-label="Primary"] a[href*="/compose/articles"]
x.com,twitter.com##nav[aria-label="Primary"] a[href*="/i/verified-orgs"]
x.com,twitter.com##nav[aria-label="Primary"] a[href*="/i/communitynotes"]

! ============================================================================
! 4. PROMOTED ADS & SPONSORED TRENDS (Virtualizer-safe 1px collapse — zero 540px gaps)
! ============================================================================
x.com,twitter.com##li[data-index] > div[data-href]:has(a[href*="twclid="]):style(height: 1px !important; min-height: 0 !important; max-height: 1px !important; padding: 0 !important; margin: 0 !important; border: 0 !important; overflow: hidden !important; opacity: 0 !important; pointer-events: none !important; visibility: hidden !important;)
x.com,twitter.com##li[data-index] > div[data-href]:has(a[href*="twclid="]) > *
x.com,twitter.com##li[data-index] > div[data-href]:has([data-icon="icon-promoted-square-fill"]):style(height: 1px !important; min-height: 0 !important; max-height: 1px !important; padding: 0 !important; margin: 0 !important; border: 0 !important; overflow: hidden !important; opacity: 0 !important; pointer-events: none !important; visibility: hidden !important;)
x.com,twitter.com##li[data-index] > div[data-href]:has([data-icon="icon-promoted-square-fill"]) > *
! 2026 XDS ads have no "Promoted" label; the "Ad from <domain>" card is the cosmetic tell.
! The extension/userscript also catch label-less ads with no card (no timestamp permalink).
x.com,twitter.com##li[data-index] > div[data-href]:has(div:has-text(/^Ad from /)):style(height: 1px !important; min-height: 0 !important; max-height: 1px !important; padding: 0 !important; margin: 0 !important; border: 0 !important; overflow: hidden !important; opacity: 0 !important; pointer-events: none !important; visibility: hidden !important;)
x.com,twitter.com##aside li:has([data-icon="icon-promoted-square-fill"])
x.com,twitter.com##aside li:has(a[href*="promoted_trend_click"])

! ============================================================================
! 5. TIMELINE NOISE (View Counts, Paid Blue Checks, Floating Dock)
! ============================================================================
! Optional: uncomment next line to hide "For You" tab completely
! x.com,twitter.com##button[role="tab"][data-pinned-timeline="for-you"]
x.com,twitter.com##article div:has(> a[href$="/analytics"])
x.com,twitter.com##span[role="button"]:has(use[href="#icon-verified-premium-color"])
x.com,twitter.com##svg:has(> use[href="#icon-verified-premium-color"])
x.com,twitter.com##[data-slot="xds-dock"]

! Optional: Language blocking examples (uncomment any ISO-639-1 code to block)
! x.com,twitter.com##li[data-index] > div[data-href]:has(div[dir="auto"][lang="ar" i])
! x.com,twitter.com##li[data-index] > div[data-href]:has(div[dir="auto"][lang="hi" i])
! x.com,twitter.com##li[data-index] > div[data-href]:has(div[dir="auto"][lang="ja" i])
! x.com,twitter.com##li[data-index] > div[data-href]:has(div[dir="auto"][lang="ru" i])

! ============================================================================
! 6. RIGHT SIDEBAR DISTRACTIONS (Comment out Trends line if you want Trends)
! ============================================================================
x.com,twitter.com##aside section:has(a[href*="/i/trending/"])
x.com,twitter.com##aside section:has(a[href*="vertical=trends"])
x.com,twitter.com##aside section:has(a[href*="/i/connect_people"])
x.com,twitter.com##li[data-index] > div:has(a[href*="/i/connect_people"]):style(height: 1px !important; min-height: 0 !important; max-height: 1px !important; padding: 0 !important; margin: 0 !important; border: 0 !important; overflow: hidden !important; opacity: 0 !important; pointer-events: none !important; visibility: hidden !important;)
x.com,twitter.com##li[data-index] > div:has(a[href*="/i/connect_people"]) > *
x.com,twitter.com##aside nav:has(a[href*="/tos"])

! ============================================================================
! 7. 2018-2020 CLASSIC SOUL (Dim #15202B, Twitter Blue #1DA1F2, Bird, System Font)
! ============================================================================
x.com,twitter.com##html[data-theme="dark"]:style(--x-bg-primary: #15202b !important; --x-bg-secondary: #192734 !important; --x-bg-tertiary: #22303c !important; --x-bg-modal: #15202b !important; --x-bg-inputs: #253341 !important; --x-fg-secondary: #8899a6 !important; --x-border-normal: #38444d !important; --x-border-divider: #38444d !important; --x-fg-alpha-06: #38444d !important; --x-blue-500: #1da1f2 !important; --x-blue-600: #1a91da !important; --x-fg-brand: #1da1f2 !important; --x-green-500: #17bf63 !important; --x-magenta-500: #e0245e !important; --x-btn-ghost-hover: rgba(29,161,242,0.1) !important; background-color: #15202b !important;)
x.com,twitter.com##html[data-theme="dark"] [data-theme="dark"]:style(--x-bg-primary: #15202b !important; --x-bg-secondary: #192734 !important; --x-bg-tertiary: #22303c !important; --x-bg-modal: #15202b !important; --x-bg-inputs: #253341 !important; --x-fg-secondary: #8899a6 !important; --x-border-normal: #38444d !important; --x-border-divider: #38444d !important; --x-fg-alpha-06: #38444d !important; --x-blue-500: #1da1f2 !important; --x-blue-600: #1a91da !important; --x-fg-brand: #1da1f2 !important; --x-green-500: #17bf63 !important; --x-magenta-500: #e0245e !important;)
x.com,twitter.com##html[data-theme="dark"] body:style(background-color: #15202b !important;)
x.com,twitter.com##html[data-theme="dark"] aside section:style(background-color: #192734 !important; background-image: none !important; border-color: #38444d !important;)
x.com,twitter.com##html:style(--x-font-brand: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial !important;)
x.com,twitter.com##body:style(font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif !important;)
x.com,twitter.com###sidebar-compose-post:style(background-color: #1da1f2 !important; color: #ffffff !important;)
x.com,twitter.com##form:has(textarea) button[data-slot="xds-button"].bg-btn-primary:style(background-color: #1da1f2 !important; color: #ffffff !important;)
x.com,twitter.com##form:has(textarea) button:is([data-slot="xds-button"], [data-slot="xds-menu-trigger"]):not(.bg-btn-primary):style(color: #1da1f2 !important;)
x.com,twitter.com##[data-tab-underline="true"]:style(background-color: #1da1f2 !important;)
x.com,twitter.com##nav[aria-label="Primary"] a:is([aria-current="page"], [data-status="active"]):style(color: #1da1f2 !important;)
x.com,twitter.com##nav[aria-label="Primary"] a:is([aria-current="page"], [data-status="active"]) [data-label]:style(color: #1da1f2 !important;)
x.com,twitter.com##.x-avatar:style(border-radius: 9999px !important;)
x.com,twitter.com##a[aria-label="X"][href="/home"]:style(position: relative !important; color: #1da1f2 !important;)
x.com,twitter.com##a[aria-label="X"][href="/home"] svg:style(opacity: 0 !important;)
x.com,twitter.com##a[aria-label="X"][href="/home"]::before:style(content: "" !important; position: absolute !important; inset: 0 !important; margin: auto !important; width: 30px !important; height: 30px !important; background-color: #1da1f2 !important; -webkit-mask: ${BIRD_MASK_URI} center / contain no-repeat !important; mask: ${BIRD_MASK_URI} center / contain no-repeat !important; pointer-events: none !important;)

! Optional: Uncomment the 3 lines below for Zen Mode (hide entire right sidebar & center feed)
! x.com,twitter.com##aside
! x.com,twitter.com##body > div > div > div:has(> main):has(> aside):style(grid-template-columns: minmax(0, 600px) !important; justify-content: center !important;)
! x.com,twitter.com##body > div > div:has(main):style(grid-template-columns: auto minmax(0, 600px) !important; justify-content: center !important;)
`;

await Bun.write(join(UBO, "cleantwitter-ublock.txt"), ublockList);

// 5. Package the store-ready ZIP (and a signed CRX when a key is given)
const zipPath = join(DIST, `cleantwitter-v${VERSION}.zip`);
rmSync(zipPath, { force: true });
await Bun.$`cd ${EXT} && zip -r -X -q ${zipPath} . -x ".DS_Store"`;

// Firefox XPI: same files, manifest swaps the service worker for an event page and drops Chrome-only keys.
// world: "MAIN" content scripts need Firefox 128+.
const FX = join(DIST, "extension-firefox");
const xpiPath = join(DIST, `cleantwitter-v${VERSION}.xpi`);
rmSync(FX, { recursive: true, force: true });
rmSync(xpiPath, { force: true });
cpSync(EXT, FX, { recursive: true });
const { key: _key, update_url: _updateUrl, background: _bg, minimum_chrome_version: _minChrome, ...fxBase } = manifest;
await Bun.write(
  join(FX, "manifest.json"),
  JSON.stringify(
    {
      ...fxBase,
      version: VERSION,
      background: { scripts: ["background.js"] },
      browser_specific_settings: {
        gecko: {
          id: "cleantwitter@zoltrons.github.io",
          strict_min_version: "128.0",
          data_collection_permissions: { required: ["none"] },
        },
      },
    },
    null,
    2
  ) + "\n"
);
await Bun.$`cd ${FX} && zip -r -X -q ${xpiPath} . -x ".DS_Store"`;

// Signed CRX needs a private key that must never be committed, plus any Chromium binary:
//   CRX_KEY=~/keys/cleantwitter.pem CHROME_BIN=/path/to/chromium bun run build
const crxKey = process.env.CRX_KEY;
const crxPath = join(DIST, `cleantwitter-v${VERSION}.crx`);
if (crxKey) {
  const chrome = process.env.CHROME_BIN || `${process.env.HOME}/Applications/Helium.app/Contents/MacOS/Helium`;
  const profile = join(DIST, ".pack-profile"); // throwaway profile so a running browser isn't reused
  await Bun.$`${chrome} --user-data-dir=${profile} --no-first-run --pack-extension=${EXT} --pack-extension-key=${crxKey}`.quiet();
  rmSync(profile, { recursive: true, force: true });
  cpSync(`${EXT}.crx`, crxPath);
  rmSync(`${EXT}.crx`);
}

// 6. Auto-update manifest served from the repo (manifest.update_url); points at this version's release CRX
const pubKey = Buffer.from(manifest.key, "base64");
const appId = [...new Bun.CryptoHasher("sha256").update(pubKey).digest("hex").slice(0, 32)]
  .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
  .join("");
const crxUrl = `https://github.com/zoltrons/cleantwitter/releases/download/v${VERSION}/cleantwitter-v${VERSION}.crx`;
await Bun.write(
  join(ROOT, "updates.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>
<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">
  <app appid="${appId}">
    <updatecheck codebase="${crxUrl}" version="${VERSION}" />
  </app>
</gupdate>
`
);

console.log(`Built CleanTwitter v${VERSION} (extension id ${appId}):`);
console.log(`  dist/extension/                  unpacked extension`);
console.log(`  dist/cleantwitter-v${VERSION}.zip   ${Bun.file(zipPath).size} bytes`);
console.log(`  dist/cleantwitter-v${VERSION}.xpi   ${Bun.file(xpiPath).size} bytes (Firefox)`);
if (crxKey) console.log(`  dist/cleantwitter-v${VERSION}.crx   ${Bun.file(crxPath).size} bytes`);
console.log(`  userscript/cleantwitter.user.js  ${(USERSCRIPT_HEADER + userscriptBody).length} bytes`);
console.log(`  ublock/cleantwitter-ublock.txt   ${ublockList.length} bytes`);
