import { describe, expect, test, beforeAll } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const ROOT = join(import.meta.dir, "..");
const FIXTURE_PATH = join(import.meta.dir, "fixtures/xds-2026-12-timeline.html");
// Real x.com pages hold someone's private feed, so they are never committed.
// Save x.com/home with SingleFile and run: CT_SNAPSHOT=/path/to/page.html bun test
const SNAPSHOT_PATH = process.env.CT_SNAPSHOT || "";
const HAS_SNAPSHOT = SNAPSHOT_PATH !== "" && existsSync(SNAPSHOT_PATH);
const VERSION = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8")).version;

const fixtureHtml = readFileSync(FIXTURE_PATH, "utf8");
let doc: Document;

function makeFixtureWindow(url = "https://x.com/home", html = fixtureHtml) {
  const win = new Window({ url });
  win.document.write(html);
  return win;
}

function bindGlobals(win: Window) {
  (globalThis as any).window = win;
  (globalThis as any).document = win.document;
  (globalThis as any).location = win.location;
  (globalThis as any).history = win.history;
  (globalThis as any).localStorage = win.localStorage;
  (globalThis as any).navigator = win.navigator;
  (globalThis as any).MutationObserver = win.MutationObserver;
  (globalThis as any).Event = win.Event;
}

beforeAll(() => {
  const win = makeFixtureWindow();
  doc = win.document as unknown as Document;
});

describe("2026 XDS DOM selector precision (zero false positives)", () => {
  test("Classic Twitter Bird & Tweet button targets match cleanly", () => {
    expect(doc.querySelectorAll('a[aria-label="X"][href="/home"]').length).toBeGreaterThan(0);
    expect(doc.querySelectorAll("#sidebar-compose-post").length).toBe(1);
    expect(
      doc.querySelectorAll(
        'main form:has(textarea[aria-label="What\'s happening?"]) button[data-slot="xds-button"].bg-btn-primary'
      ).length
    ).toBe(1);
    expect(doc.querySelectorAll('[data-tab-underline="true"]').length).toBeGreaterThanOrEqual(2);
    expect(doc.querySelectorAll(".x-avatar").length).toBeGreaterThan(5);
  });

  test("Grok AI purge hits every Grok surface", () => {
    expect(doc.querySelectorAll('nav[aria-label="Primary"] a[href*="/i/grok"]').length).toBe(1);
    expect(
      doc.querySelectorAll('[data-slot="xds-dock-window"]:has([data-icon="icon-logo-grok"])').length
    ).toBe(1);
    expect(doc.querySelectorAll('article button:has([data-icon="icon-logo-grok"])').length).toBe(6);
    expect(
      doc.querySelectorAll('[data-truncated-item]:has([data-icon="icon-logo-grok"])').length
    ).toBe(1);
  });

  test("Premium & Creator Studio purge hits nav and sidebar card", () => {
    expect(
      doc.querySelectorAll('nav[aria-label="Primary"] a[href*="/i/premium_sign_up"]').length
    ).toBe(1);
    expect(
      doc.querySelectorAll('nav[aria-label="Primary"] a[data-testid="premium-signup-tab"]').length
    ).toBe(1);
    expect(
      doc.querySelectorAll('nav[aria-label="Primary"] a[href*="/i/jf/creators/studio"]').length
    ).toBe(1);
    expect(
      doc.querySelectorAll('aside section:has(a[href*="/i/premium_sign_up"])').length
    ).toBe(1);
  });

  test("Clean left nav removes bloat while keeping core 2018-2020 navigation", () => {
    expect(doc.querySelectorAll('nav[aria-label="Primary"] a[href*="/i/calls"]').length).toBe(1);
    expect(
      doc.querySelectorAll('nav[aria-label="Primary"] a[href*="/i/connect_people"]').length
    ).toBe(1);
    expect(doc.querySelectorAll('nav[aria-label="Primary"] a[href*="/i/history"]').length).toBe(1);
    expect(
      doc.querySelectorAll('nav[aria-label="Primary"] a[href*="/compose/articles"]').length
    ).toBe(1);

    expect(doc.querySelector('nav[aria-label="Primary"] a[href$="/home"]')).not.toBeNull();
    expect(doc.querySelector('nav[aria-label="Primary"] a[href$="/explore"]')).not.toBeNull();
    expect(doc.querySelector('nav[aria-label="Primary"] a[href$="/notifications"]')).not.toBeNull();
    expect(doc.querySelector('nav[aria-label="Primary"] a[href$="/i/chat"]')).not.toBeNull();
    expect(doc.querySelector('nav[aria-label="Primary"] a[aria-label="Profile"]')).not.toBeNull();
  });

  test("Promoted ads & promoted trends caught with 100% precision (2/2 ads, 0/6 organic)", async () => {
    const { isAdWrapper } = await import("../src/runtime.js");
    const allItems = [...doc.querySelectorAll("li[data-index] > div[data-href]")];
    const adItems = doc.querySelectorAll('li[data-index] > div[data-href]:has(a[href*="twclid="])');
    expect(allItems.length).toBe(9);
    expect(adItems.length).toBe(1);
    expect(adItems[0].getAttribute("data-href")).toBe("/shop/status/3003");

    const detected = allItems
      .filter((el) => isAdWrapper(el, el.getAttribute("data-href")?.split("/").pop()))
      .map((el) => el.getAttribute("data-href"));
    expect(detected).toEqual(["/shop/status/3003", "/brand/status/4004"]);

    expect(
      doc.querySelectorAll('aside li:has([data-icon="icon-promoted-square-fill"])').length
    ).toBe(1);
    expect(doc.querySelectorAll('aside li:has(a[href*="promoted_trend_click"])').length).toBe(1);
  });

  test("For You, Following, and custom pinned Lists tabs match", () => {
    expect(
      doc.querySelectorAll('button[role="tab"][data-pinned-timeline="for-you"]').length
    ).toBe(1);
    expect(
      doc.querySelectorAll('button[role="tab"][data-pinned-timeline="following"]').length
    ).toBe(1);
    expect(doc.querySelectorAll('button[role="tab"]').length).toBe(4);
  });

  test("View counts hidden while Reply, Retweet, Like, Share preserved", () => {
    expect(doc.querySelectorAll('article div:has(> a[href$="/analytics"])').length).toBe(8);
    expect(doc.querySelectorAll('article [data-engagement-action="reply"]').length).toBe(8);
    expect(doc.querySelectorAll('article [data-engagement-action="retweet"]').length).toBe(8);
    expect(doc.querySelectorAll('article [data-engagement-action="like"]').length).toBe(8);
    expect(doc.querySelectorAll('article [data-engagement-action="share"]').length).toBe(8);
  });

  test("Paid blue checkmarks distinguished from Business & Government badges", () => {
    const paid = doc.querySelectorAll(
      'span[role="button"]:has(use[href="#icon-verified-premium-color"])'
    );
    const allBadges = doc.querySelectorAll('span[role="button"]:has(use[href^="#icon-verified-"])');
    expect(paid.length).toBe(3);
    expect(allBadges.length).toBe(8);
  });

  test("Right sidebar cards targeted cleanly while keeping Search box intact", () => {
    expect(doc.querySelectorAll('aside section:has(a[href*="/i/trending/"])').length).toBe(1);
    expect(
      doc.querySelectorAll('aside section:has(a[href*="vertical=trends"])').length
    ).toBeGreaterThanOrEqual(1);
    expect(doc.querySelectorAll('aside section:has(a[href*="/i/connect_people"])').length).toBe(1);
    expect(doc.querySelectorAll('aside nav:has(a[href*="/tos"])').length).toBe(1);

    const searchForm = doc.querySelector('aside form[role="search"]');
    expect(searchForm).not.toBeNull();
    expect(searchForm?.closest("section")).toBeNull();
  });

  test("Floating dock and Zen Mode grid selectors match", () => {
    expect(doc.querySelectorAll('[data-slot="xds-dock"]').length).toBe(1);
    expect(doc.querySelectorAll("body > div > div > div:has(> main):has(> aside)").length).toBe(1);
    expect(doc.querySelectorAll("body > div > div:has(main)").length).toBe(1);
  });
});

