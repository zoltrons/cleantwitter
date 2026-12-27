import { describe, expect, test } from "bun:test";
import { DEFAULT_SYNC_ENDPOINT, DEFAULTS } from "../src/config.js";
import {
  MAX_SEEN_IDS,
  SEEN_TTL_SEC,
  SYNC_BUCKET_SMALL,
  SYNC_HEADER_BYTES,
  SYNC_TAG_BYTES,
  assertNoRollback,
  decryptSyncState,
  deriveSyncCredentials,
  encryptSyncState,
  fromLwwSettings,
  generateSyncKey,
  mergeSyncStates,
  parseSetupInput,
  toLwwSettings,
} from "../src/sync-core.js";
import worker from "../sync-worker/src/index.js";

describe("sync-core crypto & padding", () => {
  test("parseSetupInput defaults to embedded endpoint, splits endpoint#key from either field, validates scheme", () => {
    const key = generateSyncKey();

    // Empty endpoint falls back to built-in zero-knowledge relay
    const def = parseSetupInput("", key);
    expect(def.endpoint).toBe(DEFAULT_SYNC_ENDPOINT);
    expect(def.isCustomEndpoint).toBe(false);
    expect(def.key).toBe(key);

    // Pasting custom endpoint#key into endpoint OR key field splits cleanly
    const fromEndpoint = parseSetupInput(`https://sync.example.workers.dev/#${key}`);
    expect(fromEndpoint.endpoint).toBe("https://sync.example.workers.dev");
    expect(fromEndpoint.isCustomEndpoint).toBe(true);
    expect(fromEndpoint.key).toBe(key);

    const fromKey = parseSetupInput("", `https://custom.example.com/sync#${key}`);
    expect(fromKey.endpoint).toBe("https://custom.example.com/sync");
    expect(fromKey.isCustomEndpoint).toBe(true);
    expect(fromKey.key).toBe(key);

    const local = parseSetupInput("http://127.0.0.1:8787/", key);
    expect(local.endpoint).toBe("http://127.0.0.1:8787");

    expect(() => parseSetupInput("http://example.com", key)).toThrow();
    expect(() => parseSetupInput("https://sync.example.com", "too-short")).toThrow();
  });

  test("anti-rollback rejects older server revisions while allowing forward progress", async () => {
    const creds = await deriveSyncCredentials(generateSyncKey());
    const wire = await encryptSyncState(
      { v: 1, rev: 7, settings: toLwwSettings(DEFAULTS, {}, 0), seen: [], seenClearedAt: 0 },
      creds
    );
    const decoded = await decryptSyncState(wire, creds);
    expect(decoded.rev).toBe(7);

    expect(() => assertNoRollback(7, 7)).not.toThrow();
    expect(() => assertNoRollback(8, 7)).not.toThrow();
    expect(() => assertNoRollback(3, 0)).not.toThrow(); // fresh browser
    expect(() => assertNoRollback(6, 7)).toThrow(/rollback/i);
  });

  test("0 seen tweets and 5,000 realistic seen tweets produce identical 65,568-byte ciphertext", async () => {
    const key = generateSyncKey();
    const creds = await deriveSyncCredentials(key);
    expect(creds.slotId).toMatch(/^[0-9a-f]{32}$/);
    expect(creds.authToken.length).toBeGreaterThanOrEqual(43);

    const emptyState = {
      v: 1,
      settings: toLwwSettings(DEFAULTS, {}, 0),
      seen: [],
      seenClearedAt: 0,
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const baseSnowflake = 1892345678901234567n;
    const fullSeen: Array<[string, number]> = [];
    for (let i = 0; i < MAX_SEEN_IDS; i++) {
      // Realistic 48h Twitter snowflakes: high bits share timestamp epoch, lower bits vary
      const id = baseSnowflake + BigInt(i * 137000 + (i % 97) * 4096);
      fullSeen.push([id.toString(), nowSec - (MAX_SEEN_IDS - i)]);
    }
    const fullState = {
      v: 1,
      settings: toLwwSettings({ ...DEFAULTS, theme: "lights-out", blockedLangs: ["ar", "hi", "ja"] }, {}, nowSec * 1000),
      seen: fullSeen,
      seenClearedAt: nowSec - 100000,
    };

    const expectedWireBytes = SYNC_BUCKET_SMALL + SYNC_HEADER_BYTES + SYNC_TAG_BYTES;
    const wireEmpty = await encryptSyncState(emptyState, creds);
    const wireFull = await encryptSyncState(fullState, creds);
    const wireFull2 = await encryptSyncState(fullState, creds);

    expect(wireEmpty.byteLength).toBe(expectedWireBytes);
    expect(wireFull.byteLength).toBe(expectedWireBytes);
    // Fresh IV + random padding => distinct ciphertexts every time
    expect(Buffer.from(wireFull).equals(Buffer.from(wireFull2))).toBe(false);

    const decoded = await decryptSyncState(wireFull, creds);
    expect(decoded.seen.length).toBe(MAX_SEEN_IDS);
    expect(decoded.seen[0]).toEqual(fullSeen[0]);
    expect(decoded.seen[MAX_SEEN_IDS - 1]).toEqual(fullSeen[MAX_SEEN_IDS - 1]);
    expect(decoded.seenClearedAt).toBe(fullState.seenClearedAt);
    expect(fromLwwSettings(decoded.settings).settings.theme).toBe("lights-out");
    expect(fromLwwSettings(decoded.settings).settings.blockedLangs).toEqual(["ar", "hi", "ja"]);
  });

  test("tampering or wrong key fails AES-GCM authentication", async () => {
    const credsA = await deriveSyncCredentials(generateSyncKey());
    const credsB = await deriveSyncCredentials(generateSyncKey());
    const wire = await encryptSyncState(
      { v: 1, settings: toLwwSettings(DEFAULTS, {}, 0), seen: [["1234567890", 1700000000]], seenClearedAt: 0 },
      credsA
    );

    await expect(decryptSyncState(wire, credsB)).rejects.toThrow();

    const tampered = new Uint8Array(wire);
    tampered[tampered.length - 1] ^= 0xff;
    await expect(decryptSyncState(tampered, credsA)).rejects.toThrow();
  });
});

describe("sync-core conflict-free merge", () => {
  test("per-key LWW preserves independent edits from two browsers", () => {
    const nowSec = 1_800_000_000;
    const local = {
      v: 1,
      settings: toLwwSettings({ ...DEFAULTS, theme: "lights-out" }, { theme: 2000 }, 0),
      seen: [["1001", nowSec - 60], ["1002", nowSec - 30]],
      seenClearedAt: 0,
    };
    const remote = {
      v: 1,
      settings: toLwwSettings({ ...DEFAULTS, blockedLangs: ["ar", "ru"], zenMode: true }, { blockedLangs: 1500, zenMode: 1800 }, 0),
      seen: [["1002", nowSec - 10], ["1003", nowSec - 5], ["999", nowSec - SEEN_TTL_SEC - 10]],
      seenClearedAt: 0,
    };

    const { merged, localChanged, remoteChanged } = mergeSyncStates(local, remote, nowSec);
    expect(localChanged).toBe(true);
    expect(remoteChanged).toBe(true);

    const flat = fromLwwSettings(merged.settings).settings;
    expect(flat.theme).toBe("lights-out");
    expect(flat.blockedLangs).toEqual(["ar", "ru"]);
    expect(flat.zenMode).toBe(true);

    // Union of seen, max timestamp for 1002, expired 999 pruned
    expect(merged.seen).toEqual([
      ["1001", nowSec - 60],
      ["1002", nowSec - 10],
      ["1003", nowSec - 5],
    ]);
  });

  test("seenClearedAt tombstone drops older tweets across devices but keeps newer ones", () => {
    const nowSec = 1_800_000_000;
    const local = {
      v: 1,
      settings: toLwwSettings(DEFAULTS, {}, 0),
      seen: [["2001", nowSec - 500], ["2002", nowSec - 10]],
      seenClearedAt: 0,
    };
    const remote = {
      v: 1,
      settings: toLwwSettings(DEFAULTS, {}, 0),
      seen: [],
      seenClearedAt: nowSec - 100,
    };

    const { merged } = mergeSyncStates(local, remote, nowSec);
    expect(merged.seenClearedAt).toBe(nowSec - 100);
    expect(merged.seen).toEqual([["2002", nowSec - 10]]);
  });
});

describe("sync-worker D1 blind blob API", () => {
  function createMockD1() {
    const rows = new Map<string, { slot: string; auth_hash: string; etag: string; body: Uint8Array }>();
    return {
      prepare(sql: string) {
        return {
          bind(...params: any[]) {
            return {
              async first() {
                if (sql.startsWith("SELECT COUNT(*)")) return { n: rows.size };
                if (sql.includes("FROM blobs WHERE slot = ?")) {
                  const row = rows.get(params[0]);
                  if (!row) return null;
                  return { ...row, body: Array.from(row.body) }; // mimic D1 number[] BLOB output
                }
                return null;
              },
              async run() {
                if (sql.startsWith("INSERT INTO blobs")) {
                  const [slot, auth_hash, etag, body, maxSlots] = params;
                  if (typeof maxSlots === "number" && rows.size >= maxSlots) {
                    return { meta: { changes: 0 } };
                  }
                  if (rows.has(slot)) throw new Error("UNIQUE constraint failed");
                  rows.set(slot, { slot, auth_hash, etag, body: new Uint8Array(body) });
                  return { meta: { changes: 1 } };
                }
                if (sql.startsWith("UPDATE blobs")) {
                  const [etag, body, slot, auth_hash, expectedEtag] = params;
                  const row = rows.get(slot);
                  if (!row || row.auth_hash !== auth_hash) return { meta: { changes: 0 } };
                  if (expectedEtag !== undefined && row.etag !== expectedEtag) return { meta: { changes: 0 } };
                  rows.set(slot, { slot, auth_hash, etag, body: new Uint8Array(body) });
                  return { meta: { changes: 1 } };
                }
                if (sql.startsWith("DELETE FROM blobs")) {
                  const [slot, auth_hash] = params;
                  const row = rows.get(slot);
                  if (row && row.auth_hash === auth_hash) {
                    rows.delete(slot);
                    return { meta: { changes: 1 } };
                  }
                  return { meta: { changes: 0 } };
                }
                return { meta: { changes: 0 } };
              },
            };
          },
          async first() {
            if (sql.startsWith("SELECT COUNT(*)")) return { n: rows.size };
            return null;
          },
        };
      },
    };
  }

  test("full GET / PUT / 304 / 401 / 412 / MAX_SLOTS / DELETE lifecycle", async () => {
    const env = { DB: createMockD1(), MAX_SLOTS: "1" };
    const creds = await deriveSyncCredentials(generateSyncKey());
    const url = `https://sync.test/v1/blob/${creds.slotId}`;
    const auth = `Bearer ${creds.authToken}`;

    // Unknown path -> 404
    expect((await worker.fetch(new Request("https://sync.test/"), env)).status).toBe(404);
    // Missing auth -> 401
    expect((await worker.fetch(new Request(url), env)).status).toBe(401);
    // Missing slot -> 404
    expect((await worker.fetch(new Request(url, { headers: { Authorization: auth } }), env)).status).toBe(404);

    // First PUT creates slot
    const wire1 = await encryptSyncState(
      { v: 1, settings: toLwwSettings(DEFAULTS, {}, 0), seen: [["42", 1800000000]], seenClearedAt: 0 },
      creds
    );
    const put1 = await worker.fetch(
      new Request(url, {
        method: "PUT",
        headers: { Authorization: auth, "If-None-Match": "*" },
        body: wire1,
      }),
      env
    );
    expect(put1.status).toBe(200);
    const etag1 = put1.headers.get("etag")!;
    expect(etag1).toBeTruthy();

    // Conditional GET with matching ETag -> 304
    const get304 = await worker.fetch(
      new Request(url, { headers: { Authorization: auth, "If-None-Match": etag1 } }),
      env
    );
    expect(get304.status).toBe(304);

    // Wrong auth -> 401
    const otherCreds = await deriveSyncCredentials(generateSyncKey());
    expect(
      (await worker.fetch(new Request(url, { headers: { Authorization: `Bearer ${otherCreds.authToken}` } }), env))
        .status
    ).toBe(401);

    // MAX_SLOTS=1 blocks creating a second slot
    const putBlocked = await worker.fetch(
      new Request(`https://sync.test/v1/blob/${otherCreds.slotId}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${otherCreds.authToken}`, "If-None-Match": "*" },
        body: wire1,
      }),
      env
    );
    expect(putBlocked.status).toBe(403);

    // GET returns exact encrypted bytes
    const get1 = await worker.fetch(new Request(url, { headers: { Authorization: auth } }), env);
    expect(get1.status).toBe(200);
    const body1 = new Uint8Array(await get1.arrayBuffer());
    const decoded1 = await decryptSyncState(body1, creds);
    expect(decoded1.seen).toEqual([["42", 1800000000]]);

    // Stale If-Match -> 412
    const putStale = await worker.fetch(
      new Request(url, {
        method: "PUT",
        headers: { Authorization: auth, "If-Match": '"deadbeef"' },
        body: wire1,
      }),
      env
    );
    expect(putStale.status).toBe(412);

    // Valid If-Match -> 200
    const wire2 = await encryptSyncState(
      { v: 1, settings: toLwwSettings(DEFAULTS, {}, 0), seen: [["42", 1800000000], ["43", 1800000010]], seenClearedAt: 0 },
      creds
    );
    const put2 = await worker.fetch(
      new Request(url, {
        method: "PUT",
        headers: { Authorization: auth, "If-Match": etag1 },
        body: wire2,
      }),
      env
    );
    expect(put2.status).toBe(200);
    expect(put2.headers.get("etag")).not.toBe(etag1);

    // DELETE -> 204, then GET -> 404
    const del = await worker.fetch(
      new Request(url, { method: "DELETE", headers: { Authorization: auth } }),
      env
    );
    expect(del.status).toBe(204);
    expect((await worker.fetch(new Request(url, { headers: { Authorization: auth } }), env)).status).toBe(404);

    // Oversized streamed body without Content-Length -> 413
    const hugeStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(100_000));
        controller.enqueue(new Uint8Array(100_000));
        controller.close();
      },
    });
    const putHuge = await worker.fetch(
      new Request(url, { method: "PUT", headers: { Authorization: auth }, body: hugeStream }),
      env
    );
    expect(putHuge.status).toBe(413);
  });
});

