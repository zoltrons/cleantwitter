import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const tweet = (id: string) => ({
  entryId: `tweet-${id}`,
  content: { itemContent: { tweet_results: { result: { rest_id: id, legacy: { lang: "en" } } } } },
});

describe("Network ad stripping (all timelines, not just Home)", () => {
  test("strips promoted entries by entryId, snake_case and camelCase metadata, inside modules", async () => {
    const { filterAdsPayload, isPromotedEntry } = await import("../src/page-hook.js");
    const payload = {
      data: {
        threaded_conversation_with_injections_v2: {
          instructions: [
            {
              type: "TimelineAddEntries",
              entries: [
                tweet("1"),
                { entryId: "promoted-tweet-2-abc", content: {} },
                {
                  entryId: "tweet-3",
                  content: { itemContent: { promotedMetadata: { advertiser_results: {} } } },
                },
                {
                  entryId: "conversationthread-4",
                  content: {
                    items: [
                      { entryId: "conversationthread-4-tweet-5", item: { itemContent: {} } },
                      { entryId: "conversationthread-4-tweet-6", item: { itemContent: { promoted_metadata: { x: 1 } } } },
                    ],
                  },
                },
                { entryId: "cursor-bottom-1", content: { cursorType: "Bottom", value: "abc" } },
                { entryId: "tweet-7", content: { itemContent: { promotedMetadata: null } } },
              ],
            },
          ],
        },
      },
    };

    const out = filterAdsPayload(JSON.stringify(payload));
    expect(out.modified).toBe(true);
    const entries = JSON.parse(out.text).data.threaded_conversation_with_injections_v2.instructions[0].entries;
    expect(entries.map((e: any) => e.entryId)).toEqual([
      "tweet-1",
      "conversationthread-4",
      "cursor-bottom-1",
      "tweet-7",
    ]);
    expect(entries[1].content.items.map((e: any) => e.entryId)).toEqual(["conversationthread-4-tweet-5"]);

    expect(isPromotedEntry(tweet("9"))).toBe(false);
    const clean = JSON.stringify({ data: { entries: [tweet("1")] } });
    expect(filterAdsPayload(clean)).toEqual({ text: clean, modified: false });
  });

  test("XHR bodies are filtered even when X's listener runs before ours", async () => {
    const { installPageHooks } = await import("../src/page-hook.js");
    const adBody = JSON.stringify({ data: { entries: [tweet("1"), { entryId: "promoted-tweet-2" }] } });

    class FakeXHR {
      readyState = 0;
      status = 0;
      responseType = "";
      listeners: Record<string, Function[]> = {};
      _body = "";
      get responseText() {
        return this._body;
      }
      get response() {
        return this._body;
      }
      open() {}
      setRequestHeader() {}
      overrideMimeType() {}
      abort() {}
      addEventListener(ev: string, fn: Function) {
        (this.listeners[ev] ||= []).push(fn);
      }
      send() {
        this._body = adBody;
        this.readyState = 4;
        this.status = 200;
        for (const fn of this.listeners.load || []) fn();
      }
    }

    const win: any = {
      document: { readyState: "complete", documentElement: { getAttribute: () => null }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
      location: { href: "https://x.com/search", origin: "https://x.com" },
      XMLHttpRequest: FakeXHR,
      addEventListener() {},
      postMessage() {},
    };
    installPageHooks(win);

    const xhr: any = new win.XMLHttpRequest();
    let seen = "";
    xhr.addEventListener("load", () => (seen = xhr.responseText)); // registered before send, like X
    xhr.open("GET", "https://x.com/i/api/graphql/abc/SearchTimeline");
    xhr.send();
    expect(JSON.parse(seen).data.entries.map((e: any) => e.entryId)).toEqual(["tweet-1"]);
  });
});

describe("DOM ad fallback (anonymized Dec 2026 XDS fixture)", () => {
  test("flags ads with and without twclid, spares organic and half-rendered posts", async () => {
    const html = readFileSync(join(import.meta.dir, "fixtures/xds-2026-12-timeline.html"), "utf8");
    const win = new Window({ url: "https://x.com/home" });
    win.document.write(html);
    Object.assign(globalThis as any, {
      window: win,
      document: win.document,
      location: win.location,
      localStorage: win.localStorage,
    });
    const { isAdWrapper, processLinkElement } = await import("../src/runtime.js");

    const wrappers = [...win.document.querySelectorAll("li[data-index] > div[data-href]")];
    expect(wrappers.length).toBe(4);
    const flagged = wrappers
      .filter((w) => isAdWrapper(w, w.getAttribute("data-href")!.split("/").pop()))
      .map((w) => w.getAttribute("data-href"));
    expect(flagged).toEqual(["/shop/status/3003", "/brand/status/4004"]);

    const a = win.document.createElement("a");
    a.setAttribute("href", "https://shop.example/p?id=5&utm_source=x&twclid=abc");
    a.setAttribute("rel", "nofollow");
    processLinkElement(a);
    expect(a.relList.contains("nofollow")).toBe(true);
    expect(a.getAttribute("href")).toBe("https://shop.example/p?id=5");
    expect(a.getAttribute("referrerpolicy")).toBe("no-referrer");
  });
});

describe("Review fixes", () => {
  test("non-GraphQL responses (e.g. streaming Grok) reach X untouched; GraphQL ads are stripped", async () => {
    const { installPageHooks } = await import("../src/page-hook.js");
    const adBody = JSON.stringify({ data: { entries: [tweet("1"), { entryId: "promoted-tweet-2" }] } });
    const sent: Response[] = [];
    const win: any = {
      document: { readyState: "complete", documentElement: { getAttribute: () => null }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
      location: { href: "https://x.com/home", origin: "https://x.com" },
      Response,
      Headers,
      fetch: async () => {
        const r = new Response(adBody, { headers: { "content-type": "application/json" } });
        sent.push(r);
        return r;
      },
      addEventListener() {},
      postMessage() {},
    };
    installPageHooks(win);

    const grok = await win.fetch("https://x.com/i/api/2/grok/add_response.json");
    expect(grok).toBe(sent[0]); // same object: not buffered or rebuilt

    const search = await win.fetch("https://x.com/i/api/graphql/abc/SearchTimeline");
    expect((await search.json()).data.entries.map((e: any) => e.entryId)).toEqual(["tweet-1"]);
  });

  test("third-party Referer strip leaves embedded players (sub_frame) alone", () => {
    const rules = JSON.parse(readFileSync(join(import.meta.dir, "../src/rules-network.json"), "utf8"));
    const strip = rules.filter(
      (r: any) =>
        r.action.type === "modifyHeaders" &&
        r.condition.excludedRequestDomains &&
        r.action.requestHeaders.some((h: any) => h.header === "referer")
    );
    expect(strip.length).toBe(1);
    expect(strip[0].condition.resourceTypes).not.toContain("sub_frame");
  });
});

test("For You restores distinct prior tweets after fresh posts and keeps cursors", async () => {
  const { filterHomeTimelinePayload } = await import("../src/page-hook.js");
  const entries = [tweet("1"), tweet("1"), tweet("2"), tweet("3"), tweet("4"), { entryId: "cursor-bottom" }];
  const raw = JSON.stringify({ data: { home: { home_timeline_urt: { instructions: [{ entries }] } } } });
  const deliveredInSession = new Set<string>();
  const result = filterHomeTimelinePayload(raw, "HomeTimeline", {
    priorSeen: new Set(["1", "3", "4"]), deliveredInSession,
  });
  const out = JSON.parse(result.text).data.home.home_timeline_urt.instructions[0].entries;
  expect(out.map((e: any) => e.entryId)).toEqual(["tweet-2", "tweet-1", "tweet-3", "cursor-bottom"]);
  expect([...deliveredInSession].sort()).toEqual(["1", "2", "3"]);
});

test("For You keeps recent deliveries bounded without losing duplicates within a batch", async () => {
  const { filterHomeTimelinePayload } = await import("../src/page-hook.js");
  const deliveredInSession = new Set(Array.from({ length: 4999 }, (_, i) => String(i)));
  const entries = [tweet("0"), tweet("4999"), tweet("5000"), tweet("0"), tweet("5000")];
  const raw = JSON.stringify({ data: { home: { home_timeline_urt: { instructions: [{ entries }] } } } });
  const { text } = filterHomeTimelinePayload(raw, "HomeTimeline", { deliveredInSession });
  expect(JSON.parse(text).data.home.home_timeline_urt.instructions[0].entries).toEqual(entries.slice(1, 3));
  expect(deliveredInSession.size).toBe(5000);
  expect(deliveredInSession.has("0")).toBe(false);
  expect(deliveredInSession.has("5000")).toBe(true);
});

test("For You requests report dwell-seen IDs in seenTweetIds without dropping X's own", async () => {
  const { addSeenTweetIds } = await import("../src/page-hook.js");
  const body = JSON.stringify({ queryId: "q", variables: { cursor: "c", seenTweetIds: ["9"] } });
  const ids = Array.from({ length: 400 }, (_, i) => String(i));
  const vars = JSON.parse(addSeenTweetIds(body, ["9", ...ids])).variables;
  expect(vars.seenTweetIds[0]).toBe("9");
  expect(vars.seenTweetIds.length).toBe(301);
  expect(vars.seenTweetIds.at(-1)).toBe("399");
  expect(vars.cursor).toBe("c");
  const encoded = JSON.stringify({ variables: JSON.stringify({ cursor: "next" }) });
  expect(JSON.parse(JSON.parse(addSeenTweetIds(encoded, ["1"])).variables)).toEqual({ cursor: "next", seenTweetIds: ["1"] });
  expect(addSeenTweetIds("not json", ids)).toBe("not json");
  expect(addSeenTweetIds(body, [])).toBe(body);
});

test("For You GET uses the latest reads, preserves the cursor and only sends IDs to X", async () => {
  const { installPageHooks, parseGraphqlVariables } = await import("../src/page-hook.js");
  const { SEEN_STORAGE_KEY } = await import("../src/config.js");
  const win = new Window({ url: "https://x.com/home" });
  Object.assign(globalThis, { document: win.document, localStorage: win.localStorage });
  const entries = [tweet("1"), tweet("2"), tweet("3"), tweet("4")];
  const urls: string[] = [];
  class FakeXHR {
    url = "";
    body = "";
    open(_method: string, url: string) { this.url = url; }
    send(body: string) { this.body = body; }
  }
  const page = {
    document: win.document, location: win.location, Response, Headers, XMLHttpRequest: FakeXHR,
    fetch: async (url: string) => {
      urls.push(url);
      return Response.json({ data: { home: { home_timeline_urt: { instructions: [{ entries }] } } } });
    },
  };
  installPageHooks(page);
  const now = Math.floor(Date.now() / 1000);
  const seen = Array.from({ length: 400 }, (_, i) => [String(2000000000000000000n + BigInt(i)), now]);
  win.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify([...seen, ["1", now], ["5", now - 172801]]));
  const params = new URLSearchParams({ variables: JSON.stringify({ cursor: "A+B=", seenTweetIds: null }), features: "ok" });
  const url = `https://x.com/i/api/graphql/abc/HomeTimeline?${params}`;
  const result = await (await page.fetch(url)).json();
  const vars = parseGraphqlVariables(urls[0]);
  expect(vars.seenTweetIds.at(-1)).toBe("1");
  expect(vars.seenTweetIds).not.toContain("5");
  expect(vars.cursor).toBe("A+B=");
  expect(new URL(urls[0]).searchParams.get("features")).toBe("ok");
  expect(urls[0].length).toBeLessThan(8192);
  expect(result.data.home.home_timeline_urt.instructions[0].entries).toEqual(entries.slice(1));
  const xhr = new FakeXHR();
  xhr.open("GET", url);
  expect(parseGraphqlVariables(xhr.url)).toEqual(vars);
  xhr.open("POST", url.split("?")[0]);
  xhr.send(JSON.stringify({ variables: { cursor: "next", seenTweetIds: ["9"] } }));
  expect(JSON.parse(xhr.body).variables.seenTweetIds).toEqual(["9", ...seen.slice(-299).map(([id]) => id), "1"]);
  const following = url.replace("HomeTimeline", "HomeLatestTimeline");
  const other = url.replace("x.com", "example.org");
  await page.fetch(following);
  await page.fetch(other);
  const relative = url.slice("https://x.com".length);
  const base = win.document.createElement("base");
  base.href = "https://example.org/";
  win.document.head.appendChild(base);
  await page.fetch(relative);
  base.remove();
  win.document.documentElement.setAttribute("data-ct-dedupe-foryou", "0");
  await page.fetch(url);
  expect(urls.slice(1)).toEqual([following, other, relative, url]);
  win.localStorage.clear();
});

test("For You keeps a read row on Back but hides it when X prepends a new batch", async () => {
  const win = new Window({ url: "https://x.com/home" });
  Object.assign(globalThis, { window: win, document: win.document, location: win.location, localStorage: win.localStorage });
  const { loadSeenStore, markTweetSeen, applySettings, processSubtree, clearSeenForYou } = await import("../src/runtime.js");
  const row = (index: number) => `<li data-index="${index}"><div data-href="/user/status/1001"></div></li>`;
  win.document.body.innerHTML = '<button role="tab" data-pinned-timeline="for-you" aria-selected="true"></button><main>' + row(0) + '</main>';
  const main = win.document.querySelector("main")!;
  loadSeenStore();
  applySettings({ dedupeForYou: true, classicBird: false });
  markTweetSeen("1001", "0");
  for (const index of [0, 28]) {
    main.innerHTML = row(index);
    processSubtree(main);
    expect(main.querySelector("div")!.hasAttribute("data-ct-deduped")).toBe(index === 28);
  }
  clearSeenForYou();
  processSubtree(main);
  expect(main.querySelector("div")!.hasAttribute("data-ct-deduped")).toBe(false);
});

test("a live sync preserves the current row only in its original position", async () => {
  const win = new Window({ url: "https://x.com/home" });
  Object.assign(globalThis, { window: win, document: win.document, location: win.location, localStorage: win.localStorage });
  const { loadSeenStore, mergeExternalSeen, applySettings, processSubtree, getSeenCount } = await import("../src/runtime.js");
  win.document.body.innerHTML = '<button role="tab" data-pinned-timeline="for-you" aria-selected="true"></button><main>' +
    [1, 2, 3, 4].map(id => `<li data-index="${id}"><div data-href="/user/status/${id}"></div></li>`).join("") + '</main>';
  loadSeenStore();
  applySettings({ dedupeForYou: true, classicBird: false });
  const first = win.document.querySelector("li")!;
  const now = Math.floor(Date.now() / 1000);
  mergeExternalSeen([["1", now]]);
  processSubtree(first);
  expect(first.querySelector("[data-ct-deduped]")).toBeNull();
  first.dataset.index = "7";
  processSubtree(first);
  expect(first.querySelector("[data-ct-deduped]")).not.toBeNull();
  mergeExternalSeen([], now);
  expect(first.querySelector("[data-ct-deduped]")).toBeNull();
  expect(getSeenCount()).toBe(0);
});

test("DOM floor never restores a second copy of a previously seen tweet", async () => {
  const win = new Window({ url: "https://x.com/home" });
  const { SEEN_STORAGE_KEY } = await import("../src/config.js");
  win.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify([["1001", Date.now() / 1000]]));
  win.document.body.innerHTML = '<button role="tab" data-pinned-timeline="for-you" aria-selected="true"></button>' +
    '<li data-index="0"><div data-href="/user/status/1001"></div></li>'.repeat(2);
  Object.assign(globalThis, { window: win, document: win.document, location: win.location, localStorage: win.localStorage });
  const { loadSeenStore, applySettings } = await import("../src/runtime.js");
  loadSeenStore();
  applySettings({ classicBird: false, blockedLangs: [] });
  expect(win.document.querySelectorAll('[data-ct-deduped="1"]').length).toBe(1);
  win.localStorage.clear();
  loadSeenStore();
});

