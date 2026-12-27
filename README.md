# CleanTwitter

A fast cleaner and privacy shield for the 2026 X (twitter.com / x.com) web app. It removes ads, blocks telemetry, strips tracking parameters, and brings back the 2018–2020 Twitter look.

It ships in three forms, all built from the same source:

| Form | Best for | What you get |
|---|---|---|
| **Browser extension** (Chrome, Helium, Brave, Edge, Firefox…) | Most people | Everything, with a settings popup |
| **Userscript** (Tampermonkey, Violentmonkey) | Browsers without extension support for MV3 | Everything, settings in the userscript menu |
| **uBlock Origin list** | People who want zero JavaScript | Network blocking, cosmetic hiding, URL cleaning |

## Install

### Extension

Download `cleantwitter-vX.Y.Z.zip` or `.crx` from the [latest release](https://github.com/zoltrons/cleantwitter/releases/latest).

- **ZIP (works everywhere):** unzip it, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the unzipped folder.
- **CRX (auto-updates):** drag the file onto `chrome://extensions` (in Helium: `helium://extensions`). The browser then checks [`updates.xml`](updates.xml) every few hours; **Update** in Developer mode checks right away. Google Chrome only accepts CRX files from the Web Store, so use the ZIP there. Other Chromium browsers may accept it, depending on their policy.

- **XPI (Firefox 128+):** open the `.xpi` link in Firefox (or drag the file onto `about:addons`) and confirm. It is signed by Mozilla, so it installs on regular Firefox.

Unpacked (ZIP) installs never auto-update. All install methods share the same extension ID, so switching keeps your settings.

### Userscript

Install a userscript manager, then open
[`userscript/cleantwitter.user.js`](https://github.com/zoltrons/cleantwitter/raw/main/userscript/cleantwitter.user.js). It updates itself from this repository.

### uBlock Origin

In uBlock Origin: **Dashboard → Filter lists → Import**, and paste:

```
https://github.com/zoltrons/cleantwitter/raw/main/ublock/cleantwitter-ublock.txt
```

## Features

### Ads

X no longer labels ads as "Promoted", so CleanTwitter finds them in two layers:

1. **Network:** ads are removed from X's GraphQL responses before the page sees them. This covers Home, replies, search, profiles and lists. An entry counts as an ad if its id contains `promoted` or it carries `promotedMetadata` / `promoted_metadata`. Pagination cursors are never touched.
2. **Page:** anything that slips through is hidden in the page. Ads are the only posts without a timestamp link to themselves. They also often carry a `twclid` click id or an "Ad from <domain>" card. Posts are only judged once fully rendered, so half-loaded posts are never hidden.

Hidden posts collapse to 1px instead of `display: none`. X's virtual list ignores zero-height rows, so `display: none` would leave large blank gaps.

### Privacy

- **Network rules** block X telemetry (`jot`, `ces`, `scribe`, `attribution`, `metrics`, `client_error`, `csp_report`, `promoted_content/log`, `branch/init`, …) and ad/analytics hosts.
- **Referer protection.** Cleaned external links use `noreferrer`. For additional protection on third-party resources loaded by X, enable **Strip third-party Referer headers** and grant access to all HTTPS sites. This permission stays on this browser. Embedded frames, twimg.com and x.ai are exempt.
- **`t.co` requests** carry no cookies and no Referer.
- **`Sec-GPC: 1` and `DNT: 1`** are added to supported page and API requests to X and Twitter.
- **Tracking parameters** (`utm_*`, `twclid`, `fbclid`, `gclid`, `ref_src`, `s`/`t` on post links, YouTube `si`, …) are stripped from the address bar, from every external link in the timeline, and from links copied with X's own **Copy link**.
- **External links** open with `noopener noreferrer` and lose their `ping` attribute.
- **In-page beacons** (`sendBeacon`, `fetch`, `XMLHttpRequest`) to telemetry endpoints are answered locally, so X never retries them.
- **Encrypted Sync (extension only, off by default)** syncs settings and seen posts using a 256-bit key and AES-256-GCM. Enable it to grant access to the built-in relay or a [self-hosted endpoint](sync-worker/README.md). The extension imports existing browser-synced settings once and saves new preferences locally. Older copies already in browser sync are left intact.

### Timeline

- **Quick copy:** a link button on every post copies `https://x.com/<user>/status/<id>` with no tracking.
- **No surprise refreshes:** background polling and tab-focus reloads no longer wipe the timeline. First load, infinite scroll, tab switches and manual refresh still work.
- **Refresh button:** a round button in X's bottom-right dock reloads the home timeline in place (it presses X's own tab or Home link), no page reload.
- **Remove NSFW warnings (off by default):** presses X's own "Yes, view profile" and "Show" buttons, so sensitive profiles open directly and blurred media is revealed and playable. Media grid tiles are unblurred too.
- **For You without repeats** keeps up to 5,000 posts for 48 hours after they stay in view for 1.5 seconds. You can return to a post in place. When a refresh pushes it down the feed, CleanTwitter hides it. If a batch has fewer than three new posts, earlier visits can supply the remaining posts. The extension keeps the full history and read times in extension storage. With deduplication enabled it shares up to 300 recent IDs with the page. The userscript keeps its history in site storage. CleanTwitter adds up to 300 recently read IDs to X's own `seenTweetIds` field in the POST body or GET query string. Turn off **Hide seen posts in For You** to stop adding IDs.
- **Language blocking:** hide posts in chosen languages (preset chips or any ISO 639-1 code). Posts are matched by X's own language tag, the API language, or the script used.
- **No video autoplay:** videos play only when you click them (autoplay was ~90% of feed traffic). Switch it off in the popup.
- **No live Spaces rings:** the avatar rings for live Spaces are polled on every page (about a third of all API calls). They are answered locally; switch **Hide Live Spaces Rings** off to get them back.
- **Smaller photos:** timeline photos and video thumbnails load as WebP, 35–43% smaller than JPEG. Originals (`name=orig`) stay JPEG because X has no WebP version of them.
- **Faster API calls:** requests go to `x.com/i/api` instead of `api.x.com`, which skips the CORS preflight (an extra round trip of about 270 ms). If X ever drops that route, CleanTwitter falls back to `api.x.com` on its own.
- **`t.co` unshortening:** where X still uses `t.co`, links are replaced with their real destination, cleaned of trackers.

### Classic look (all optional)

Dim (`#15202B`), Lights Out or native theme · Twitter Blue (`#1DA1F2`) · bird logo, favicon and "Twitter" title · "Tweet" button (X's own button, recolored and relabeled) · round avatars · system font · Grok, Premium and Creator Studio removed · view counts and paid checkmarks hidden · trends, news and footer cards hidden · "Who to follow" hidden in the sidebar and the feed · floating Grok/Chat dock hidden (the refresh button stays) · Zen mode (centered timeline, no sidebar).

Every feature can be switched on or off in the popup. Defaults live in [`src/config.js`](src/config.js).

## Development

Requires [Bun](https://bun.sh).

```bash
bun install
bun run build   # writes dist/, userscript/ and ublock/
bun test
```

Load `dist/extension/` with **Load unpacked** to try changes.

Some selector tests need a real saved x.com page. Real pages contain someone's private feed, so none is committed. Save `x.com/home` with SingleFile, then run:

```bash
CT_SNAPSHOT=/path/to/home.html bun test
```

### Layout

```
src/
  config.js                 defaults, settings keys, URL cleaning helpers
  page-hook.js              runs in the page: network filtering, telemetry blocking, auto-refresh guard
  runtime.js                runs in the content script: DOM work, ads fallback, copy button, dedupe, languages
  clean.css                 all hiding and theming, driven by <html data-ct-*> flags
  rules-network.json        declarativeNetRequest rules
  extension-*.js            extension entry points (background, content, page hook, popup)
  sync-core.js              E2EE sync crypto, fixed-size padding, and LWW/set merge
  sync-engine.js            background sync state machine and alarm scheduler
  userscript-entry.js       userscript entry point
  extension/                manifest, popup and icons (copied as-is)
sync-worker/                optional self-hostable Cloudflare Worker + D1 zero-knowledge relay
scripts/build.ts            builds every output
tests/                      bun tests and an anonymized DOM fixture
userscript/, ublock/        generated, committed so they can be installed from a raw URL
```

### Releasing

1. Bump `version` in `package.json`. It is the only place the version lives.
2. Build with a signing key to also get a CRX:
   ```bash
   CRX_KEY=~/.config/cleantwitter/cleantwitter.pem bun run build
   ```
   `CHROME_BIN` can point at any Chromium binary (default: Helium). Keep the key private and backed up. The key decides the extension ID, and losing it means users must reinstall.
   The build also rewrites `updates.xml` to offer the new CRX.
3. On macOS, run `bun scripts/sign-xpi.ts` to sign the Firefox build using the Keychain account `cleantwitter` and services `cleantwitter-amo-issuer` and `cleantwitter-amo-secret`. Alternatively, pass two files containing the AMO JWT issuer and secret. Keep them outside the repo.

   ```sh
   bun scripts/sign-xpi.ts ~/.config/cleantwitter/amo-issuer ~/.config/cleantwitter/amo-secret
   ```

   Every release needs a new version number; AMO refuses to sign the same version twice.
4. Commit, tag `vX.Y.Z`, and attach `dist/cleantwitter-vX.Y.Z.zip`, `.xpi` and `.crx` to a GitHub release. Installed CRX copies update as soon as `updates.xml` on `main` points at the uploaded file.

## License

[MIT](LICENSE)