describe("sync-engine integration (two browsers + adversarial server)", () => {
  function createMockBrowserEnv(fetchImpl: typeof fetch) {
    const syncStore = new Map<string, any>();
    const localStore = new Map<string, any>();
    const changeListeners: Array<(changes: any, area: string) => void> = [];
    const alarms = new Map<string, number>();

    const makeArea = (map: Map<string, any>, name: string) => ({
      get(keys: any, cb: (res: any) => void) {
        const out: Record<string, any> = {};
        if (typeof keys === "string") {
          if (map.has(keys)) out[keys] = structuredClone(map.get(keys));
        } else if (Array.isArray(keys)) {
          for (const k of keys) if (map.has(k)) out[k] = structuredClone(map.get(k));
        }
        cb(out);
      },
      set(obj: Record<string, any>, cb?: () => void) {
        const changes: Record<string, any> = {};
        for (const [k, v] of Object.entries(obj)) {
          const oldValue = map.has(k) ? structuredClone(map.get(k)) : undefined;
          map.set(k, structuredClone(v));
          changes[k] = { oldValue, newValue: structuredClone(v) };
        }
        cb?.();
        for (const fn of changeListeners) fn(changes, name);
      },
    });

    const chromeMock = {
      runtime: { id: "test-ext-id", lastError: null, onStartup: { addListener() {} } },
      storage: {
        sync: makeArea(syncStore, "sync"),
        local: makeArea(localStore, "local"),
        onChanged: { addListener: (fn: any) => changeListeners.push(fn) },
      },
      alarms: {
        create: (name: string, opts: any) => {
          alarms.set(name, Date.now() + Math.round((opts.delayInMinutes || 0) * 60000));
        },
        clear: (name: string) => {
          alarms.delete(name);
        },
        get: (name: string, cb: (a: any) => void) =>
          cb(alarms.has(name) ? { name, scheduledTime: alarms.get(name) } : undefined),
        onAlarm: { addListener() {} },
      },
      permissions: {
        contains: (_req: any, cb: (ok: boolean) => void) => cb(true),
      },
      declarativeNetRequest: { updateEnabledRulesets() {} },
      tabs: { query: (_q: any, cb: (tabs: any[]) => void) => cb([]) },
    };

    return { chromeMock, syncStore, localStore, fetchImpl };
  }

  function createSharedD1() {
    const rows = new Map<string, { slot: string; auth_hash: string; etag: string; body: Uint8Array }>();
    return {
      rows,
      db: {
        prepare(sql: string) {
          return {
            bind(...params: any[]) {
              return {
                async first() {
                  if (sql.includes("FROM blobs WHERE slot = ?")) {
                    const r = rows.get(params[0]);
                    return r ? { ...r, body: Array.from(r.body) } : null;
                  }
                  return null;
                },
                async run() {
                  if (sql.startsWith("INSERT INTO blobs")) {
                    const [slot, auth_hash, etag, body, maxSlots] = params;
                    if (typeof maxSlots === "number" && rows.size >= maxSlots) return { meta: { changes: 0 } };
                    if (rows.has(slot)) throw new Error("UNIQUE");
                    rows.set(slot, { slot, auth_hash, etag, body: new Uint8Array(body) });
                    return { meta: { changes: 1 } };
                  }
                  if (sql.startsWith("UPDATE blobs")) {
                    const [etag, body, slot, auth_hash, expectedEtag] = params;
                    const r = rows.get(slot);
                    if (!r || r.auth_hash !== auth_hash) return { meta: { changes: 0 } };
                    if (expectedEtag !== undefined && r.etag !== expectedEtag) return { meta: { changes: 0 } };
                    rows.set(slot, { slot, auth_hash, etag, body: new Uint8Array(body) });
                    return { meta: { changes: 1 } };
                  }
                  if (sql.startsWith("DELETE FROM blobs")) {
                    const [slot, auth_hash] = params;
                    const r = rows.get(slot);
                    if (r && r.auth_hash === auth_hash) {
                      rows.delete(slot);
                      return { meta: { changes: 1 } };
                    }
                    return { meta: { changes: 0 } };
                  }
                  return { meta: { changes: 0 } };
                },
              };
            },
          };
        },
      },
    };
  }

  test("handles 412 conflict retry, mid-flight dirty edits, anti-rollback, and unexpected 404", async () => {
    const { db, rows } = createSharedD1();
    const workerEnv = { DB: db, MAX_SLOTS: "16" };
    let onNextPut: (() => void) | null = null;
    const mockFetch: any = async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT" && onNextPut) {
        const cb = onNextPut;
        onNextPut = null;
        cb();
      }
      return worker.fetch(new Request(url, init), workerEnv);
    };

    const origChrome = (globalThis as any).chrome;
    const origFetch = globalThis.fetch;
    const { chromeMock, syncStore, localStore } = createMockBrowserEnv(mockFetch);
    (globalThis as any).chrome = chromeMock;
    globalThis.fetch = mockFetch;

    try {
      const { handleSyncMessage, initSyncBackground } = await import("../src/sync-engine.js");
      initSyncBackground();
      const popupSender = { id: "test-ext-id" };
      const xSender = { tab: { id: 1 }, url: "https://x.com/home" };

      const key = generateSyncKey();
      const nowSec = Math.floor(Date.now() / 1000);

      // Seed local setting + seen tweet, then enable sync (uses built-in default endpoint)
      chromeMock.storage.sync.set({ cleantwitter_settings_v1: { ...DEFAULTS, theme: "lights-out" } });
      await handleSyncMessage({ type: "CT_SEEN_PUSH", entries: [["5001", nowSec - 10]] }, xSender);

      const st1: any = await handleSyncMessage(
        { type: "CT_SYNC_SAVE", enabled: true, endpoint: "", key },
        popupSender
      );
      expect(st1.enabled).toBe(true);
      expect(st1.lastError).toBeNull();
      expect(st1.lastRev).toBe(1);
      expect(st1.seenCount).toBe(1);
      expect(st1.syncing).toBe(false);
      expect(st1.lastOp).toBe("pushed");
      expect(st1.lastSummary).toBe("Pushed rev 1");
      expect(st1.nextAutoSyncAt).toBeGreaterThan(Date.now());
      // Broadcast event type must be ignored by handleSyncMessage
      expect(await handleSyncMessage({ type: "CT_SYNC_STATE", status: st1 }, popupSender)).toBeUndefined();

      // Snapshot rev 1 blob on the server to simulate a later rollback attack
      const [slotKey] = [...rows.keys()];
      const rev1Row = { ...rows.get(slotKey)!, body: new Uint8Array(rows.get(slotKey)!.body) };

      // Simulate a mid-flight seen tweet arriving DURING PUT: dirty must stay true!
      await handleSyncMessage({ type: "CT_SEEN_PUSH", entries: [["5002", nowSec - 5]] }, xSender);
      onNextPut = () => {
        void handleSyncMessage({ type: "CT_SEEN_PUSH", entries: [["5003", nowSec - 1]] }, xSender);
      };
      const st2: any = await handleSyncMessage({ type: "CT_SYNC_NOW" }, popupSender);
      expect(st2.lastRev).toBe(2);
      expect(st2.dirty).toBe(true); // mid-flight edit was NOT lost!

      // Next sync pushes the mid-flight tweet -> rev 3, dirty false
      const st3: any = await handleSyncMessage({ type: "CT_SYNC_NOW" }, popupSender);
      expect(st3.lastRev).toBe(3);
      expect(st3.dirty).toBe(false);
      expect(st3.seenCount).toBe(3);
      expect(st3.syncing).toBe(false);
      expect(st3.lastOp).toBe("pushed");

      // Clean sync with no changes -> HTTP 304 unchanged
      const stUnchanged: any = await handleSyncMessage({ type: "CT_SYNC_NOW" }, popupSender);
      expect(stUnchanged.lastRev).toBe(3);
      expect(stUnchanged.syncing).toBe(false);
      expect(stUnchanged.lastOp).toBe("unchanged");
      expect(stUnchanged.lastSummary).toBe("Up to date");

      // Adversarial server rolls back DB to rev 1 -> client MUST reject!
      rows.set(slotKey, rev1Row);
      const stRollback: any = await handleSyncMessage({ type: "CT_SYNC_NOW" }, popupSender);
      expect(stRollback.lastError).toMatch(/rollback/i);
      expect(stRollback.lastRev).toBe(3); // local rev untouched
      expect(syncStore.get("cleantwitter_settings_v1").theme).toBe("lights-out");

      // Adversarial server deletes blob unexpectedly -> client rejects 404 when lastRev > 0!
      rows.delete(slotKey);
      const stMissing: any = await handleSyncMessage({ type: "CT_SYNC_NOW" }, popupSender);
      expect(stMissing.lastError).toMatch(/missing/i);

      // Explicit user reset via Save (resetRev: true) recovers cleanly
      const stRecovered: any = await handleSyncMessage(
        { type: "CT_SYNC_SAVE", enabled: true, endpoint: "", key, resetRev: true },
        popupSender
      );
      expect(stRecovered.lastError).toBeNull();
      expect(stRecovered.lastRev).toBe(1);
      expect(localStore.get("cleantwitter_seen_local_v1").entries.length).toBe(3);

      // Clean wipe removes server blob & disables sync
      const stWiped: any = await handleSyncMessage({ type: "CT_SYNC_WIPE_REMOTE" }, popupSender);
      expect(stWiped.enabled).toBe(false);
      expect(stWiped.lastRev).toBe(0);
      expect(stWiped.lastOp).toBeNull();
      expect(stWiped.lastSummary).toBe("");
      expect(rows.size).toBe(0);
    } finally {
      (globalThis as any).chrome = origChrome;
      globalThis.fetch = origFetch;
    }
  });

  test("popup HTML & CSS cover every DEFAULTS setting and keep [hidden] intact", async () => {
    const html = await Bun.file(new URL("../src/extension/popup.html", import.meta.url)).text();
    const css = await Bun.file(new URL("../src/extension/popup.css", import.meta.url)).text();
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('id="theme-select"');
    expect(html).toContain('id="custom-langs"');
    // No headings inside <summary> (accessibility best practice)
    expect(html).not.toMatch(/<summary[^>]*>[\s\S]*?<h[1-6]\b/i);
    // Author flex/inline-flex rules must not unhide plain [hidden] elements
    expect(css).toContain('[hidden]:not([hidden="until-found"])');

    for (const [key, val] of Object.entries(DEFAULTS)) {
      if (typeof val === "boolean") {
        expect(html).toContain(`data-key="${key}"`);
      }
    }
  });

  test("popup UI handles tab switching, live sync state broadcasts, and null background recovery", async () => {
    const { Window } = await import("happy-dom");
    const html = await Bun.file(new URL("../src/extension/popup.html", import.meta.url)).text();
    const popupJs = await Bun.file(new URL("../dist/extension/popup.js", import.meta.url)).text();

    const win = new Window({ url: "chrome-extension://test-ext-id/popup.html" });
    win.document.write(html.replace('<script src="popup.js"></script>', ""));
    win.document.close();

    const msgListeners: Array<(msg: any) => void> = [];
    let nextSyncNowResponse: any = null;
    const mockStatus = {
      enabled: true,
      endpoint: DEFAULT_SYNC_ENDPOINT,
      isCustomEndpoint: false,
      key: generateSyncKey(),
      lastRev: 4,
      lastSyncAt: Date.now() - 30_000,
      lastError: null,
      lastOp: "pushed",
      lastSummary: "Pushed rev 4",
      dirty: false,
      syncing: false,
      syncPhase: null,
      nextAutoSyncAt: Date.now() + 900_000,
      seenCount: 12,
    };

    const chromeStub = {
      runtime: {
        lastError: null,
        sendMessage(msg: any, cb?: (res: any) => void) {
          if (msg?.type === "CT_SYNC_GET_STATUS") cb?.(mockStatus);
          else if (msg?.type === "CT_SYNC_NOW") cb?.(nextSyncNowResponse);
          else cb?.(null);
        },
        onMessage: { addListener: (fn: any) => msgListeners.push(fn) },
      },
      storage: {
        sync: {
          get: (_k: any, cb: (r: any) => void) => cb({}),
          set: () => {},
        },
        onChanged: { addListener() {} },
      },
      tabs: { query: (_q: any, cb: (t: any[]) => void) => cb([]) },
      declarativeNetRequest: { updateEnabledRulesets() {} },
    };
    (win as any).chrome = chromeStub;

    const origWin = globalThis.window;
    const origDoc = globalThis.document;
    const origChrome = (globalThis as any).chrome;
    (globalThis as any).window = win;
    (globalThis as any).document = win.document;
    (globalThis as any).chrome = chromeStub;

    try {
      new Function("window", "document", "chrome", popupJs)(win, win.document, chromeStub);
      await new Promise((r) => setTimeout(r, 15));

      // Initial hydration shows synced state
      expect(win.document.getElementById("header-sync-label")?.textContent).toBe("Synced");
      expect(win.document.getElementById("sync-headline")?.textContent).toBe("Up to date");
      expect(win.document.getElementById("sync-progress")?.hidden).toBe(true);

      // Keyboard ArrowRight switches tab from General -> Filters
      const tabGeneral = win.document.getElementById("tab-general")!;
      tabGeneral.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(win.document.getElementById("tab-filters")?.getAttribute("aria-selected")).toBe("true");
      expect(win.document.getElementById("panel-filters")?.hidden).toBe(false);

      // Live CT_SYNC_STATE broadcast switches UI to uploading phase and disables action buttons
      for (const fn of msgListeners) {
        fn({ type: "CT_SYNC_STATE", status: { ...mockStatus, syncing: true, syncPhase: "uploading" } });
      }
      expect(win.document.getElementById("sync-headline")?.textContent).toBe("Uploading…");
      expect(win.document.getElementById("flow-relay")?.dataset.stepState).toBe("active");
      expect(win.document.getElementById("sync-progress")?.hidden).toBe(false);
      expect((win.document.getElementById("sync-now-btn") as HTMLButtonElement)?.disabled).toBe(true);

      // Reset to idle then click Sync now with null background response -> must recover, not freeze!
      for (const fn of msgListeners) fn({ type: "CT_SYNC_STATE", status: mockStatus });
      nextSyncNowResponse = null;
      win.document.getElementById("sync-now-btn")?.click();
      await new Promise((r) => setTimeout(r, 15));
      expect(win.document.getElementById("sync-card")?.dataset.state).toBe("err");
      expect(win.document.getElementById("sync-progress")?.hidden).toBe(true);
      expect(win.document.getElementById("sync-status")?.textContent).toContain("unavailable");
    } finally {
      win.dispatchEvent(new win.Event("pagehide"));
      (globalThis as any).window = origWin;
      (globalThis as any).document = origDoc;
      (globalThis as any).chrome = origChrome;
    }
  });
});