test("failed clipboard fallback cleans up and never reports success", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = '<div data-href="/user/status/1001"><article><button data-engagement-action="share"></button></article></div>';
  Object.assign(globalThis, { document: win.document, navigator: { clipboard: { writeText: async () => { throw Error(); } } } });
  win.document.execCommand = () => { throw Error(); };
  const { attachQuickCopy } = await import("../src/runtime.js");
  attachQuickCopy(win.document.querySelector("article"));
  const button = win.document.querySelector(".ct-copy-btn")!;
  button.click();
  await Bun.sleep(0);
  expect(button.hasAttribute("data-copied")).toBe(false);
  expect(win.document.querySelector("textarea")).toBeNull();
});

test("turning off t.co expansion restores titles and respects replaced links", async () => {
  const win = new Window({ url: "https://x.com/home" });
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  win.document.body.innerHTML = '<a href="https://t.co/abc" title="https://example.org/a?utm_source=x">link</a>'.repeat(2);
  const { applySettings } = await import("../src/runtime.js");
  const settings = { classicBird: false, dedupeForYou: false, strictPrivacy: true };
  applySettings({ ...settings, unshortenTco: true });
  const [first, second] = win.document.querySelectorAll("a");
  expect(first.href).toBe("https://example.org/a");
  second.href = "https://example.org/new";
  second.title = "new";
  applySettings({ ...settings, unshortenTco: false });
  expect(first.href).toBe("https://t.co/abc");
  expect(first.title).toBe("https://example.org/a?utm_source=x");
  expect(second.href).toBe("https://example.org/new");
  expect(second.title).toBe("new");
  expect(win.document.querySelector("[data-ct-orig-href]")).toBeNull();
  applySettings({ classicBird: false });
});

