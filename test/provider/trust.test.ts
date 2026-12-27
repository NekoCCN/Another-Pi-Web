import { expect, test } from "bun:test";
import { chmod, link, mkdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { record, type WireObject } from "../../src/protocol.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";

const installed = test.skipIf(process.platform !== "linux" || !Bun.which("pi") || !Bun.which("node"));
const read = (cwd: string) => ({ action: "trustRead", cwd });
const change = (cwd: string, view: WireObject, trusted: boolean) => ({
  action: "trustSet", cwd, trusted, confirmed: true, revision: view.revision, receipt: trusted ? view.allow : view.deny,
});

installed("Pi trust changes apply in a new process only, and a refused project stays refused despite parent trust", async () => {
  const f = await loopback(undefined, { respectTrust: true });
  try {
    const cwd = f.cwd;
    const path = join(f.profile, "trust.json");
    await Bun.write(join(cwd, ".pi/settings.json"), "{}");
    const session = await f.open();
    const trust = (input: WireObject) => session.request("provider_scope", { directLocal: true, ...input });
    const initial = await trust(read(cwd));
    expect(initial).toMatchObject({ saved: null, inherited: false });
    expect(await Bun.file(path).exists()).toBe(false);
    expect((await session.request("provider_options")).trusted).toBe(false);
    const allowance = change(cwd, initial, true);
    await expect(session.request("provider_scope", allowance)).rejects.toThrow();
    await expect(trust({ ...allowance, receipt: initial.deny })).rejects.toThrow();
    await expect(trust({ ...allowance, cwd: f.root })).rejects.toThrow();
    expect(await Bun.file(path).exists()).toBe(false);
    const saved = await trust(allowance);
    expect(saved).toMatchObject({ saved: true, inherited: false });
    expect(await Bun.file(path).json()).toEqual({ [cwd]: true });
    await expect(trust(allowance)).rejects.toThrow();
    expect((await session.request("provider_options")).trusted).toBe(false);
    const next = await f.open();
    expect((await next.request("provider_options")).trusted).toBe(true);
    await expect(next.request("provider_scope", { directLocal: true, ...change(cwd, saved, false) })).rejects.toThrow();
    const other = join(f.root, "not-this-project");
    const original = { [f.root]: true, [other]: false, [join(other, "no-decision")]: null };
    await writeFile(path, JSON.stringify(original));
    await expect(trust(change(cwd, saved, false))).rejects.toThrow();
    expect(await Bun.file(path).json()).toEqual(original);
    const inherited = await trust(read(cwd));
    expect(inherited).toMatchObject({ saved: true, inherited: true });
    expect(JSON.stringify(inherited)).not.toContain(f.root);
    const denied = await trust(change(cwd, inherited, false));
    expect(denied).toMatchObject({ saved: false, inherited: false });
    expect(await Bun.file(path).json()).toEqual({ ...original, [cwd]: false });
    expect((await next.request("provider_options")).trusted).toBe(true);
    expect((await (await f.open()).request("provider_options")).trusted).toBe(false);
    expect(f.requests).toEqual([]);
  } finally { await f.close(); }
}, 30_000);

installed("Pi trust HTTP requires direct explicit decisions bound to the reviewed directory and never loads project code", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  try {
    const { cwd } = f;
    const sentinel = join(f.root, "not-executed");
    const file = join(f.profile, "trust.json");
    await Bun.write(join(cwd, ".pi/extensions/local.mjs"), 'import fs from "node:fs"; fs.writeFileSync(' +
      JSON.stringify(sentinel) + ', "loaded"); export default () => {};');
    const session = record((await app.api("sessions", { cwd, name: "Trust fixture" })).session);
    const endpoint = "sessions/" + session.id + "/provider-actions";
    const original = await app.api(endpoint, read(cwd));
    const allow = change(cwd, original, true);
    for (const input of [{ ...allow, confirmed: undefined }, { ...allow, confirmed: false }, { ...allow, trusted: null },
      { ...allow, receipt: undefined }, { ...allow, directLocal: true }, { ...allow, profile: f.cwd }, { ...allow, path: f.root }]) {
      await app.api(endpoint, input, 400);
    }
    for (const input of [read(f.root), { ...allow, cwd: f.root }, { ...allow, trusted: false }, { ...allow, receipt: crypto.randomUUID() }]) {
      await app.api(endpoint, input, 409);
    }
    for (const input of [read(cwd), allow]) {
      const headers = { Origin: app.url.origin, "X-OmO-Token": String(app.bootstrap.token), "Content-Type": "application/json" };
      for (const [key, value] of [["Via", "proxy"], ["X-OmO-Token", "invalid"], ["Origin", ""]]) {
        const response = await fetch(new URL("/api/" + endpoint, app.url), { method: "POST", body: JSON.stringify(input),
          headers: { ...headers, [key]: value } });
        expect(response.status).toBe(403);
      }
    }
    expect(await Bun.file(file).exists()).toBe(false);
    await writeFile(join(cwd, "changed"), "new");
    await app.api(endpoint, allow, 409);
    const fresh = await app.api(endpoint, read(cwd));
    const granted = await app.api(endpoint, change(cwd, fresh, true));
    expect(await Bun.file(file).json()).toEqual({ [cwd]: true });
    expect((await app.api(endpoint.slice(0, -8))).trusted).toBe(false);
    await app.api(endpoint, change(cwd, granted, false));
    expect(await Bun.file(file).json()).toEqual({ [cwd]: false });
    expect(await Bun.file(sentinel).exists()).toBe(false);
    const last = await app.api(endpoint, read(cwd));
    await rename(cwd, cwd + "-previous");
    await mkdir(cwd);
    expect((await app.api(endpoint, change(cwd, last, true), 403)).code).toBe("workspace_refused");
    expect(await Bun.file(file).json()).toEqual({ [cwd]: false });
    expect(f.requests).toEqual([]);
  } finally { await app.stop(); await f.close(); }
}, 25_000);

installed("Pi trust refuses malformed and linked stores, broad permissions, foreign locks and service mode", async () => {
  const f = await loopback();
  try {
    const session = await f.open();
    const get = () => session.request("provider_scope", { directLocal: true, ...read(f.cwd) });
    const file = join(f.profile, "trust.json");
    const other = join(f.root, "do-not-touch");
    await writeFile(other, "{}");
    for (const linkTo of [symlink, link]) {
      await linkTo(other, file);
      await expect(get()).rejects.toThrow();
      await unlink(file);
    }
    expect(await readFile(other, "utf8")).toBe("{}");
    for (const invalid of ['{"parent":true}', '{"nested":{"key":true}}', '{"/tmp":true,"/tmp":false}', '{"broken":', "[]"]) {
      await writeFile(file, invalid);
      await expect(get()).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe(invalid);
    }
    await writeFile(file, "{}");
    await chmod(file, 0o666);
    await expect(get()).rejects.toThrow();
    await chmod(file, 0o600);
    await mkdir(file + ".lock");
    await expect(get()).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("{}");
    const app = await http(f, { ANOTHER_PI_WEB_MANAGED_SERVICE: "1" });
    try {
      const row = record((await app.api("sessions", { cwd: f.cwd, name: "Managed" })).session);
      await app.api("sessions/" + row.id + "/provider-actions", read(f.cwd), 403);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);
