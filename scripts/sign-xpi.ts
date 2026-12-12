// Signs the Firefox XPI on AMO (unlisted channel) and overwrites it with the signed copy.
// web-ext sign fails under Bun, so this talks to the AMO v5 API directly.
// usage: bun scripts/sign-xpi.ts [<issuerFile> <secretFile>] (defaults to macOS Keychain)
import { createHmac, randomUUID } from "node:crypto";
import { join } from "node:path";
import pkg from "../package.json";
const [issuerFile, secretFile] = process.argv.slice(2);
const xpi = join(import.meta.dir, "..", "dist", `cleantwitter-v${pkg.version}.xpi`);
const guid = "cleantwitter@zoltrons.github.io";
if (!!issuerFile !== !!secretFile) throw new Error("Supply both AMO files or neither.");
async function credential(field: "issuer" | "secret", file?: string) {
  if (file) return (await Bun.file(file).text()).trim();
  const service = "cleantwitter-amo-" + field;
  const result = Bun.spawnSync([
    "/usr/bin/security", "find-generic-password", "-a", "cleantwitter", "-s", service, "-w",
  ], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0 || !result.stdout.length) throw new Error("Cannot read Keychain item " + service);
  return result.stdout.toString().trim();
}
const iss = await credential("issuer", issuerFile);
const secret = await credential("secret", secretFile);
const API = "https://addons.mozilla.org/api/v5";

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
function jwt() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify({ iss, jti: randomUUID(), iat: now, exp: now + 120 }));
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `JWT ${head}.${body}.${sig}`;
}
async function call(path: string, init: RequestInit = {}) {
  const res = await fetch(path.startsWith("http") ? path : API + path, {
    ...init,
    headers: { Authorization: jwt(), ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path} -> ${res.status} ${text}`);
  return JSON.parse(text);
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const form = new FormData();
form.append("upload", Bun.file(xpi), xpi.split("/").pop()!);
form.append("channel", "unlisted");
let up = await call("/addons/upload/", { method: "POST", body: form });
console.log("uploaded", up.uuid);
while (!up.processed) { await wait(3000); up = await call(`/addons/upload/${up.uuid}/`); }
if (!up.valid) throw new Error("validation failed: " + JSON.stringify(up.validation?.messages ?? up.validation));
console.log("validated");

// PUT creates the add-on under this guid if it doesn't exist yet
const addon = await call(`/addons/addon/${encodeURIComponent(guid)}/`, {
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ version: { upload: up.uuid, license: "MIT" } }),
});
let ver = addon.latest_unlisted_version ?? addon.current_version;
console.log("version", ver?.id, ver?.file?.status);
for (let i = 0; i < 300 && ver?.file?.status !== "public"; i++) {
  await wait(5000);
  ver = await call(`/addons/addon/${encodeURIComponent(guid)}/versions/${ver.id}/`);
}
if (ver?.file?.status !== "public") throw new Error("not signed yet: " + JSON.stringify(ver?.file));
const res = await fetch(ver.file.url, { headers: { Authorization: jwt() } });
if (!res.ok) throw new Error("download " + res.status);
await Bun.write(xpi, await res.arrayBuffer());
console.log("signed:", xpi);