test("public profile posts and nested replies filter without hiding the focused post", async () => {
  const win = new Window({ url: "https://x.com/example/status/8801" });
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  const row = (id: number) => `<div role="article" data-href="/example/status/${id}">
    <article><div dir="auto" lang="en">Hello</div><button data-engagement-action="share"></button></article>
  </div>`;
  win.document.body.innerHTML = `<main><ul><li>${row(8801)}</li><li><div>${row(8802)}</div></li><li>${row(8803)}</li></ul></main>`;
  const { applySettings } = await import("../src/runtime.js");
  applySettings({ classicBird: false, blockedLangs: ["en"] });
  const rows = [...win.document.querySelectorAll('[role="article"]')];
  expect(rows.map(row => row.getAttribute("data-ct-lang"))).toEqual([null, "en", "en"]);
  expect(win.document.querySelector("[data-ct-ad]")).toBeNull();
  applySettings({ classicBird: false, blockedLangs: [] });
});

test("metadata rejects unsafe URL schemes and credentials without poisoning later resolution", async () => {
  const win = new Window({ url: "https://x.com/home" });
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  const { ingestApiMetadata } = await import("../src/runtime.js");
  const key = "https://t.co/CTmetadata";
  win.document.body.innerHTML = `<a href="${key}">card</a>`;
  const link = win.document.querySelector("a")!;
  for (const value of ["javascript:void(0)", "data:text/plain,test", "https://user@example.org", {}, null]) {
    ingestApiMetadata({ tco: { [key]: value } });
    expect(link.href).toBe(key);
  }
  ingestApiMetadata({ tco: { [key]: "https://example.org/?id=2&utm_source=x" } });
  expect(link.href).toBe("https://example.org/?id=2");
});

test("autoplay preference is forced off while keeping X's own data-saver flag", async () => {
  const { forceAutoplayOff } = await import("../src/page-hook.js");
  const prefs = (t: string) => JSON.parse(forceAutoplayOff(t).text).data.viewer.data_saver_preferences;
  expect(prefs('{"data":{"viewer":{}}}')).toEqual({ enabled: false, video_autoplay: "Off" });
  expect(prefs('{"data":{"viewer":{"data_saver_preferences":{"enabled":true,"video_autoplay":"Always"}}}}'))
    .toEqual({ enabled: true, video_autoplay: "Off" });
  expect(forceAutoplayOff('{"errors":[]}').modified).toBe(false);
});

test("API calls move same-origin and hidden sidebar queries are recognised", async () => {
  const { sameOriginApiUrl, hiddenWidgetFlag } = await import("../src/page-hook.js");
  expect(sameOriginApiUrl("https://api.x.com/graphql/abc/HomeTimeline?x=1")).toBe("https://x.com/i/api/graphql/abc/HomeTimeline?x=1");
  expect(sameOriginApiUrl("https://api.x.com/1.1/hashflags.json")).toBe("https://x.com/i/api/1.1/hashflags.json");
  expect(sameOriginApiUrl("https://api.x.com/live_pipeline/events")).toBeNull();
  expect(sameOriginApiUrl("https://video.twimg.com/a.mp4")).toBeNull();
  expect(hiddenWidgetFlag("https://api.x.com/graphql/q/newsSidebarQuery?v=1")).toBe("hideNews");
  expect(hiddenWidgetFlag("https://api.x.com/graphql/q/grokTabEducationQuery")).toBeNull();
  expect(hiddenWidgetFlag("https://api.x.com/graphql/q/constructor")).toBeNull();
});

