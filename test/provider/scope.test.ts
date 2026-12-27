import { expect, test } from "bun:test";
import { chmod, link, mkdir, readFile, readdir, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { record, type WireObject } from "../../src/protocol.ts";
import { inventory, scopeControl } from "../../src/provider/controls.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";

const native = test.skipIf(process.platform !== "linux" || !Bun.which("pi") || !Bun.which("node"));
const inspect = { action: "scopeRead" };
const save = (revision: unknown, ...items: unknown[]) => ({ action: "scopeSet", revision, items, confirmed: true });
const simple = { provider: "loopback", modelId: "simple" };
const hidden = "never-return-other-settings";

test("Pi scopes expose only model identities, ordered exact additions and previously saved indices", () => {
  const model = { provider: "loopback", id: "reasoner", thinkingLevel: "high" } as const;
  expect(inventory.parse({ scopedModels: [{ ...model, apiKey: hidden }] }).scopedModels).toEqual([model]);
  for (const rows of [[{ ...model, id: "bad\nid" }], [{ ...model, thinkingLevel: hidden }], Array(513).fill(model)]) {
    expect(inventory.parse({ scopedModels: rows }).scopedModels).toBeUndefined();
  }
  const change = save("a".repeat(64), 0, simple);
  expect(scopeControl.safeParse(change).success).toBe(true);
  for (const items of [["loopback/*"], [-1], [256], [0.1], [null], [0, 0], [simple, simple], [{ ...simple, provider: "*" }],
    [{ ...simple, modelId: "bad\nname" }], [{ ...simple, token: hidden }], Array(257).fill(0)]) {
    expect(scopeControl.safeParse({ ...change, items }).success).toBe(false);
  }
});

async function withSession(env: NodeJS.ProcessEnv, check: (app: Awaited<ReturnType<typeof http>>, path: string,
  file: string, f: Awaited<ReturnType<typeof loopback>>) => Promise<void>) {
  const f = await loopback(undefined, { thirdModel: true });
  try {
    const file = join(f.profile, "settings.json");
    const raw = await readFile(file, "utf8");
    await writeFile(file, "\uFEFF{\n  \"unknown\":{\"enabledModels\":[\"nested\"],\"large\":123456789123456789,\"note\":\"" +
      hidden + "\"},\n  \"name\":\"enabledModels\", \"enabled\\u004dodels\" : [\"loopback/rea*:high\", \"loopback/simple\"],\n  " + raw.slice(1));
    const app = await http(f, env);
    try {
      const id = record((await app.api("sessions", { cwd: f.cwd, name: "Pi scope" })).session).id;
      await check(app, "sessions/" + id + "/provider", file, f);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}

native("real Pi scope edits preserve globs and unrelated bytes, reject stale revisions and apply to new sessions only", async () => {
  await withSession({}, async ({ api }, path, file, f) => {
    const endpoint = path + "-actions";
    const mode = (await stat(file)).mode;
    const before = await readFile(file, "utf8");
    const original = [{ provider: "loopback", id: "reasoner", thinkingLevel: "high" }, { provider: "loopback", id: "simple" }];
    expect((await api(path)).scopedModels).toEqual(original);
    const scope = await api(endpoint, inspect);
    expect(scope.patterns).toEqual(["loopback/rea*:high", "loopback/simple"]);
    expect(JSON.stringify(scope)).not.toContain(hidden);
    const change = save(scope.revision, 1, { provider: "loopback", modelId: "third" }, 0);
    for (const fields of [{ ...change, confirmed: false }, { ...change, directLocal: true }, { ...change, path: "/other" },
      { ...change, items: ["loopback/*"] }, { ...inspect, profile: "fake" }]) await api(endpoint, fields, 400);
    await api(endpoint, save(scope.revision, { ...simple, modelId: "missing" }), 409);
    expect(await readFile(file, "utf8")).toBe(before);
    const updated = await api(endpoint, change);
    expect(updated.patterns).toEqual(["loopback/simple", "loopback/third", "loopback/rea*:high"]);
    const expected = before.replace('["loopback/rea*:high", "loopback/simple"]', JSON.stringify(updated.patterns));
    expect(await readFile(file, "utf8")).toBe(expected);
    expect((await stat(file)).mode).toBe(mode);
    expect((await api(path)).scopedModels).toEqual(original);
    await api(endpoint, save(scope.revision), 409);
    const session = await f.open();
    expect((await session.request("provider_options")).scopedModels).toEqual([original[1],
      { provider: "loopback", id: "third" }, original[0]]);
    await writeFile(file, expected + "\n");
    await api(endpoint, save(updated.revision), 409);
    expect(await readFile(file, "utf8")).toBe(expected + "\n");
    const all = await api(endpoint, save((await api(endpoint, inspect)).revision));
    expect(all.patterns).toEqual([]);
    expect((await (await f.open()).request("provider_options")).scopedModels).toEqual([]);
  });
}, 25_000);

native("Pi scope storage refuses links, locks, broad write permissions and malformed settings, supports an absent file", async () => {
  await withSession({}, async ({ api }, path, file, f) => {
    const request = (input: WireObject, status = 200) => api(path + "-actions", input, status);
    const before = await request(inspect);
    const target = join(f.profile, "other");
    await writeFile(target, JSON.stringify({ enabledModels: [hidden] }));
    for (const make of [symlink, link]) {
      if (await Bun.file(file).exists()) await unlink(file);
      await make(target, file);
      expect(JSON.stringify(await request(inspect, 503))).not.toContain(hidden);
      await request(save(before.revision, simple), 503);
      expect(await Bun.file(target).json()).toEqual({ enabledModels: [hidden] });
    }
    await unlink(file);
    expect((await request(inspect)).patterns).toEqual([]);
    expect(await Bun.file(file).exists()).toBe(false);
    const created = await request(save((await request(inspect)).revision, simple));
    expect(await Bun.file(file).json()).toEqual({ enabledModels: ["loopback/simple"] });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await mkdir(file + ".lock");
    await request(save(created.revision), 503);
    await rmdir(file + ".lock");
    await chmod(file, 0o666);
    await request(inspect, 503);
    await chmod(file, 0o600);
    for (const invalid of ["{bad-json", "null", "[]", '{"enabledModels":null}', '{"enabledModels":[null]}']) {
      await writeFile(file, invalid);
      await request(inspect, 503);
      expect(await readFile(file, "utf8")).toBe(invalid);
    }
    await writeFile(file, '{"units":1}');
    await request(save((await request(inspect)).revision, simple));
    expect(await Bun.file(file).json()).toEqual({ enabledModels: ["loopback/simple"], units: 1 });
    expect((await readdir(f.profile)).filter(name => name.startsWith(".scope-"))).toEqual([]);
  });
}, 25_000);

native("scope access requires foreground loopback, authentic Origin and CSRF, with live state checked before changes", async () => {
  await withSession({ ANOTHER_PI_WEB_MANAGED_SERVICE: "1" }, async ({ api }, path) => {
    for (const action of [inspect, save("b".repeat(64), simple)]) await api(path + "-actions", action, 403);
  });
  await withSession({}, async ({ api, url, bootstrap, internal }, path, file, f) => {
    const endpoint = path + "-actions";
    const action = save((await api(endpoint, inspect)).revision, simple);
    const before = await readFile(file, "utf8");
    const uri = new URL("/api/" + endpoint, url);
    const headers = { Origin: url.origin, "Content-Type": "application/json", "X-OmO-Token": String(bootstrap.token) };
    for (const body of [inspect, action]) {
      const post = { method: "POST", body: JSON.stringify(body), headers };
      expect((await internal(new Request(uri, post))).status).toBe(403);
      for (const [key, value] of [["X-OmO-Token", "bad"], ["Origin", ""], ["X-Forwarded-For", "127.0.0.1"]]) {
        expect((await fetch(uri, { ...post, headers: { ...headers, [key]: value } })).status).toBe(403);
      }
    }
    const s = await f.open();
    await expect(s.request("provider_scope", inspect)).rejects.toMatchObject({ code: "scope_local_only" });
    expect(await readFile(file, "utf8")).toBe(before);
  });
}, 25_000);
