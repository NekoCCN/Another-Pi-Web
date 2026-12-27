import { expect, test } from "bun:test";
import { chmod, link, mkdir, readFile, readdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";
import { staticTheme } from "./packages-fixture.ts";

const local = test.skipIf(process.platform !== "linux" || !Bun.which("pi") || !Bun.which("node"));
const inspect = { action: "packagesRead" };
const rows = (raw: unknown) => array(raw).map(record);
const group = (view: WireObject, source: unknown) => rows(view.groups).find(item => item.source === source)!;
const resources = (view: WireObject) => rows(view.groups).flatMap(item => rows(item.resources));
const resource = (view: WireObject, path: string) => resources(view).find(item => item.path === path)!;
const toggle = (view: WireObject, path: string) => {
  const item = resource(view, path);
  return { action: "packageSet", id: item.id, revision: view.revision, confirmed: true, enabled: !item.enabled };
};

async function fixture(check: (f: Awaited<ReturnType<typeof loopback>>, app: Awaited<ReturnType<typeof http>>,
  endpoint: string, file: string) => Promise<void>, env?: NodeJS.ProcessEnv) {
  const f = await loopback();
  try {
    const app = await http(f, env);
    try {
      const session = record((await app.api("sessions", { cwd: f.cwd, name: "Package test" })).session);
      await check(f, app, "sessions/" + session.id + "/provider-actions", join(f.profile, "settings.json"));
      expect(f.requests).toEqual([]);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}

local("Pi 1.8 packages use native discovery offline, preserve filters and only change the selected resource", async () => {
  await fixture(async (f, { api }, endpoint, file) => {
    const root = join(f.profile, "npm/node_modules/@fixture/pi-tools");
    const old = await readFile(file, "utf8");
    const hook = join(f.root, "never-ran");
    const before = '\uFEFF{\n  "nested":{"packages":"ignore","id":123456789123456789},\n' +
      '  "pack\\u0061ges": [\n   { "source":"npm:@fixture/pi-tools@1.2.0", "note":123456789123456789, "prompts" : [], ' +
      '"skills":["skills/*","!skills/old/*"], "themes":[] },\n   "./bundle", "git:github.com/test/sample"\n  ],\n' +
      '  "extensions":["-builtin:codemode"],\n  ' + old.slice(1);
    await writeFile(file, before);
    await Bun.write(join(root, "package.json"), JSON.stringify({
      name: "@fixture/pi-tools", version: "1.2.0", scripts: { install: "touch " + hook },
      pi: { extensions: ["extensions/*.js"], prompts: ["prompts"], skills: ["skills"], themes: ["themes"] },
    }));
    await Bun.write(join(root, "prompts/review.md"), "Review fixture");
    await Bun.write(join(root, "prompts/other.md"), "Other fixture");
    await Bun.write(join(root, "themes/paper.json"), "{}");
    await Bun.write(join(root, "skills/tool/SKILL.md"), "---\nname: tool\ndescription: test\n---\nTest");
    await Bun.write(join(root, "extensions/core.js"), "export default () => {};");
    await Bun.write(join(f.profile, "bundle/prompts/debug.md"), "Debug local");
    await Bun.write(join(f.profile, "git/github.com/test/sample/themes/test.json"), "{}");
    await Bun.write(join(f.profile, "prompts/automatic.md"), "Automatic");
    const get = () => api(endpoint, inspect);
    const initial = await get();
    expect(group(initial, "npm:@fixture/pi-tools")).toMatchObject({ kind: "npm", status: "ready", version: "1.2.0", filtered: true });
    expect(group(initial, "git:github.com/test/sample")).toMatchObject({ kind: "git", status: "ready" });
    expect(group(initial, "bundle")).toMatchObject({ kind: "local", filtered: false });
    expect(resource(initial, "builtin:codemode").enabled).toBe(false);
    expect(resource(initial, "extensions/core.js").enabled).toBe(true);
    expect(resource(initial, "themes/paper.json").enabled).toBe(false);
    expect(resource(initial, "skills/tool/SKILL.md").kind).toBe("skills");
    expect(resource(initial, "prompts/review.md").enabled).toBe(false);
    expect(resource(initial, "prompts/other.md").enabled).toBe(false);
    expect(await readFile(file, "utf8")).toBe(before);
    const first = toggle(initial, "prompts/review.md");
    const after = await api(endpoint, first);
    expect(resource(after, "prompts/review.md").enabled).toBe(true);
    expect(resource(after, "prompts/other.md").enabled).toBe(false);
    expect(await readFile(file, "utf8")).toBe(before.replace('"prompts" : []', '"prompts" : ["prompts/review.md"]'));
    await api(endpoint, first, 409);
    const second = await api(endpoint, toggle(after, "prompts/debug.md"));
    expect(resource(second, "prompts/debug.md").enabled).toBe(false);
    const third = await api(endpoint, toggle(second, "builtin:codemode"));
    expect(resource(third, "builtin:codemode").enabled).toBe(true);
    const fourth = await api(endpoint, toggle(third, "prompts/automatic.md"));
    expect(resource(fourth, "prompts/automatic.md").enabled).toBe(false);
    const persisted = JSON.parse((await readFile(file, "utf8")).slice(1));
    expect(persisted.packages[1]).toEqual({ source: "./bundle", prompts: ["-prompts/debug.md"] });
    expect(persisted.packages[0].skills).toEqual(["skills/*", "!skills/old/*"]);
    expect(persisted.packages[0].themes).toEqual([]);
    expect(persisted.extensions).toEqual(["+builtin:codemode"]);
    expect(persisted.prompts).toEqual(["-prompts/automatic.md"]);
    expect((await api(endpoint.slice(0, -8))).prompts).not.toContain("review");
    const next = await f.open();
    const state = await next.request("provider_options");
    expect(state.prompts).toContain("review");
    for (const off of ["other", "debug", "automatic"]) expect(state.prompts).not.toContain(off);
    expect(await Bun.file(hook).exists()).toBe(false);
    expect((await readdir(f.profile)).filter(name => name.startsWith(".scope-"))).toEqual([]);
  });
}, 35_000);

local("Pi package palettes expose only verified colors from enabled, unchanged snapshot files", async () => {
  await fixture(async (f, { api }, endpoint, file) => {
    const original = JSON.stringify({ ...await Bun.file(file).json(), packages: [
      "./bundle", { source: "./off", themes: [] },
    ] });
    await writeFile(file, original);
    const path = join(f.profile, "themes/paper.json");
    await Bun.write(path, staticTheme());
    await Bun.write(join(f.profile, "bundle/themes/ink.json"), staticTheme("okhsl(295 50% 67%)"));
    await Bun.write(join(f.profile, "off/themes/hidden.json"), staticTheme());
    await Bun.write(join(f.profile, "packages/candidate/package.json"), "{}");
    await Bun.write(join(f.profile, "packages/candidate/themes/candidate.json"), staticTheme());
    await Bun.write(join(f.profile, "themes/bad.json"), staticTheme("url(https://invalid.test/)"));
    await Bun.write(join(f.profile, "themes/cycle.json"), staticTheme("alias"));
    await Bun.write(join(f.profile, "themes/large.json"), " ".repeat(96 * 1024) + staticTheme());
    const page = await api(endpoint, inspect);
    const preview = (path: string) => ({ ...inspect, themeId: resource(page, path).id });
    const select = preview("themes/paper.json");
    const data = await api(endpoint, select);
    expect(data).toEqual({ groups: [], partial: false, revision: page.revision,
      preview: { id: select.themeId, palette: { accent: "#00aaff", wash: "#00afff", base: "#334455" } } });
    const ink = await api(endpoint, preview("themes/ink.json"));
    expect(record(record(ink.preview).palette).accent).toMatch(/^#[0-9a-f]{6}$/u);
    expect(JSON.stringify([page, data, ink])).not.toMatch(/PRIVATE|NEVER_FETCH|123abc|url\(/u);
    for (const name of ["bad", "cycle", "large"]) {
      expect(record((await api(endpoint, preview("themes/" + name + ".json"))).preview).palette).toBeNull();
    }
    for (const name of ["themes/hidden.json", "themes/candidate.json", "builtin:mcp"]) await api(endpoint, preview(name), 409);
    for (const input of [{ ...select, path }, { ...select, profile: f.profile }, { ...inspect, themeId: path }]) await api(endpoint, input, 400);
    await api(endpoint, { ...inspect, themeId: "a".repeat(64) }, 409);
    await writeFile(path, staticTheme("#f0a"));
    await api(endpoint, select, 409);
    const changed = { ...inspect, themeId: resource(await api(endpoint, inspect), "themes/paper.json").id };
    const outside = join(f.root, "outside.json");
    await rename(path, outside);
    for (const makeLink of [symlink, link]) {
      await makeLink(outside, path);
      await api(endpoint, changed, 409);
      await unlink(path);
    }
    expect(await readFile(file, "utf8")).toBe(original);
  });
}, 35_000);

local("Pi package discovery skips unsafe metadata and never loads third-party code, npm commands or project settings", async () => {
  await fixture(async (f, { api }, endpoint, file) => {
    const sentinel = join(f.root, "not-executed");
    const secret = "DO-NOT-EXPOSE";
    const initial = { packages: ["npm:no-install", "npm:stale@3.0.0", "./linked", "./escape", "./code", "../outside",
      "https://u:" + secret + "@github.com/a/b.git"], npmCommand: ["touch", sentinel], private: secret };
    await writeFile(file, JSON.stringify(initial));
    await Bun.write(join(f.profile, "npm/node_modules/stale/package.json"), '{"name":"stale","version":"1.0.0"}');
    await Bun.write(join(f.profile, "escape/package.json"), '{"pi":{"extensions":["../../outside/evil.js"]}}');
    await Bun.write(join(f.profile, "code/extensions/raw.js"), 'import fs from "node:fs";fs.writeFileSync(' + JSON.stringify(sentinel) + ',"loaded");');
    await Bun.write(join(f.root, "outside/evil.js"), secret);
    await symlink(join(f.root, "outside"), join(f.profile, "linked"));
    await Bun.write(join(f.cwd, ".pi/settings.json"), JSON.stringify({ packages: ["npm:" + secret] }));
    const view = await api(endpoint, inspect);
    expect(view.partial).toBe(true);
    expect(group(view, "npm:no-install").status).toBe("missing");
    expect(group(view, "npm:stale").status).toBe("version");
    expect(group(view, "linked").status).toBe("blocked");
    expect(group(view, "escape").status).toBe("blocked");
    expect(resource(view, "extensions/raw.js").enabled).toBe(true);
    for (const value of [secret, f.profile, f.cwd, "evil.js", "outside", "writeFileSync"]) expect(JSON.stringify(view)).not.toContain(value);
    expect(await Bun.file(sentinel).exists()).toBe(false);
    expect(await Bun.file(file).json()).toEqual(initial);
    const input = toggle(view, "extensions/raw.js");
    const target = join(f.profile, "code/extensions/raw.js");
    await rename(target, target + ".old");
    await writeFile(target, "export default () => {}");
    await api(endpoint, input, 409);
    expect(await Bun.file(file).json()).toEqual(initial);
  });
}, 25_000);

local("Pi package writes require foreground loopback, current opaque identifiers, verified settings and explicit consent", async () => {
  await fixture(async (f, app, endpoint, file) => {
    const read = await app.api(endpoint, inspect);
    const change = toggle(read, "builtin:llama.cpp");
    const original = await readFile(file);
    for (const input of [{ ...inspect, profile: f.root }, { ...change, confirmed: false }, { ...change, confirmed: undefined },
      { ...change, path: "extensions/plugin.js" }, { ...change, directLocal: true }, { ...change, id: "../outside" }]) {
      await app.api(endpoint, input, 400);
    }
    for (const input of [inspect, change, { ...inspect, themeId: change.id }]) {
      const url = new URL("/api/" + endpoint, app.url);
      const headers = { "X-OmO-Token": String(app.bootstrap.token), Origin: app.url.origin, "Content-Type": "application/json" };
      for (const [key, value] of [["Via", "proxy"], ["Origin", ""], ["X-OmO-Token", "wrong"]]) {
        expect((await fetch(url, { method: "POST", body: JSON.stringify(input), headers: { ...headers, [key]: value } })).status).toBe(403);
      }
    }
    await app.api(endpoint, { ...change, id: "a".repeat(64) }, 409);
    expect(await readFile(file)).toEqual(original);
    await writeFile(file, original.toString() + "\n");
    await app.api(endpoint, change, 409);
    const keep = join(f.profile, "previous-settings");
    await rename(file, keep);
    for (const linkTo of [symlink, link]) {
      await linkTo(keep, file);
      await app.api(endpoint, inspect, 503);
      await unlink(file);
    }
    const empty = await app.api(endpoint, inspect);
    expect(await Bun.file(file).exists()).toBe(false);
    await app.api(endpoint, toggle(empty, "builtin:mcp"));
    expect(await Bun.file(file).json()).toEqual({ extensions: ["-builtin:mcp"] });
    await chmod(file, 0o666);
    await app.api(endpoint, inspect, 503);
    await chmod(file, 0o600);
    await mkdir(file + ".lock");
    await app.api(endpoint, inspect, 503);
  });
  await fixture(async (_f, app, endpoint) => {
    expect((await app.api(endpoint.slice(0, -8))).packageLocal).toBe(false);
    await app.api(endpoint, inspect, 403);
  }, { ANOTHER_PI_WEB_MANAGED_SERVICE: "1" });
}, 35_000);

local("local package registration is offline, opt-in and reversible without dropping filters or files", async () => {
  await fixture(async (f, { api }, endpoint, settings) => {
    const name = "packages/local-one", dir = join(f.profile, name);
    const script = join(dir, "extensions/example.js");
    const marker = join(f.root, "never-executed");
    await Bun.write(join(dir, "package.json"), JSON.stringify({ version: "3.1.2", scripts: { install: "touch " + marker },
      pi: { prompts: ["prompts"], extensions: ["extensions"] } }));
    await Bun.write(script, 'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(marker) + ', "unexpected")');
    await Bun.write(join(dir, "prompts/draft.md"), "demo");
    await Bun.write(join(f.profile, "packages/other/package.json"), '{"version":"1.0.0"}');
    await Bun.write(join(f.profile, "packages/other/prompts/other.md"), "other");
    await symlink(dir, join(f.profile, "packages/alias"));
    await Bun.write(join(f.profile, "packages/invalid/package.json"), '{"pi":{"extensions":["../local-one"]}}');
    const start = await readFile(settings, "utf8");
    const link = (view: WireObject, enabled: boolean, source = name) => ({ action: "packageSet", enabled, confirmed: true,
      registration: true, revision: view.revision, id: record(group(view, source).registration).id });
    const catalog = await api(endpoint, inspect);
    expect(group(catalog, name)).toMatchObject({ version: "3.1.2", registration: { registered: false } });
    expect(group(catalog, "packages/alias")).toBeUndefined();
    expect(group(catalog, "packages/invalid")).toBeUndefined();
    expect(rows(group(catalog, name).resources)).toHaveLength(2);
    expect(resource(catalog, "prompts/draft.md")).toMatchObject({ editable: false, enabled: false });
    const add = link(catalog, true);
    for (const unsafe of [{ confirmed: false }, { source: "../other" }, { registration: false }]) {
      await api(endpoint, { ...add, ...unsafe }, 400);
    }
    await api(endpoint, { ...add, registration: undefined }, 409);
    await api(endpoint, toggle(catalog, "prompts/draft.md"), 409);
    await writeFile(script, "throw new Error('never run');");
    await api(endpoint, add, 409);
    expect(await readFile(settings, "utf8")).toBe(start);
    const added = await api(endpoint, link(await api(endpoint, inspect), true));
    expect(record(group(added, name).registration).registered).toBe(true);
    expect((await Bun.file(settings).json()).packages).toEqual([{
      source: "./" + name, extensions: [], prompts: [], skills: [], themes: [],
    }]);
    expect(resource(added, "prompts/draft.md")).toMatchObject({ editable: true, enabled: false });
    const active = await api(endpoint, toggle(added, "prompts/draft.md"));
    expect(resource(active, "prompts/draft.md").enabled).toBe(true);
    const other = await api(endpoint, link(active, true, "packages/other"));
    await api(endpoint, link(active, false), 409);
    const removed = await api(endpoint, link(other, false));
    expect(record(group(removed, name).registration).registered).toBe(false);
    expect((await Bun.file(settings).json()).packages[0].source).toBe("./packages/other");
    const empty = await api(endpoint, link(removed, false, "packages/other"));
    expect((await Bun.file(settings).json()).packages).toEqual([]);
    expect(record(group(empty, "packages/other").registration).registered).toBe(false);
    expect(await Bun.file(script).text()).toContain("never run");
    expect(await Bun.file(marker).exists()).toBe(false);
  });
}, 40_000);