test("same-origin API falls back to api.x.com only when the /i/api route is gone; hidden cards never hit the network", async () => {
  const { installPageHooks } = await import("../src/page-hook.js");
  const calls: string[] = [];
  let routeGone = false;
  const flags: Record<string, string> = { "data-ct-no-news": "1", "data-ct-no-wtf": "0" };
  const doc: any = {
    readyState: "complete",
    documentElement: { getAttribute: (n: string) => flags[n] ?? null },
    querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {},
  };
  const win: any = {
    document: doc, location: { href: "https://x.com/home", origin: "https://x.com" }, Response, Headers,
    fetch: async (url: string) => {
      calls.push(url);
      if (url.startsWith("https://x.com/i/api/1.1/missing")) return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
      if (routeGone && url.startsWith("https://x.com/i/api/")) return new Response("<html>", { status: 404, headers: { "content-type": "text/html" } });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  (globalThis as any).document = doc; // flags are read from the global document
  installPageHooks(win);

  await win.fetch("https://api.x.com/graphql/q/viewerQuery", { method: "POST", body: "{}" });
  expect(calls).toEqual(["https://x.com/i/api/graphql/q/viewerQuery"]);

  // A real JSON 404 is X's answer: returned as-is, no retry, same-origin stays on
  expect((await win.fetch("https://api.x.com/1.1/missing.json")).status).toBe(404);
  await win.fetch("https://api.x.com/1.1/ok.json");
  expect(calls.slice(1)).toEqual(["https://x.com/i/api/1.1/missing.json", "https://x.com/i/api/1.1/ok.json"]);

  // Route gone (HTML 404): retried once on api.x.com, then api.x.com for the rest of the session
  routeGone = true;
  calls.length = 0;
  expect((await win.fetch("https://api.x.com/1.1/a.json")).status).toBe(200);
  await win.fetch("https://api.x.com/1.1/b.json");
  expect(calls).toEqual(["https://x.com/i/api/1.1/a.json", "https://api.x.com/1.1/a.json", "https://api.x.com/1.1/b.json"]);

  // Hidden card is answered locally; a card the user shows still goes out
  calls.length = 0;
  expect(await (await win.fetch("https://api.x.com/graphql/q/newsSidebarQuery")).json()).toEqual({ data: {} });
  await win.fetch("https://api.x.com/graphql/q/whoToFollowListQuery");
  expect(calls).toEqual(["https://api.x.com/graphql/q/whoToFollowListQuery"]);
});

test("History nav (X's Bookmarks + Likes) is never hidden", () => {
  for (const file of ["src/clean.css", "scripts/build.ts", "ublock/cleantwitter-ublock.txt"]) {
    expect(readFileSync(join(import.meta.dir, "..", file), "utf8")).not.toContain("/i/history");
  }
});

test("seen store merges reads from other tabs instead of overwriting them, newest last", async () => {
  const win = new Window({ url: "https://x.com/home" });
  Object.assign(globalThis, { window: win, document: win.document, location: win.location, localStorage: win.localStorage });
  const { SEEN_STORAGE_KEY } = await import("../src/config.js");
  const { loadSeenStore, markTweetSeen, flushSeenStore } = await import("../src/runtime.js");
  const now = Math.floor(Date.now() / 1000);
  win.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify([["1", now - 50]]));
  loadSeenStore(); // this tab opened earlier
  // another tab saves its reads after this tab loaded
  win.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify([["1", now - 50], ["2", now - 10]]));
  markTweetSeen("3");
  flushSeenStore();
  const ids = JSON.parse(win.localStorage.getItem(SEEN_STORAGE_KEY)!).map((e: any) => e[0]);
  expect(ids).toEqual(["1", "2", "3"]);
  win.localStorage.clear();
  loadSeenStore();
});

test("local reads obey the same 48-hour and 5,000-ID limits as sync", async () => {
  const win = new Window({ url: "https://x.com/home" });
  const { SEEN_STORAGE_KEY } = await import("../src/config.js");
  const { loadSeenStore, getSeenCount, getSeenEntries } = await import("../src/runtime.js");
  Object.assign(globalThis, { localStorage: win.localStorage });
  const now = Math.floor(Date.now() / 1000);
  for (const count of [4999, 5000, 5001]) {
    const data = Array.from({ length: count }, (_, i) => [String(i), now - i]);
    win.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(data));
    loadSeenStore();
    expect(getSeenCount()).toBe(Math.min(count, 5000));
    expect(getSeenEntries()[0][0]).toBe(String(Math.min(count, 5000) - 1));
  }
  win.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify([["1", now - 172800], ["2", now - 172801], ["bad", now], ["3", now]]));
  loadSeenStore();
  expect(getSeenEntries()).toEqual([["3", now]]);
  win.localStorage.clear();
  loadSeenStore();
});

test("removed rows are unobserved and recycled rows start a new dwell period", async () => {
  const win = new Window({ url: "https://x.com/home" });
  const observed = new Set<any>();
  const starts: string[] = [];
  let report: (entries: any[]) => void;
  class FakeIO {
    constructor(callback: typeof report) { report = callback; }
    observe(el: any) {
      if (!observed.has(el)) starts.push(el.dataset.href);
      observed.add(el);
    }
    unobserve(el: any) { observed.delete(el); }
    disconnect() { observed.clear(); }
  }
  Object.assign(globalThis, { window: win, document: win.document, location: win.location, localStorage: win.localStorage, IntersectionObserver: FakeIO });
  win.document.body.innerHTML = '<button role="tab" data-pinned-timeline="for-you" aria-selected="true"></button><main>' +
    '<li data-index="0"><div data-href="/u/status/11"></div></li><li data-index="1"><div data-href="/u/status/12"></div></li></main>';
  const { applySettings, processSubtree, loadSeenStore, getSeenEntries, clearSeenForYou } = await import("../src/runtime.js");
  loadSeenStore();
  applySettings({ classicBird: false, dedupeForYou: true, blockedLangs: [] });
  expect(observed.size).toBe(2);
  const [first, second] = [...observed];
  const visible = (target: any) => ({ target, isIntersecting: true, intersectionRatio: 0.5 });
  report!([visible(first), visible(second)]);
  win.document.querySelector('li[data-index="0"]')!.remove();
  processSubtree(win.document.querySelector("main"));
  expect([...observed].map((el) => el.getAttribute("data-href"))).toEqual(["/u/status/12"]);
  win.document.querySelector("div")!.setAttribute("data-href", "/u/status/13");
  processSubtree(win.document.querySelector("main"));
  expect(starts).toEqual(["/u/status/11", "/u/status/12", "/u/status/13"]);
  report!([visible(second)]);
  await new Promise(resolve => setTimeout(resolve, 1550));
  expect(getSeenEntries().map(([id]) => id)).toEqual(["13"]);
  expect(observed.size).toBe(0);
  clearSeenForYou();
  expect(observed.size).toBe(1);
  applySettings({ classicBird: false, dedupeForYou: false });
  expect(observed.size).toBe(0);
  delete (globalThis as any).IntersectionObserver;
});

