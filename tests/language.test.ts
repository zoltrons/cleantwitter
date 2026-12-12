import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { STORAGE_KEY } from "../src/config.js";

test("language filtering runs before the next animation frame and follows recycled rows", async () => {
  const win = new Window({ url: "https://x.com/home" });
  win.document.body.innerHTML = "<main><ul></ul></main>";
  win.localStorage.setItem(STORAGE_KEY, JSON.stringify({ blockedLangs: ["en"], classicBird: false }));
  const frames: Array<() => void> = [];
  const env = {
    window: win, document: win.document, location: win.location, localStorage: win.localStorage,
    MutationObserver: win.MutationObserver,
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, env);
  try {
    const { bootRuntime, applySettings } = await import("../src/runtime.js");
    await win.happyDOM.waitUntilComplete();
    bootRuntime();
    const list = win.document.querySelector("ul")!;
    list.innerHTML = '<li data-index="1"><div data-href="/a/status/701"><article><div dir="auto" lang="en">Hello</div></article></div></li>';
    const row = list.querySelector("div")!;
    const text = row.querySelector("[lang]")!;
    await win.happyDOM.waitUntilComplete();
    expect(frames.length).toBeGreaterThan(0);
    expect(row.getAttribute("data-ct-lang")).toBe("en");
    row.setAttribute("data-href", "/b/status/702");
    text.setAttribute("lang", "tr");
    await win.happyDOM.waitUntilComplete();
    expect(row.getAttribute("data-ct-lang")).toBe("tr");
    text.setAttribute("lang", "en");
    await win.happyDOM.waitUntilComplete();
    expect(row.getAttribute("data-ct-lang")).toBe("en");
    for (const run of frames) run();
    applySettings({ classicBird: false, blockedLangs: [] });
  } finally {
    await win.happyDOM.close();
    for (const key of Object.keys(env)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