describe("Strict Privacy Shield & Tracking URL Scrubbing", () => {
  test("cleanTrackingUrl strips trackers without breaking functional params", async () => {
    const { cleanTrackingUrl, canonicalTweetUrl, DEFAULTS } = await import("../src/config.js");

    expect(DEFAULTS.hideForYou).toBe(false);
    expect(DEFAULTS.dedupeForYou).toBe(true);
    expect(DEFAULTS.strictPrivacy).toBe(true);
    expect(DEFAULTS.unshortenTco).toBe(true);
    expect(DEFAULTS.quickCopy).toBe(true);

    // X status share link -> strips s, t, utm_*, twclid
    expect(
      cleanTrackingUrl(
        "https://x.com/sentdefender/status/2131008720398176704?s=20&t=abcXYZ123&utm_source=share&twclid=999"
      )
    ).toBe("https://x.com/sentdefender/status/2131008720398176704");

    // X search link -> preserves q, f, src while removing utm_medium
    expect(
      cleanTrackingUrl("https://x.com/search?q=godzilla&f=live&src=typed_query&utm_medium=social")
    ).toBe("https://x.com/search?q=godzilla&f=live&src=typed_query");

    // YouTube link -> strips si, preserves v and t
    expect(cleanTrackingUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&si=track123")).toBe(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s"
    );

    // External store link -> strips utm_*, fbclid, gclid
    expect(
      cleanTrackingUrl(
        "https://store.steampowered.com/app/5355540/Clean_Tides/?utm_source=x&utm_medium=paid&fbclid=xyz&gclid=123"
      )
    ).toBe("https://store.steampowered.com/app/5355540/Clean_Tides/");

    // Canonical tweet URL helper
    expect(canonicalTweetUrl("/sentdefender/status/2131008720398176704?s=46&t=foo")).toBe(
      "https://x.com/sentdefender/status/2131008720398176704"
    );
    expect(canonicalTweetUrl("https://twitter.com/user_1/status/987654321?s=20")).toBe(
      "https://x.com/user_1/status/987654321"
    );
  });

  test("DNR rules-network.json blocks telemetry thoroughly without touching core X APIs", () => {
    const rules = JSON.parse(readFileSync(join(ROOT, "src/rules-network.json"), "utf8"));
    expect(rules.length).toBeGreaterThanOrEqual(30);

    const ids = new Set(rules.map((r: any) => r.id));
    expect(ids.size).toBe(rules.length);

    const forbiddenToBlock = ["graphql", "/dm/", "keyregistry", "live_pipeline", "twimg.com", "notifications"];
    for (const rule of rules) {
      if (rule.action.type === "block") {
        const filter = String(rule.condition.urlFilter || "").toLowerCase();
        for (const safe of forbiddenToBlock) {
          if (safe === "graphql" && filter.endsWith("/1.1/graphql/ces/")) continue;
          expect(filter.includes(safe)).toBe(false);
        }
      }
    }
  });

  test("page-hook.js blocks telemetry beacons/fetch and extracts t.co + lang metadata passively", async () => {
    const { isTelemetryUrl, extractApiMetadata, installPageHooks } = await import(
      "../src/page-hook.js"
    );

    expect(isTelemetryUrl("https://x.com/i/api/1.1/jot/client_event.json")).toBe(true);
    expect(isTelemetryUrl("https://x.com/i/api/1.1/promoted_content/log.json")).toBe(true);
    expect(isTelemetryUrl("https://analytics.x.com/collect")).toBe(true);
    expect(isTelemetryUrl("https://x.com/i/api/1.1/branch/init.json")).toBe(true);
    expect(isTelemetryUrl("https://x.com/i/api/graphql/abc/HomeTimeline")).toBe(false);
    expect(isTelemetryUrl("https://x.com/i/api/1.1/dm/user_updates.json")).toBe(false);

    // Passive GraphQL metadata extraction
    const samplePayload = JSON.stringify({
      data: {
        home: {
          home_timeline_urt: {
            instructions: [
              {
                entries: [
                  {
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            rest_id: "2130950654718029938",
                            legacy: {
                              id_str: "2130950654718029938",
                              lang: "ja",
                              entities: {
                                urls: [
                                  {
                                    url: "https://t.co/0wu2jzd8zQ",
                                    expanded_url:
                                      "https://onejailbreak.com/fruitbasket-cydia-gta-vi?utm_source=x&fbclid=aaa",
                                  },
                                ],
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    });

    const meta = extractApiMetadata(samplePayload);
    expect(meta.tco["https://t.co/0wu2jzd8zQ"]).toBe(
      "https://onejailbreak.com/fruitbasket-cydia-gta-vi?utm_source=x&fbclid=aaa"
    );
    expect(meta.langs["2130950654718029938"]).toBe("ja");

    // Verify sendBeacon, fetch, and clipboard scrubbing hooks in a mock window
    let beaconHitNetwork = false;
    let fetchHitNetwork = false;
    let copiedText = "";
    const fakeWin: any = {
      location: { href: "https://x.com/foo/status/123?s=20&t=xyz", origin: "https://x.com" },
      history: {
        state: null,
        replaced: "",
        replaceState(_s: any, _t: any, url: string) {
          this.replaced = url;
        },
      },
      navigator: {
        sendBeacon() {
          beaconHitNetwork = true;
          return true;
        },
        clipboard: {
          async writeText(text: string) {
            copiedText = text;
          },
        },
      },
      Response,
      Headers,
      fetch: async () => {
        fetchHitNetwork = true;
        return new Response("{}", { status: 200 });
      },
    };

    installPageHooks(fakeWin);
    expect(fakeWin.history.replaced).toBe("https://x.com/foo/status/123");

    expect(fakeWin.navigator.sendBeacon("https://x.com/i/api/1.1/jot/client_event.json", "x")).toBe(
      true
    );
    expect(beaconHitNetwork).toBe(false);

    const res = await fakeWin.fetch("https://x.com/i/api/1.1/promoted_content/log.json");
    expect(res.status).toBe(200);
    expect(fetchHitNetwork).toBe(false);

    await fakeWin.navigator.clipboard.writeText("https://x.com/foo/status/123?s=46&t=trackme");
    expect(copiedText).toBe("https://x.com/foo/status/123");
  });

  test("Auto-refresh blocker blocks background polls while allowing initial load, cursor pagination, and tab clicks", async () => {
    const { installPageHooks, getHomeTimelineOp, filterHomeTimelinePayload } = await import(
      "../src/page-hook.js"
    );

    // Matches both x.com/i/api/graphql and api.x.com/graphql
    expect(getHomeTimelineOp("https://x.com/i/api/graphql/abc123/HomeTimeline")).toBe("HomeTimeline");
    expect(getHomeTimelineOp("https://api.x.com/graphql/xyz789/HomeLatestTimeline")).toBe(
      "HomeLatestTimeline"
    );

    let networkCalls = 0;
    let clickHandler: ((e: any) => void) | null = null;
    const fakeDoc: any = {
      readyState: "complete",
      documentElement: {
        getAttribute: (name: string) => (name === "data-ct-no-autorefresh" ? "1" : null),
      },
      querySelector: (sel: string) => (sel === "main li[data-index]" ? {} : null),
      querySelectorAll: () => [],
      addEventListener: (ev: string, fn: any) => {
        if (ev === "click") clickHandler = fn;
      },
    };
    const fakeWin: any = {
      document: fakeDoc,
      location: { href: "https://x.com/home", origin: "https://x.com" },
      Response,
      Headers,
      fetch: async () => {
        networkCalls++;
        return new Response(
          JSON.stringify({ data: { home: { home_timeline_urt: { instructions: [] } } } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
    };
    (globalThis as any).document = fakeDoc;

    installPageHooks(fakeWin);

    // 1. Initial HomeTimeline load -> ALLOWED
    await fakeWin.fetch("https://api.x.com/graphql/abc/HomeTimeline", {
      method: "POST",
      body: JSON.stringify({ variables: { count: 20 } }),
    });
    expect(networkCalls).toBe(1);

    // 2. Background auto-refresh (no cursor, no click) -> BLOCKED cleanly with 200 no-op
    const blockedRes = await fakeWin.fetch("https://api.x.com/graphql/abc/HomeTimeline", {
      method: "POST",
      body: JSON.stringify({ variables: { count: 20 } }),
    });
    expect(blockedRes.status).toBe(200);
    expect(networkCalls).toBe(1);

    // 3. Infinite scroll pagination (has cursor) -> ALLOWED
    await fakeWin.fetch("https://api.x.com/graphql/abc/HomeTimeline", {
      method: "POST",
      body: JSON.stringify({ variables: { count: 20, cursor: "DAAHCgABG..." } }),
    });
    expect(networkCalls).toBe(2);

    // 4. Explicit click on "Show 28 posts" or tab -> ALLOWED
    clickHandler?.({
      target: {
        closest: () => ({
          getAttribute: () => "tab",
          textContent: "For you",
          querySelector: () => null,
        }),
      },
    });
    await fakeWin.fetch("https://api.x.com/graphql/abc/HomeTimeline", {
      method: "POST",
      body: JSON.stringify({ variables: { count: 20 } }),
    });
    expect(networkCalls).toBe(3);

    // Verify GraphQL pre-filter removes ads, blocked langs, duplicates while preserving cursors & floor
    const makeEntry = (id: string, lang = "en", promoted = false) => ({
      entryId: promoted ? `promoted-tweet-${id}` : `tweet-${id}`,
      content: {
        itemContent: {
          ...(promoted ? { promotedMetadata: { impressionId: "x" } } : {}),
          tweet_results: { result: { rest_id: id, legacy: { id_str: id, lang } } },
        },
      },
    });
    const payload = JSON.stringify({
      data: {
        home: {
          home_timeline_urt: {
            instructions: [
              {
                type: "TimelineAddEntries",
                entries: [
                  makeEntry("1", "en", true),   // promoted ad -> stripped
                  makeEntry("2", "ar", false),  // blocked lang -> stripped
                  makeEntry("3", "en", false),  // prior seen -> rescued by floor if < 3 left
                  makeEntry("4", "en", false),  // fresh
                  makeEntry("4", "en", false),  // exact duplicate -> stripped
                  makeEntry("5", "en", false),  // fresh
                  { entryId: "cursor-bottom-1", content: { cursorType: "Bottom" } },
                ],
              },
            ],
          },
        },
      },
    });

    const filtered = filterHomeTimelinePayload(payload, "HomeTimeline", {
      hideAds: true,
      dedupeForYou: true,
      blockedLangs: new Set(["ar"]),
      priorSeen: new Set(["3"]),
      deliveredInSession: new Set(),
    });
    expect(filtered.modified).toBe(true);
    const parsed = JSON.parse(filtered.text);
    const ids = parsed.data.home.home_timeline_urt.instructions[0].entries.map((e: any) => e.entryId);
    // Promoted (1), Arabic (2), and exact dup (4) stripped; cursor preserved; prior-seen (3) rescued to hit floor of 3!
    expect(ids).toEqual(["tweet-4", "tweet-5", "tweet-3", "cursor-bottom-1"]);
  });

  test("Embedded t.co camelCase extraction, HTML redirect parser, and DNR cookie strip rule work", async () => {
    const { extractApiMetadata } = await import("../src/page-hook.js");
    const { extractRedirectFromHtml } = await import("../src/extension-background.js");

    const camelMeta = extractApiMetadata(
      JSON.stringify({
        card: {
          shortUrl: "https://t.co/AbCdEf1234",
          expandedUrl: "https://example.org/article?utm_source=x",
        },
      })
    );
    expect(camelMeta.tco["https://t.co/AbCdEf1234"]).toBe("https://example.org/article?utm_source=x");

    expect(
      extractRedirectFromHtml(
        '<html><head><META http-equiv="refresh" content="0;URL=https://onejailbreak.com/post?a=1&amp;utm_source=x"></head></html>'
      )
    ).toBe("https://onejailbreak.com/post?a=1&utm_source=x");

    const rules = JSON.parse(readFileSync(join(ROOT, "src/rules-network.json"), "utf8"));
    const tcoRule = rules.find((r: any) => r.condition?.urlFilter === "||t.co/");
    expect(tcoRule).toBeDefined();
    expect(tcoRule.action.type).toBe("modifyHeaders");
  });
});

describe("t.co Unshortening, Quick Clean Copy, For You Dedupe, and Language Filter on 2026 Fixture", () => {
  test("Unshortens inline title t.co links AND GraphQL-resolved card t.co links with tracking stripped", async () => {
    const win = makeFixtureWindow("https://x.com/home");
    bindGlobals(win);

    const { applySettings, processSubtree, ingestApiMetadata } = await import("../src/runtime.js");
    applySettings({ unshortenTco: true, strictPrivacy: true, quickCopy: true, dedupeForYou: false });
    processSubtree(win.document.querySelector("main") as unknown as Element);

    // Inline link resolved immediately from title attribute
    const inlineResolved = win.document.querySelector('a[data-ct-orig-href="https://t.co/inline01"]');
    expect(inlineResolved).not.toBeNull();
    expect(inlineResolved?.getAttribute("href")).toBe(
      "https://news.example/2026/12/08/story-one"
    );
    expect(inlineResolved?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(inlineResolved?.getAttribute("rel")).toContain("noreferrer");

    // Card links (no title in DOM) stay t.co until GraphQL tap delivers expanded_url
    const unresolvedCards = win.document.querySelectorAll('a[href="https://t.co/card0001"]');
    expect(unresolvedCards.length).toBe(2);
    ingestApiMetadata({
      tco: {
        "https://t.co/card0001":
          "https://blog.example/deep-dive?utm_source=x&fbclid=deadbeef",
      },
      langs: {},
    });

    const cardLinks = win.document.querySelectorAll('a[data-ct-orig-href="https://t.co/card0001"]');
    expect(cardLinks.length).toBe(2);
    for (const a of cardLinks) {
      expect(a.getAttribute("href")).toBe("https://blog.example/deep-dive");
    }
  });

  test("Quick Clean Copy button injects on all 8 rendered tweets and copies zero-tracking canonical URL", async () => {
    const win = makeFixtureWindow("https://x.com/home");
    let copied = "";
    Object.defineProperty(win.navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
      configurable: true,
    });
    bindGlobals(win);

    const { applySettings, processSubtree } = await import("../src/runtime.js");
    applySettings({ quickCopy: true, dedupeForYou: false });
    processSubtree(win.document.querySelector("main") as unknown as Element);

    const copyBtns = win.document.querySelectorAll(".ct-copy-btn");
    expect(copyBtns.length).toBe(8);

    // Clicking first tweet's copy button copies canonical URL without ?s/&t
    (copyBtns[0] as unknown as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 10));
    expect(copied).toBe("https://x.com/alice/status/1001");
    expect(copyBtns[0].getAttribute("data-copied")).toBe("1");
  });

  test("For You deduplication hides previously-seen & duplicate posts ONLY on For You tab", async () => {
    const win = makeFixtureWindow("https://x.com/home");
    const nowSec = Math.floor(Date.now() / 1000);
    // Simulate tweet #0 having been seen in a previous session
    win.localStorage.setItem(
      "cleantwitter_seen_foryou_v1",
      JSON.stringify([["1001", nowSec - 60]])
    );
    bindGlobals(win);

    const { applySettings, loadSeenStore, processSubtree, clearSeenForYou } = await import(
      "../src/runtime.js"
    );
    loadSeenStore();
    applySettings({ hideForYou: false, dedupeForYou: true, blockedLangs: [] });

    const forYouTab = win.document.querySelector('button[data-pinned-timeline="for-you"]');
    const followingTab = win.document.querySelector('button[data-pinned-timeline="following"]');
    const item0 = win.document.querySelector('li[data-index="0"] > div[data-href]');
    const item4 = win.document.querySelector('li[data-index="4"] > div[data-href]');

    // Fixture starts on Following tab -> must NOT hide seen tweets on Following
    processSubtree(win.document.querySelector("main") as unknown as Element);
    expect(item0?.hasAttribute("data-ct-deduped")).toBe(false);

    // Switch to For You tab -> previously-seen tweet #0 gets deduped, unseen #4 stays visible
    forYouTab?.setAttribute("aria-selected", "true");
    followingTab?.setAttribute("aria-selected", "false");
    processSubtree(win.document.querySelector("main") as unknown as Element);
    expect(item0?.getAttribute("data-ct-deduped")).toBe("1");
    expect(item4?.hasAttribute("data-ct-deduped")).toBe(false);

    // Clone item4 to simulate an in-feed duplicate in the same For You feed
    const li4 = win.document.querySelector('li[data-index="4"]')!;
    const dupLi = li4.cloneNode(true) as unknown as HTMLElement;
    dupLi.setAttribute("data-index", "99");
    li4.parentElement?.appendChild(dupLi);
    processSubtree(win.document.querySelector("main") as unknown as Element);
    expect(item4?.hasAttribute("data-ct-deduped")).toBe(false);
    expect(dupLi.querySelector(":scope > div[data-href]")?.getAttribute("data-ct-deduped")).toBe(
      "1"
    );
    dupLi.remove();

    // Switching back to Following immediately clears dedupe marks
    forYouTab?.setAttribute("aria-selected", "false");
    followingTab?.setAttribute("aria-selected", "true");
    processSubtree(win.document.querySelector("main") as unknown as Element);
    expect(item0?.hasAttribute("data-ct-deduped")).toBe(false);

    // Returning to For You + clearing seen history restores item0
    forYouTab?.setAttribute("aria-selected", "true");
    followingTab?.setAttribute("aria-selected", "false");
    processSubtree(win.document.querySelector("main") as unknown as Element);
    expect(item0?.getAttribute("data-ct-deduped")).toBe("1");

    // Marking item4 seen during THIS session must NOT wipe item4 when leaving & returning to For You (Back nav fix!)
    const { markTweetSeen } = await import("../src/runtime.js");
    markTweetSeen("5002");
    forYouTab?.setAttribute("aria-selected", "false");
    processSubtree(win.document.querySelector("main") as unknown as Element);
    forYouTab?.setAttribute("aria-selected", "true");
    processSubtree(win.document.querySelector("main") as unknown as Element);
    expect(item4?.hasAttribute("data-ct-deduped")).toBe(false);

    clearSeenForYou();
    expect(item0?.hasAttribute("data-ct-deduped")).toBe(false);
  });

  test("Language blocking catches DOM [lang], GraphQL lang, and script fallback with zero false positives", async () => {
    const win = makeFixtureWindow("https://x.com/home");
    bindGlobals(win);

    const { applySettings, buildBlockedLangCss, processSubtree, ingestApiMetadata } = await import(
      "../src/runtime.js"
    );

    const css = buildBlockedLangCss(["tr", "ja"]);
    expect(css).toContain('[data-ct-lang="ja"]');
    expect(css).not.toContain(":has("); // :has() made every in-post DOM change re-run style matching

    applySettings({ blockedLangs: ["tr", "ja"], dedupeForYou: false });
    processSubtree(win.document.querySelector("main") as unknown as Element);

    // Turkish tweet (Item 1) is stamped from its DOM div[dir="auto"][lang="tr"]
    const trMatches = win.document.querySelectorAll('li[data-index] > div[data-href][data-ct-lang="tr"]');
    expect(trMatches.length).toBe(1);
    expect(trMatches[0].getAttribute("data-href")).toBe("/shop/status/3003");

    // Auto-translated Japanese tweets (Items 5 & 6) caught by script fallback + GraphQL lang
    ingestApiMetadata({ tco: {}, langs: { "5003": "ja", "5004": "ja" } });
    const jaMatches = win.document.querySelectorAll('li[data-index] > div[data-href][data-ct-lang="ja"]');
    expect(jaMatches.length).toBe(2);

    // Ensure <button lang="en">Show more</button> on Japanese tweet (Item 6) does NOT match English selector
    const item6 = win.document.querySelector('li[data-index="6"] > div[data-href]');
    expect(item6?.querySelector('div[dir="auto"][lang="en"]')).toBeNull();
  });

  test("Branding & optional For You hide switch still work cleanly", async () => {
    const win = new Window({ url: "https://x.com/home" });
    win.document.write(`<!doctype html><html data-theme="dark"><head>
      <title>Home / X</title>
      <link rel="icon" href="https://x.com/favicon.ico">
    </head><body>
      <button role="tab" data-pinned-timeline="for-you" aria-selected="true">For you</button>
      <button role="tab" data-pinned-timeline="following" aria-selected="false">Following</button>
    </body></html>`);

    let followingClicked = false;
    win.document
      .querySelector('button[data-pinned-timeline="following"]')
      ?.addEventListener("click", () => {
        followingClicked = true;
      });

    bindGlobals(win);
    const { applySettings } = await import("../src/runtime.js");
    applySettings({ theme: "dim", classicBird: true, hideForYou: true, zenMode: true });

    expect(win.document.documentElement.getAttribute("data-ct-theme")).toBe("dim");
    expect(win.document.documentElement.getAttribute("data-ct-zen")).toBe("1");
    expect(win.document.documentElement.getAttribute("data-ct-no-foryou")).toBe("1");
    expect(win.document.title).toBe("Home / Twitter");
    expect(win.document.querySelector('link[rel~="icon"]')?.getAttribute("href")).toContain(
      "data:image/svg+xml"
    );
    expect(followingClicked).toBe(true);
  });
});

if (HAS_SNAPSHOT) {
  describe("Optional personal snapshot compatibility (CT_SNAPSHOT)", () => {
    test("core navigation, timeline items and quick copy match on live saved X page", async () => {
      const stripped = readFileSync(SNAPSHOT_PATH, "utf8")
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
      const win = makeFixtureWindow("https://x.com/home", stripped);
      bindGlobals(win);
      expect(win.document.querySelector('nav[aria-label="Primary"]')).not.toBeNull();
      expect(win.document.querySelectorAll("li[data-index] > div[data-href]").length).toBeGreaterThan(0);
      const { applySettings, processSubtree } = await import("../src/runtime.js");
      applySettings({ quickCopy: true, dedupeForYou: false });
      processSubtree(win.document.querySelector("main") as unknown as Element);
      expect(win.document.querySelectorAll(".ct-copy-btn").length).toBeGreaterThan(0);
    });
  });
}

describe("Build artifacts integrity", () => {
  test("Extension, userscript, uBlock list and ZIP outputs exist and are valid", () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, "dist/extension/manifest.json"), "utf8"));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.version).toBe(VERSION);
    expect(manifest.background.service_worker).toBe("background.js");
    expect(manifest.host_permissions).toContain("https://t.co/*");
    expect(manifest.content_scripts.length).toBe(2);
    expect(manifest.content_scripts[0].world).toBe("MAIN");
    expect(manifest.content_scripts[0].js).toContain("page-hook.js");
    expect(manifest.content_scripts[1].run_at).toBe("document_start");

    // Auto-update: manifest points at updates.xml, which offers this version's release CRX
    expect(manifest.update_url).toBe("https://raw.githubusercontent.com/zoltrons/cleantwitter/main/updates.xml");
    const updates = readFileSync(join(ROOT, "updates.xml"), "utf8");
    expect(updates).toContain(`version="${VERSION}"`);
    expect(updates).toContain(`/releases/download/v${VERSION}/cleantwitter-v${VERSION}.crx`);

    const rules = JSON.parse(readFileSync(join(ROOT, "dist/extension/rules.json"), "utf8"));
    expect(Array.isArray(rules)).toBe(true);
    expect(rules.length).toBeGreaterThanOrEqual(37);

    // Virtualizer-safe 1px collapse (no display:none on li[data-index] > div[data-href] that causes 541px gaps)
    const cleanCss = readFileSync(join(ROOT, "dist/extension/clean.css"), "utf8");
    expect(cleanCss).toContain("height: 1px !important;");

    for (const file of [
      "dist/extension/clean.css",
      "dist/extension/background.js",
      "dist/extension/page-hook.js",
      "dist/extension/content.js",
      "dist/extension/popup.html",
      "dist/extension/popup.css",
      "dist/extension/popup.js",
      "dist/extension/rules.json",
      "dist/extension/icons/icon-16.png",
      "dist/extension/icons/icon-48.png",
      "dist/extension/icons/icon-128.png",
      "userscript/cleantwitter.user.js",
      "ublock/cleantwitter-ublock.txt",
      `dist/cleantwitter-v${VERSION}.zip`,
    ]) {
      expect(existsSync(join(ROOT, file))).toBe(true);
    }

    const userscript = readFileSync(join(ROOT, "userscript/cleantwitter.user.js"), "utf8");
    expect(userscript).toContain("// ==UserScript==");
    expect(userscript).toContain(`@version      ${VERSION}`);
    expect(userscript).toContain("@grant        unsafeWindow");
    expect(userscript).toContain("@grant        GM_xmlhttpRequest");

    const ublock = readFileSync(join(ROOT, "ublock/cleantwitter-ublock.txt"), "utf8");
    expect(ublock).toContain("||x.com/i/api/1.1/jot/");
    expect(ublock).toContain("$doc,removeparam=");
    expect(ublock).toContain("height: 1px !important;");
    expect(ublock).toContain("icon-verified-premium-color");
  });
});

describe("Inline DOM fixtures (no snapshot needed)", () => {
  test("Quick copy on a status page copies the main tweet, not the quoted one", async () => {
    const win = new Window({ url: "https://x.com/a/status/1" });
    win.document.body.innerHTML = `<main><article>
      <div role="link" data-href="/b/status/2"><a href="/b/status/2">quoted</a></div>
      <a href="/a/status/1"><time>now</time></a></article></main>`;
    bindGlobals(win);
    const { getArticleCanonicalUrl } = await import("../src/runtime.js");
    expect(getArticleCanonicalUrl(win.document.querySelector("article"))).toBe("https://x.com/a/status/1");
  });

  test("Feed Who to follow module is marked, tweets are not", async () => {
    const win = new Window({ url: "https://x.com/home" });
    win.document.body.innerHTML = `<main><ul>
      <li data-index="1"><div id="wtf"><h2>Who to follow</h2><a href="/i/connect_people">Show more</a></div></li>
      <li data-index="2"><div id="post" data-href="/a/status/1"><article></article></div></li></ul></main>`;
    bindGlobals(win);
    const { processSubtree } = await import("../src/runtime.js");
    processSubtree(win.document.querySelector("main") as unknown as Element);
    expect(win.document.getElementById("wtf")!.hasAttribute("data-ct-wtf")).toBe(true);
    expect(win.document.getElementById("post")!.hasAttribute("data-ct-wtf")).toBe(false);
  });
});

test("Classic accents rename the real Post text nodes to Tweet and back, replies untouched", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = `<nav><a id="sidebar-compose-post" aria-label="Post"><span></span><span>Post</span></a></nav>
    <main><form><textarea aria-label="What's happening?"></textarea><button data-slot="xds-button" class="bg-btn-primary"><span>Post</span></button></form>
    <form id="reply"><textarea aria-label="Post your reply"></textarea><button data-slot="xds-button" class="bg-btn-primary"><span>Post</span></button></form></main>`;
  bindGlobals(win);
  const { applySettings } = await import("../src/runtime.js");
  const d = win.document;
  applySettings({ classicAccents: true, dedupeForYou: false });
  expect(d.querySelector("#sidebar-compose-post")!.textContent).toBe("Tweet");
  expect(d.querySelector("#sidebar-compose-post")!.getAttribute("aria-label")).toBe("Tweet");
  expect(d.querySelector("main form button")!.textContent).toBe("Tweet");
  expect(d.querySelector("#reply button")!.textContent).toBe("Post");
  applySettings({ classicAccents: false, dedupeForYou: false });
  expect(d.querySelector("#sidebar-compose-post")!.textContent).toBe("Post");
  expect(d.querySelector("main form button")!.textContent).toBe("Post");
});

test("Remove NSFW warnings presses X's own Show and profile Caution buttons only when enabled", async () => {
  const win = new Window({ url: "https://x.com/someone" });
  win.document.body.innerHTML = `<main>
    <div><button data-slot="xds-button" id="view">Yes, view profile</button><a href="/settings/content_you_see">Change settings</a></div>
    <div><div><div class="blur-2xl" inert></div></div><div><button data-slot="xds-button" id="show">Show</button></div></div></main>`;
  bindGlobals(win);
  const clicks: string[] = [];
  for (const id of ["view", "show"]) win.document.getElementById(id)!.addEventListener("click", () => clicks.push(id));
  const { applySettings } = await import("../src/runtime.js");
  applySettings({ unblurMedia: false, dedupeForYou: false });
  expect(clicks).toEqual([]);
  applySettings({ unblurMedia: true, dedupeForYou: false });
  applySettings({ unblurMedia: true, dedupeForYou: false });
  expect(clicks).toEqual(["view", "show"]);
});

test("Refresh button lives in X's dock and presses the selected tab on /home, Home elsewhere", async () => {
  const dock = `<div data-slot="xds-dock"><div data-slot="xds-dock-window" class="bg-modal"><button data-slot="xds-dock-launcher" class="text-primary"></button></div></div>`;
  const page = `<nav aria-label="Primary"><a href="/home" aria-label="Home" id="home"></a></nav>
    <main><button role="tab" aria-selected="false" id="following"></button><button role="tab" aria-selected="true" id="foryou"></button></main>${dock}`;
  const { attachRefreshButton } = await import("../src/runtime.js");
  for (const [url, expected] of [["https://x.com/home", "foryou"], ["https://x.com/someone", "home"]]) {
    const win = new Window({ url });
    win.document.body.innerHTML = page;
    bindGlobals(win);
    (globalThis as any).window.scrollTo = () => {};
    const clicks: string[] = [];
    for (const id of ["home", "following", "foryou"]) win.document.getElementById(id)!.addEventListener("click", (e: Event) => { e.preventDefault(); clicks.push(id); });
    attachRefreshButton();
    attachRefreshButton(); // idempotent
    const buttons = win.document.querySelectorAll('[data-slot="xds-dock"] > .ct-refresh button');
    expect(buttons.length).toBe(1);
    expect(buttons[0].className).toBe("text-primary"); // X's launcher classes
    (buttons[0] as unknown as HTMLButtonElement).click();
    expect(clicks).toEqual([expected]);
  }
});

test("Quick copy wears Share's classes and turns repost green on success, hover included", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = `<div data-href="/a/status/1"><article><div>
    <button data-engagement-action="share" class="x-engagement-button hover:text-brand text-secondary"><span class="x-engagement-pill before:bg-brand/10"></span></button></div></article></div>`;
  bindGlobals(win);
  Object.assign(globalThis, { navigator: { clipboard: { writeText: async () => {} } } });
  const { attachQuickCopy, applySettings } = await import("../src/runtime.js");
  applySettings({ quickCopy: true, dedupeForYou: false });
  attachQuickCopy(win.document.querySelector("article"));
  const btn = win.document.querySelector(".ct-copy-btn")!;
  expect(btn.className).toBe("x-engagement-button hover:text-brand text-secondary ct-copy-btn");
  (btn as unknown as HTMLButtonElement).click();
  await Bun.sleep(0);
  expect(btn.className).toBe("x-engagement-button hover:text-green-500 text-green-500 ct-copy-btn");
  expect(btn.firstElementChild!.className).toBe("x-engagement-pill before:bg-green-500/10");
});