test("every x.com/i/api telemetry block has its api.x.com twin", () => {
  const rules = JSON.parse(readFileSync(join(import.meta.dir, "..", "src/rules-network.json"), "utf8"));
  const filters = new Set(rules.filter((r: any) => r.action.type === "block").map((r: any) => r.condition.urlFilter));
  const missing = [...filters]
    .filter((f: any) => f?.startsWith("||x.com/i/api/"))
    .map((f: any) => f.replace("||x.com/i/api/", "||api.x.com/"))
    .filter((twin) => !filters.has(twin));
  expect(missing).toEqual([]);
});

test("clearing seen posts in another tab is not undone by this tab", async () => {
  const win = new Window({ url: "https://x.com/home" });
  Object.assign(globalThis, { window: win, document: win.document, location: win.location, localStorage: win.localStorage });
  const { SEEN_STORAGE_KEY } = await import("../src/config.js");
  Object.assign(globalThis, { MutationObserver: win.MutationObserver, history: win.history });
  const { bootRuntime, markTweetSeen, flushSeenStore, getSeenCount } = await import("../src/runtime.js");
  bootRuntime(null, null);
  markTweetSeen("7");
  flushSeenStore();
  win.localStorage.removeItem(SEEN_STORAGE_KEY); // the other tab's "Clear seen"
  win.dispatchEvent(new win.StorageEvent("storage", { key: SEEN_STORAGE_KEY, newValue: null }));
  expect(getSeenCount()).toBe(0);
  markTweetSeen("8");
  flushSeenStore();
  expect(JSON.parse(win.localStorage.getItem(SEEN_STORAGE_KEY)!).map((e: any) => e[0])).toEqual(["8"]);
  // Another tab can save new reads before the queued clear event reaches us.
  win.dispatchEvent(new win.StorageEvent("storage", { key: SEEN_STORAGE_KEY, newValue: null }));
  expect(JSON.parse(win.localStorage.getItem(SEEN_STORAGE_KEY)!).map((e: any) => e[0])).toEqual(["8"]);
  win.localStorage.clear();
});

test("photos switch to WebP except originals, which have no WebP variant", async () => {
  const { webpImageUrls } = await import("../src/page-hook.js");
  const base = "https://pbs.twimg.com/media/AbC";
  expect(webpImageUrls(`${base}?format=jpg&name=small 680w, ${base}?format=jpg&name=large 2048w`))
    .toBe(`${base}?format=webp&name=small 680w, ${base}?format=webp&name=large 2048w`);
  expect(webpImageUrls(`${base}?format=jpg&name=orig`)).toBe(`${base}?format=jpg&name=orig`);
  expect(webpImageUrls(`${base}?format=png&name=small`)).toBe(`${base}?format=png&name=small`);
  expect(webpImageUrls("https://pbs.twimg.com/profile_images/1/a.jpg")).toBe("https://pbs.twimg.com/profile_images/1/a.jpg");
});

test("Spaces polling is answered locally unless enabled, and XHR API calls go same-origin", async () => {
  const { installPageHooks } = await import("../src/page-hook.js");
  const calls: string[] = [];
  const flags: Record<string, string> = { "data-ct-no-spaces": "1" };
  const doc: any = {
    readyState: "complete",
    documentElement: { getAttribute: (n: string) => flags[n] ?? null },
    querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {},
  };
  class FakeXHR {
    opened = "";
    open(_m: string, url: string) { this.opened = url; }
    send() {} setRequestHeader() {} overrideMimeType() {} abort() {}
    get responseText() { return ""; }
    get response() { return ""; }
  }
  const win: any = {
    document: doc, location: { href: "https://x.com/home", origin: "https://x.com" }, Response, Headers, XMLHttpRequest: FakeXHR,
    fetch: async (url: string) => { calls.push(url); return new Response("{}", { headers: { "content-type": "application/json" } }); },
  };
  (globalThis as any).document = doc;
  installPageHooks(win);

  expect(await (await win.fetch("https://api.x.com/fleets/v1/avatar_content?user_ids=1")).json()).toEqual({ users: {}, refresh_delay_secs: 3600 });
  expect(calls).toEqual([]);
  flags["data-ct-no-spaces"] = "0";
  await win.fetch("https://api.x.com/fleets/v1/fleetline?only_spaces=true");
  expect(calls).toEqual(["https://x.com/i/api/fleets/v1/fleetline?only_spaces=true"]);

  const xhr = new win.XMLHttpRequest();
  xhr.open("GET", "https://api.x.com/1.1/flow/viewer.json");
  expect(xhr.opened).toBe("https://x.com/i/api/1.1/flow/viewer.json");
});

test("web-vitals beacon to viewer_context.json is dropped, other beacons pass", async () => {
  const { installPageHooks } = await import("../src/page-hook.js");
  const sent: string[] = [];
  const doc: any = { readyState: "complete", documentElement: { getAttribute: () => null }, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {} };
  const win: any = {
    document: doc, location: { href: "https://x.com/home", origin: "https://x.com" }, Response, Headers,
    navigator: { sendBeacon: (url: string) => (sent.push(url), true) },
  };
  (globalThis as any).document = doc;
  installPageHooks(win);
  expect(win.navigator.sendBeacon("https://x.com/i/api/1.1/graphql/viewer_context.json", "log=1")).toBe(true);
  win.navigator.sendBeacon("https://example.com/collect", "x");
  expect(sent).toEqual(["https://example.com/collect"]);
});

test("img and video poster load photos as WebP (both must match or each photo loads twice)", async () => {
  const { installPageHooks } = await import("../src/page-hook.js");
  const win: any = new Window({ url: "https://x.com/home" });
  Object.assign(win, { Response, Headers, fetch: async () => new Response("{}") });
  (globalThis as any).document = win.document; // flags are read from the global document
  installPageHooks(win);
  const jpg = "https://pbs.twimg.com/media/AbC?format=jpg&name=small";
  const webp = "https://pbs.twimg.com/media/AbC?format=webp&name=small";

  const img = win.document.createElement("img");
  img.setAttribute("srcset", `${jpg} 680w`);
  img.src = jpg;
  expect([img.getAttribute("srcset"), img.getAttribute("src")]).toEqual([`${webp} 680w`, webp]);

  const video = win.document.createElement("video");
  video.setAttribute("poster", jpg);
  expect(video.getAttribute("poster")).toBe(webp);
  video.setAttribute("src", jpg); // only poster is a photo on <video>
  expect(video.getAttribute("src")).toBe(jpg);

  win.document.documentElement.setAttribute("data-ct-webp", "0");
  img.setAttribute("src", jpg);
  expect(img.getAttribute("src")).toBe(jpg);
});

test("telemetry blocks 1.1/graphql/ces/p2, api.x.com/1.1/* and sentry.io locally", async () => {
  const { isTelemetryUrl } = await import("../src/page-hook.js");
  expect(isTelemetryUrl("https://x.com/i/api/1.1/graphql/ces/p2")).toBe(true);
  expect(isTelemetryUrl("https://api.x.com/1.1/graphql/ces/p2")).toBe(true);
  expect(isTelemetryUrl("https://api.x.com/1.1/ces/p2")).toBe(true);
  expect(isTelemetryUrl("https://api.x.com/1.1/metrics/record")).toBe(true);
  expect(isTelemetryUrl("https://api.x.com/1.1/branch/init.json")).toBe(true);
  expect(isTelemetryUrl("https://o30969.ingest.us.sentry.io/api/1/envelope/")).toBe(true);
  expect(isTelemetryUrl("https://x.com/i/api/graphql/abc/HomeTimeline")).toBe(false);
});

