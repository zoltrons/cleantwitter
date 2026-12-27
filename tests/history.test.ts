import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { DEFAULTS, SEEN_STORAGE_KEY, STORAGE_KEY } from "../src/config.js";
import { installPageHooks } from "../src/page-hook.js";

test("extension history stays private, reports only recent IDs and flushes only new reads", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = '<main><button role="tab" data-pinned-timeline="for-you" aria-selected="true"></button>' +
    '<li data-index="0"><div data-href="/a/status/9001"></div></li></main>';
  await win.happyDOM.waitUntilComplete();
  const now = Math.floor(Date.now() / 1000);
  const entries = Array.from({ length: 5000 }, (_, i) => [String(i + 1), now - 5000 + i]);
  win.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify([["9999", now - 10000]]));
  const reports: string[][] = [];
  const pushes: any[] = [];
  let observe, change, receive;
  let sent;
  const page = {
    location: win.location, document: win.document, Response, Headers,
    addEventListener(type, fn) { if (type === "message") receive = fn; },
    fetch: async (_, init) => { sent = JSON.parse(init.body).variables; return Response.json({}); },
  };
  const request = () => page.fetch("https://x.com/i/api/graphql/a/HomeTimeline", {
    method: "POST", body: '{"variables":{"cursor":"next"}}',
  });
  const chrome = {
    storage: {
      local: { get: (_, cb) => cb({ [STORAGE_KEY]: { ...DEFAULTS, dedupeForYou: false } }) },
      onChanged: { addListener: (cb) => { change = cb; } },
    },
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(msg, cb) {
        if (msg.type === "CT_SEEN_GET_LOCAL") cb({ entries, clearedAt: now - 6000 });
        if (msg.type === "CT_SEEN_PUSH") { pushes.push(msg.entries); cb({ count: 5000 }); }
      },
    },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  const env = { document: win.document, localStorage: win.localStorage };
  Object.assign(globalThis, env);
  try {
    installPageHooks(page, { privateHistory: true });
    await request();
    expect(sent.seenTweetIds).toBeUndefined();
    win.postMessage = (data) => {
      if (data.__ct === "seen") reports.push(data.ids);
      receive({ data, source: page, origin: win.location.origin });
    };
    const timers = new Map<number, Function>();
    const globals = {
      ...env, chrome, window: win, location: win.location, MutationObserver: win.MutationObserver,
      setInterval() {}, setTimeout: (fn, delay) => { timers.set(delay, fn); }, clearTimeout() {},
      IntersectionObserver: class {
        constructor(cb) { observe = cb; }
        observe() {} unobserve() {} disconnect() {}
      },
    };
    const bundle = await Bun.file(new URL("../dist/extension/content.js", import.meta.url)).text();
    new Function(...Object.keys(globals), bundle)(...Object.values(globals));
    expect(win.localStorage.getItem(SEEN_STORAGE_KEY)).toBeNull();
    expect(reports.flat()).toEqual([]);
    change({ [STORAGE_KEY]: { newValue: DEFAULTS } }, "local");
    await request();
    expect(sent.seenTweetIds).toEqual(entries.slice(-300).map(([id]) => id));
    observe([{ target: win.document.querySelector("li > div"), isIntersecting: true, intersectionRatio: 1 }]);
    timers.get(1500)!();
    timers.get(3000)!();
    expect(pushes.length).toBe(1);
    expect(pushes[0]).toEqual([["9001", expect.any(Number)]]);
    expect(win.localStorage.getItem(SEEN_STORAGE_KEY)).toBeNull();
    change({ [STORAGE_KEY]: { newValue: { ...DEFAULTS, dedupeForYou: false } } }, "local");
    expect(reports.at(-1)).toEqual([]);
    await request();
    expect(sent.seenTweetIds).toBeUndefined();
  } finally {
    await win.happyDOM.close();
    for (const key of Object.keys(env)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("fresh install without saved local settings still publishes seen IDs to page hook", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = '<main><button role="tab" data-pinned-timeline="for-you" aria-selected="true"></button></main>';
  await win.happyDOM.waitUntilComplete();
  const now = Math.floor(Date.now() / 1000);
  const reports: string[][] = [];
  const chrome = {
    storage: {
      local: { get: (_k: any, cb: any) => cb({}) },
      sync: { get: (_k: any, cb: any) => cb({}) },
      onChanged: { addListener() {} },
    },
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(msg: any, cb: any) {
        if (msg.type === "CT_SEEN_GET_LOCAL") cb({ entries: [["42", now - 10]], clearedAt: 0 });
      },
    },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  const env = { document: win.document, localStorage: win.localStorage };
  Object.assign(globalThis, env);
  try {
    win.postMessage = (data: any) => {
      if (data.__ct === "seen") reports.push(data.ids);
    };
    const globals = {
      ...env, chrome, window: win, location: win.location, MutationObserver: win.MutationObserver,
      setInterval() {}, setTimeout() {}, clearTimeout() {},
    };
    const bundle = await Bun.file(new URL("../dist/extension/content.js", import.meta.url)).text();
    new Function(...Object.keys(globals), bundle)(...Object.values(globals));
    expect(reports.at(-1)).toEqual(["42"]);
  } finally {
    await win.happyDOM.close();
    for (const key of Object.keys(env)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
