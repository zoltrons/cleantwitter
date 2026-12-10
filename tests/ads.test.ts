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
    processLinkElement(a);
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