test("blocked HomeLatestTimeline auto-refresh returns home_latest_timeline_urt schema", async () => {
  const { installPageHooks } = await import("../src/page-hook.js");
  let calls = 0;
  const doc: any = {
    readyState: "complete",
    documentElement: { getAttribute: (n: string) => (n === "data-ct-no-autorefresh" ? "1" : null) },
    querySelector: (s: string) => (s === "main li[data-index]" ? {} : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const win: any = {
    document: doc,
    location: { href: "https://x.com/home", origin: "https://x.com" },
    Response,
    Headers,
    fetch: async () => {
      calls++;
      return new Response('{"data":{"home":{"home_latest_timeline_urt":{"instructions":[]}}}}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
  (globalThis as any).document = doc;
  installPageHooks(win);
  await win.fetch("https://x.com/i/api/graphql/abc/HomeLatestTimeline", { method: "POST", body: '{"variables":{}}' });
  expect(calls).toBe(1);
  const blocked = await win.fetch("https://x.com/i/api/graphql/abc/HomeLatestTimeline", { method: "POST", body: '{"variables":{}}' });
  expect(calls).toBe(1);
  expect(await blocked.json()).toEqual({ data: { home: { home_latest_timeline_urt: { instructions: [] } } } });
});

test("Quick copy on status page copies the focal tweet even when a media-linked tweet appears first", async () => {
  const win = new Window({ url: "https://x.com/gossipgirls223/status/2136971698163621969" });
  win.document.body.innerHTML = `<main><article>
    <a href="/gossipgirls223">@gossipgirls223</a>
    <a href="/Indie5051/status/2136578075118772623">Indie 505 00:10</a>
    <a href="/gossipgirls223/status/2136971698163621969">2:45 AM · Dec 27, 2026</a>
    <a href="/gossipgirls223/status/2136971698163621969/analytics">1,402 Views</a>
  </article></main>`;
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  const { getArticleCanonicalUrl } = await import("../src/runtime.js");
  expect(getArticleCanonicalUrl(win.document.querySelector("article"))).toBe(
    "https://x.com/gossipgirls223/status/2136971698163621969"
  );

  // Even when the focal tweet has ONLY a media-linked tweet and no own timestamp link yet
  win.document.body.innerHTML = `<main><article>
    <a href="/gossipgirls223">@gossipgirls223</a>
    <a href="/Indie5051/status/2136578075118772623">Indie 505 00:10</a>
  </article></main>`;
  expect(getArticleCanonicalUrl(win.document.querySelector("article"))).toBe(
    "https://x.com/gossipgirls223/status/2136971698163621969"
  );
});

test("Form-less 2026 composer is stamped with data-ct-composer and renamed to Tweet without touching Reply", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = `<main>
    <div id="home-composer">
      <div><div><textarea aria-label="What's happening?"></textarea></div></div>
      <div><button data-slot="xds-button" class="bg-btn-primary"><span>Post</span></button></div>
    </div>
    <div id="reply-composer">
      <div><textarea aria-label="Post your reply"></textarea></div>
      <button data-slot="xds-button" class="bg-btn-primary"><span>Reply</span></button>
    </div>
  </main>`;
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  const { applySettings } = await import("../src/runtime.js");
  applySettings({ classicAccents: true, classicBird: false, dedupeForYou: false });
  expect(win.document.getElementById("home-composer")!.getAttribute("data-ct-composer")).toBe("1");
  expect(win.document.getElementById("reply-composer")!.getAttribute("data-ct-composer")).toBe("1");
  expect(win.document.querySelector("#home-composer button")!.textContent).toBe("Tweet");
  expect(win.document.querySelector("#reply-composer button")!.textContent).toBe("Reply");
  applySettings({ classicAccents: false, classicBird: false, dedupeForYou: false });
  expect(win.document.querySelector("#home-composer button")!.textContent).toBe("Post");
});

test("Classic branding rewrites all hoisted <title> tags and status 'on X:' titles", async () => {
  const win = new Window({ url: "https://x.com/IlyaApologizer" });
  win.document.head.innerHTML =
    '<title>User (@u) / X</title><title>User (@u) / X</title><title>delLa on X: "hi" / X</title>';
  Object.assign(globalThis, { window: win, document: win.document, location: win.location, MutationObserver: win.MutationObserver });
  const { applySettings } = await import("../src/runtime.js");
  applySettings({ classicBird: true, dedupeForYou: false });
  const texts = [...win.document.head.querySelectorAll("title")].map((t) => t.textContent);
  expect(texts).toEqual(["User (@u) / Twitter", "User (@u) / Twitter", 'delLa on Twitter: "hi" / Twitter']);
  applySettings({ classicBird: false, dedupeForYou: false });
});

test("Language stamping ignores embedded quote card language when outer post has no lang", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = `<main><ul><li data-index="0">
    <div id="row" data-href="/a/status/999001"><article>
      <div role="link" data-href="/b/status/999002"><div dir="auto" lang="tr">Türkçe alıntı</div></div>
    </article></div>
  </li></ul></main>`;
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  const { applySettings, processSubtree } = await import("../src/runtime.js");
  applySettings({ classicBird: false, blockedLangs: ["tr"], dedupeForYou: false });
  processSubtree(win.document.querySelector("main") as unknown as Element);
  expect(win.document.getElementById("row")!.getAttribute("data-ct-lang")).toBeNull();
  applySettings({ classicBird: false, blockedLangs: [], dedupeForYou: false });
});

test("attachQuickCopy self-heals if React removes the injected button from an article", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML =
    '<div data-href="/u/status/555"><article><div><button data-engagement-action="share"></button></div></article></div>';
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  const { attachQuickCopy } = await import("../src/runtime.js");
  const article = win.document.querySelector("article")!;
  attachQuickCopy(article);
  expect(article.querySelectorAll(".ct-copy-btn").length).toBe(1);
  // Simulate React reconciling the action bar and dropping our injected button
  article.querySelector(".ct-copy-btn")!.remove();
  attachQuickCopy(article);
  expect(article.querySelectorAll(".ct-copy-btn").length).toBe(1);
});

test("toggling strictPrivacy from OFF to ON still scrubs tracking params on previously seen links", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML =
    '<main><a href="https://example.org/item?id=1&utm_source=x" referrerpolicy="no-referrer">link</a></main>';
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  const { applySettings, processLinkElement } = await import("../src/runtime.js");
  const a = win.document.querySelector("a")!;
  applySettings({ classicBird: false, strictPrivacy: false, dedupeForYou: false });
  processLinkElement(a);
  expect(a.getAttribute("href")).toBe("https://example.org/item?id=1&utm_source=x");
  applySettings({ classicBird: false, strictPrivacy: true, dedupeForYou: false });
  expect(a.getAttribute("href")).toBe("https://example.org/item?id=1");
});

test("compose dialog outside <main> gets data-ct-composer and Tweet label", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = `<div role="dialog" id="dlg">
    <div><textarea aria-label="What's happening?"></textarea></div>
    <button data-slot="xds-button" class="bg-btn-primary"><span>Post</span></button>
  </div>`;
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  const { applySettings } = await import("../src/runtime.js");
  applySettings({ classicAccents: true, classicBird: false, dedupeForYou: false });
  expect(win.document.getElementById("dlg")!.getAttribute("data-ct-composer")).toBe("1");
  expect(win.document.querySelector("#dlg button")!.textContent).toBe("Tweet");
});

test("single-pass HomeTimeline filtering emits deduped metadata to win without leaking across windows", async () => {
  const { installPageHooks } = await import("../src/page-hook.js");
  const payload = JSON.stringify({
    data: {
      home: {
        home_timeline_urt: {
          instructions: [
            {
              entries: [
                {
                  entryId: "tweet-1",
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          rest_id: "1",
                          legacy: {
                            id_str: "1",
                            lang: "ja",
                            entities: {
                              urls: [{ url: "https://t.co/SinglePass1", expanded_url: "https://example.com/ok" }],
                            },
                          },
                        },
                      },
                    },
                  },
                },
                { entryId: "promoted-tweet-2", content: {} },
              ],
            },
          ],
        },
      },
    },
  });

  const makeWin = () => {
    const msgs: any[] = [];
    const doc: any = {
      readyState: "complete",
      documentElement: { getAttribute: () => null },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    };
    const win: any = {
      document: doc,
      location: { href: "https://x.com/home", origin: "https://x.com" },
      Response,
      Headers,
      fetch: async () => new Response(payload, { status: 200, headers: { "content-type": "application/json" } }),
      postMessage: (data: any) => msgs.push(data),
    };
    (globalThis as any).document = doc;
    installPageHooks(win);
    return { win, msgs };
  };

  const first = makeWin();
  const res1 = await first.win.fetch("https://x.com/i/api/graphql/abc/HomeTimeline", {
    method: "POST",
    body: '{"variables":{"cursor":"c1"}}',
  });
  expect((await res1.json()).data.home.home_timeline_urt.instructions[0].entries.length).toBe(1);
  await Bun.sleep(0);
  expect(first.msgs.length).toBe(1);
  expect(first.msgs[0].tco["https://t.co/SinglePass1"]).toBe("https://example.com/ok");
  expect(first.msgs[0].langs["1"]).toBe("ja");

  // Second response with identical metadata on the same window does not re-emit duplicate IPC
  await first.win.fetch("https://x.com/i/api/graphql/abc/HomeTimeline", {
    method: "POST",
    body: '{"variables":{"cursor":"c2"}}',
  });
  await Bun.sleep(0);
  expect(first.msgs.length).toBe(1);

  // Separate window gets its own fresh metadata emission (no module-level Set leak)
  const second = makeWin();
  await second.win.fetch("https://x.com/i/api/graphql/abc/HomeTimeline", {
    method: "POST",
    body: '{"variables":{"cursor":"c1"}}',
  });
  await Bun.sleep(0);
  expect(second.msgs.length).toBe(1);
});

test("hidden ads and blocked-language posts never enter history or starve the For You floor", async () => {
  const win = new Window({ url: "https://x.com/home" });
  const observed = new Set<any>();
  let report: ((entries: any[]) => void) | null = null;
  class FakeIO {
    constructor(cb: (entries: any[]) => void) { report = cb; }
    observe(el: any) { observed.add(el); }
    unobserve(el: any) { observed.delete(el); }
    disconnect() { observed.clear(); }
  }
  const { SEEN_STORAGE_KEY } = await import("../src/config.js");
  const now = Math.floor(Date.now() / 1000);
  win.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify([["2004", now - 60]]));
  win.document.body.innerHTML =
    '<button role="tab" data-pinned-timeline="for-you" aria-selected="true"></button><main><ul>' +
    '<li data-index="0"><div data-href="/a/status/2001"><article><a href="/a/status/2001">1m</a><div dir="auto" lang="tr">Merhaba</div><button data-engagement-action="reply"></button></article></div></li>' +
    '<li data-index="1"><div data-href="/b/status/2002"><article><a href="/b/status/2002">2m</a><div dir="auto" lang="tr">Selam</div><button data-engagement-action="reply"></button></article></div></li>' +
    '<li data-index="2"><div data-href="/ad/status/2003"><article><div dir="auto" lang="en">Promo</div><a href="https://ad.example/?twclid=1">Ad</a><button data-engagement-action="reply"></button></article></div></li>' +
    '<li data-index="3"><div id="readable" data-href="/c/status/2004"><article><a href="/c/status/2004">3m</a><div dir="auto" lang="en">Readable</div><button data-engagement-action="reply"></button></article></div></li>' +
    '<li data-index="4"><div id="later-hidden" data-href="/d/status/2005"><article><a href="/d/status/2005">4m</a><div dir="auto" lang="en">Soon hidden</div><button data-engagement-action="reply"></button></article></div></li>' +
    "</ul></main>";
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    location: win.location,
    localStorage: win.localStorage,
    IntersectionObserver: FakeIO,
  });
  try {
    const { applySettings, loadSeenStore, getSeenEntries, clearSeenForYou } = await import("../src/runtime.js");
    loadSeenStore();
    applySettings({ classicBird: false, hideAds: true, blockedLangs: ["tr"], dedupeForYou: true });

    // Only the visible unread post (2005) is observed; 2001/2002 (blocked lang) and 2003 (ad) are excluded.
    expect([...observed].map((el) => el.getAttribute("data-href"))).toEqual(["/d/status/2005"]);
    // Floor rescues readable previously-seen post 2004 because visibleCount is 1 (< 3), not 4.
    expect(win.document.getElementById("readable")!.hasAttribute("data-ct-deduped")).toBe(false);

    // Start dwell on 2005, then hide it via ad mark before dwell finishes -> must NOT be recorded as read.
    const later = win.document.getElementById("later-hidden")!;
    report!([{ target: later, isIntersecting: true, intersectionRatio: 0.8 }]);
    later.setAttribute("data-ct-ad", "2005");
    await Bun.sleep(1550);
    expect(getSeenEntries().map(([id]) => id)).toEqual(["2004"]);

    clearSeenForYou();
    applySettings({ classicBird: false, blockedLangs: [], dedupeForYou: false });
  } finally {
    delete (globalThis as any).IntersectionObserver;
    win.localStorage.clear();
  }
});

test("provisional ad marks clear when timestamp arrives and quote twclid links are ignored", async () => {
  const win = new Window({ url: "https://x.com/home" });
  const frames: Array<() => void> = [];
  win.document.body.innerHTML = `<main><ul>
    <li data-index="0"><div id="late-ts" data-href="/alice/status/6101"><article>
      <div dir="auto" lang="en">Hello</div>
      <button data-engagement-action="reply"></button>
    </article></div></li>
    <li data-index="1"><div id="quoted-ad" data-href="/bob/status/6102"><article>
      <a href="/bob/status/6102">1m</a>
      <div role="link" data-href="/promo/status/6103">
        <a id="qlink" href="https://promo.example/deal?twclid=xyz&utm_source=x">Deal</a>
      </div>
      <button data-engagement-action="reply"></button>
    </article></div></li>
  </ul></main>`;
  const env = {
    window: win,
    document: win.document,
    location: win.location,
    localStorage: win.localStorage,
    MutationObserver: win.MutationObserver,
    history: win.history,
    requestAnimationFrame: (cb: () => void) => frames.push(cb),
  };
  const orig = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, env);
  try {
    const { bootRuntime, applySettings } = await import("../src/runtime.js");
    await win.happyDOM.waitUntilComplete();
    bootRuntime(null, null);
    applySettings({ classicBird: false, hideAds: true, strictPrivacy: true, dedupeForYou: false, blockedLangs: [] });

    const lateTs = win.document.getElementById("late-ts")!;
    const quotedAd = win.document.getElementById("quoted-ad")!;
    // Provisional mark set while timestamp is missing; quote twclid does NOT mark outer organic post
    expect(lateTs.hasAttribute("data-ct-ad")).toBe(true);
    expect(quotedAd.hasAttribute("data-ct-ad")).toBe(false);
    expect(win.document.getElementById("qlink")!.getAttribute("href")).toBe("https://promo.example/deal");

    // Timestamp arrives late -> provisional ad mark clears
    const ts = win.document.createElement("a");
    ts.setAttribute("href", "/alice/status/6101");
    ts.textContent = "1m";
    lateTs.querySelector("article")!.prepend(ts);
    await win.happyDOM.waitUntilComplete();
    while (frames.length) frames.shift()!();
    expect(lateTs.hasAttribute("data-ct-ad")).toBe(false);
  } finally {
    await win.happyDOM.close();
    for (const k of Object.keys(env)) {
      if (orig[k]) Object.defineProperty(globalThis, k, orig[k]);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});

test("t.co links never guess from visible domain text and wait for authoritative metadata", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = '<main><a id="lnk" href="https://t.co/GuessCheck1">example.org</a></main>';
  Object.assign(globalThis, { window: win, document: win.document, location: win.location });
  const { applySettings, processSubtree, ingestApiMetadata } = await import("../src/runtime.js");
  applySettings({ classicBird: false, unshortenTco: true, strictPrivacy: true, dedupeForYou: false });
  processSubtree(win.document.querySelector("main") as unknown as Element);

  const lnk = win.document.getElementById("lnk")!;
  // Must stay t.co rather than guessing https://example.org
  expect(lnk.getAttribute("href")).toBe("https://t.co/GuessCheck1");

  // Authoritative API metadata resolves to the real destination
  ingestApiMetadata({ tco: { "https://t.co/GuessCheck1": "https://example.org/story?id=55&utm_source=x" }, langs: {} });
  expect(lnk.getAttribute("href")).toBe("https://example.org/story?id=55");
});

test("reused anchor links re-strip tracking parameters and ping without looping on own edits", async () => {
  const win = new Window({ url: "https://x.com/home" });
  const frames: Array<() => void> = [];
  win.document.body.innerHTML =
    '<main><a id="reused" href="https://example.org/first?utm_source=a" ping="https://x.com/p1">First</a></main>';
  const env = {
    window: win,
    document: win.document,
    location: win.location,
    localStorage: win.localStorage,
    MutationObserver: win.MutationObserver,
    history: win.history,
    requestAnimationFrame: (cb: () => void) => frames.push(cb),
  };
  const orig = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, env);
  try {
    const { bootRuntime, applySettings } = await import("../src/runtime.js");
    await win.happyDOM.waitUntilComplete();
    bootRuntime(null, null);
    applySettings({ classicBird: false, strictPrivacy: true, unshortenTco: true, dedupeForYou: false });

    const a = win.document.getElementById("reused")!;
    expect(a.getAttribute("href")).toBe("https://example.org/first");
    expect(a.hasAttribute("ping")).toBe(false);
    await win.happyDOM.waitUntilComplete();
    frames.length = 0;

    // React recycles the anchor with a new tracked href and ping attribute
    a.setAttribute("href", "https://example.org/second?id=9&utm_source=b");
    a.setAttribute("ping", "https://x.com/p2");
    await win.happyDOM.waitUntilComplete();
    expect(frames.length).toBeGreaterThan(0);
    while (frames.length) frames.shift()!();

    expect(a.getAttribute("href")).toBe("https://example.org/second?id=9");
    expect(a.hasAttribute("ping")).toBe(false);

    // Our own cleanup must not schedule another rAF pass
    await win.happyDOM.waitUntilComplete();
    expect(frames.length).toBe(0);
  } finally {
    await win.happyDOM.close();
    for (const k of Object.keys(env)) {
      if (orig[k]) Object.defineProperty(globalThis, k, orig[k]);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});

test("auto-refresh blocker inspects cloned Request bodies and allows uninspectable bodies through", async () => {
  const { installPageHooks } = await import("../src/page-hook.js");
  const receivedBodies: string[] = [];
  const doc: any = {
    readyState: "complete",
    documentElement: { getAttribute: (n: string) => (n === "data-ct-no-autorefresh" ? "1" : null) },
    querySelector: (s: string) => (s === "main li[data-index]" ? {} : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const win: any = {
    document: doc,
    location: { href: "https://x.com/home", origin: "https://x.com" },
    Response,
    Headers,
    Request,
    fetch: async (input: any, init?: any) => {
      const text = input instanceof Request ? await input.text() : typeof init?.body === "string" ? init.body : "<stream>";
      receivedBodies.push(text);
      return new Response('{"data":{"home":{"home_timeline_urt":{"instructions":[]}}}}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
  (globalThis as any).document = doc;
  installPageHooks(win);

  const endpoint = "https://x.com/i/api/graphql/abc/HomeTimeline";
  // 1. Initial load
  await win.fetch(endpoint, { method: "POST", body: JSON.stringify({ variables: { count: 20 } }) });
  expect(receivedBodies.length).toBe(1);

  // 2. Request object WITHOUT cursor -> blocked
  const pollReq = new Request(endpoint, {
    method: "POST",
    body: JSON.stringify({ variables: { count: 20 } }),
  });
  const blocked = await win.fetch(pollReq);
  expect(blocked.status).toBe(200);
  expect(receivedBodies.length).toBe(1);

  // 3. Request object WITH cursor -> allowed AND original Request body remains unconsumed
  const pagePayload = JSON.stringify({ variables: { count: 20, cursor: "DAAHCgABG..." } });
  const pageReq = new Request(endpoint, { method: "POST", body: pagePayload });
  await win.fetch(pageReq);
  expect(receivedBodies.length).toBe(2);
  expect(receivedBodies[1]).toBe(pagePayload);

  // 4. Uninspectable ReadableStream body -> allowed through unchanged
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(pagePayload));
      controller.close();
    },
  });
  await win.fetch(endpoint, { method: "POST", body: stream });
  expect(receivedBodies.length).toBe(3);

  // 5. Request whose clone() throws -> allowed through unchanged
  const uncloneable: any = {
    url: endpoint,
    method: "POST",
    body: stream,
    clone() {
      throw new TypeError("Body is unusable");
    },
  };
  await win.fetch(uncloneable);
  expect(receivedBodies.length).toBe(4);
});
