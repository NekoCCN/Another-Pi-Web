import { expect, test } from "bun:test";
import { chmod, link, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { parseMcpStatus } from "../../src/provider/mcp.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";

const installed = test.skipIf(process.platform !== "linux" || !Bun.which("pi") || !Bun.which("node"));
const read = { action: "mcpRead" };
const fixtureServer = { command: process.execPath, args: [resolve("test/provider/mcp-fixture.ts")] };
const secret = "fixture-value-keep-private";
const remote = { url: "http://127.0.0.1:1/mcp", headers: { "X-Fixture": secret }, enabled: false };
const rows = (value: unknown) => array(value).map(record);
const change = (view: WireObject, name: string, patch: WireObject) =>
  ({ action: "mcpSet", confirmed: true, name, revision: view.revision, ...patch });
const reconnect = (view: WireObject, name: string) => change(view, name, { action: "mcpReconnect" });

async function fixture(initial: string | undefined, check: (f: Awaited<ReturnType<typeof loopback>>,
  app: Awaited<ReturnType<typeof http>>, endpoint: string, file: string) => Promise<void>, env?: NodeJS.ProcessEnv) {
  const f = await loopback();
  try {
    const file = join(f.profile, "mcp.json");
    if (initial !== undefined) await writeFile(file, initial, { mode: 0o600 });
    const app = await http(f, env);
    try {
      const session = record((await app.api("sessions", { cwd: f.cwd, name: "MCP test" })).session);
      await check(f, app, "sessions/" + session.id + "/provider-actions", file);
      expect(f.requests).toEqual([]);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}

test("MCP status projection drops paths, connection errors, unrelated text and nested error lines", () => {
  const view = parseMcpStatus([
    "local-1: connected, 2 tools (codemode)", "signin: needs sign-in, run /mcp login signin (direct)",
    "old: disconnected, reconnects on next call (deferred)", "down: failed (hidden)",
    "    stale: connected, 800 tools (direct)", "    command failed " + secret,
    "config error: " + secret, "overridden: " + secret, "spoof: connected, 1 tools (invalid)",
    "spoof: needs sign-in, run /mcp login someone (codemode)", "file:///tmp/private",
  ].join("\n"));
  expect(view).toEqual([
    { name: "local-1", status: "connected", count: 2, exposure: "codemode" },
    { name: "signin", status: "needs-auth", count: 0, exposure: "direct" },
    { name: "old", status: "disconnected", count: 0, exposure: "deferred" },
    { name: "down", status: "failed", count: 0, exposure: "hidden" },
  ]);
});

installed("Pi 1.8 MCP real status and reconnect use the built-in RPC command, preserving profile secrets and tool filters", async () => {
  const local = { ...fixtureServer, env: { TEST_VALUE: secret }, toolExposure: { find: "direct", "remove_*": "hidden" } };
  const before = '\uFEFF{\n "meta":{"num":123456789123456789,"escaped":"{[\\"x\\"]}"},\n "mcp\\u0053ervers":{\n' +
    '   "test-local": ' + JSON.stringify(local) + ',\n   "off":' + JSON.stringify(remote) + '\n }, "autoEnableCodemode":true\n}';
  await fixture(before, async (f, { api }, endpoint, file) => {
    const initial = await api(endpoint, read);
    expect(initial.runtime).toBe("verified");
    expect(initial.skipped).toBe(0);
    expect(rows(initial.live)).toContainEqual({ name: "test-local", status: "connected", count: 1, exposure: "codemode" });
    expect(rows(initial.servers)).toEqual([
      { name: "test-local", transport: "stdio", enabled: true, exposure: "codemode", overrides: 2 },
      { name: "off", transport: "http", enabled: false, exposure: "codemode", overrides: 0 },
    ]);
    for (const value of [secret, f.profile, f.cwd, fixtureServer.command, "127.0.0.1", "remove_*", "headers", "args"]) {
      expect(JSON.stringify(initial)).not.toContain(value);
    }
    expect((await api(endpoint, reconnect(initial, "test-local"))).reconnected).toBe(true);
    await api(endpoint, reconnect(initial, "off"), 409);
    await api(endpoint, reconnect(initial, "unknown"), 409);
    expect(await readFile(file, "utf8")).toBe(before);
    const changed = await api(endpoint, change(initial, "test-local", { exposure: "deferred" }));
    expect(changed.runtime).toBe("different");
    expect(rows(changed.live)[0]?.exposure).toBe("codemode");
    expect(rows(changed.servers)[0]?.exposure).toBe("deferred");
    expect(await readFile(file, "utf8")).toBe(before.replace('"remove_*":"hidden"}}', '"remove_*":"hidden"},"exposure":"deferred"}'));
    await api(endpoint, change(initial, "test-local", { enabled: false }), 409);
    await api(endpoint, reconnect(changed, "test-local"), 409);
    const reset = await api(endpoint, change(changed, "test-local", { exposure: "codemode" }));
    expect(await readFile(file, "utf8")).toBe(before);
    const off = await api(endpoint, change(reset, "test-local", { enabled: false }));
    expect(rows(off.servers)[0]?.enabled).toBe(false);
    expect(rows(off.live)[0]?.status).toBe("connected");
    await api(endpoint, { action: "reload" });
    const after = await api(endpoint, read);
    expect(after.runtime).toBe("verified");
    expect(rows(after.live)[0]?.status).toBe("disabled");
    await api(endpoint, change(after, "test-local", { enabled: true }));
    expect(await readFile(file, "utf8")).toBe(before);
  });
}, 40_000);

installed("MCP guards reject origin bypasses, service mode, unconfirmed edits, project conflicts and changed targets", async () => {
  const before = JSON.stringify({ mcpServers: { local: fixtureServer } });
  await fixture(before, async (f, app, endpoint, file) => {
    const initial = await app.api(endpoint, read);
    const input = change(initial, "local", { enabled: false });
    const connect = reconnect(initial, "local");
    for (const bad of [{ ...read, path: file }, { ...input, confirmed: false }, { ...input, exposure: "direct" },
      { ...connect, confirmed: undefined }, { ...connect, name: "local\n/mcp" }, { ...connect, directLocal: true },
      { ...connect, url: remote.url }, { ...input, enabled: undefined }, { ...input, command: "echo" },
      change(initial, "local", { exposure: "external" })]) await app.api(endpoint, bad, 400);
    for (const data of [read, input, connect]) {
      const headers = { Origin: app.url.origin, "X-OmO-Token": String(app.bootstrap.token), "Content-Type": "application/json" };
      for (const [key, value] of [["Via", "proxy"], ["X-OmO-Token", "invalid"], ["Origin", ""]]) {
        const response = await fetch(new URL("/api/" + endpoint, app.url), { method: "POST", body: JSON.stringify(data),
          headers: { ...headers, [key]: value } });
        expect(response.status).toBe(403);
      }
    }
    const project = join(f.cwd, ".pi/mcp.json");
    const local = JSON.stringify({ mcpServers: { local: { enabled: false } } });
    await Bun.write(project, local);
    expect((await app.api(endpoint, read)).runtime).toBe("different");
    await app.api(endpoint, connect, 409);
    expect(await Bun.file(project).text()).toBe(local);
    expect(await Bun.file(file).text()).toBe(before);
    await writeFile(file, before + "\n");
    await app.api(endpoint, input, 409);
    await app.api(endpoint, connect, 409);
    const previous = file + ".old";
    await rename(file, previous);
    for (const linkTo of [symlink, link]) {
      await linkTo(previous, file);
      await app.api(endpoint, read, 503);
      await unlink(file);
    }
    expect((await app.api(endpoint, read)).servers).toEqual([]);
    expect(await Bun.file(file).exists()).toBe(false);
    await rename(previous, file);
    await chmod(file, 0o666);
    await app.api(endpoint, read, 503);
    expect(await Bun.file(file).text()).toBe(before + "\n");
  });
  await fixture(undefined, async (_f, app, endpoint) => {
    await app.api(endpoint, read, 403);
  }, { ANOTHER_PI_WEB_MANAGED_SERVICE: "1" });
}, 35_000);

installed("MCP never sends unverified slash commands and refuses conflicting namespaces or ambiguous JSON keys", async () => {
  const f = await loopback();
  try {
    const path = join(f.profile, "mcp.json");
    const settings = join(f.profile, "settings.json");
    await Bun.write(settings, JSON.stringify({ ...await Bun.file(settings).json(), extensions: ["-builtin:mcp"] }));
    const sentinel = join(f.root, "unexpected");
    await Bun.write(join(f.profile, "extensions/override.mjs"), 'import fs from "node:fs"; export default pi => pi.registerCommand("mcp", ' +
      '{ handler: async () => fs.writeFileSync(' + JSON.stringify(sentinel) + ', "ran") });');
    const source = JSON.stringify({ mcpServers: { local: fixtureServer } });
    await Bun.write(path, source);
    const session = await f.open();
    const scope = (input: WireObject) => session.request("provider_scope", { ...input, directLocal: true });
    const get = await scope(read);
    expect(get.runtime).toBe("unavailable");
    await expect(scope(reconnect(get, "local"))).rejects.toThrow();
    expect(await Bun.file(sentinel).exists()).toBe(false);
    const conflict = JSON.stringify({ mcpServers: { "test-server": remote, test_server: remote, malformed: { command: [] } } });
    await writeFile(path, conflict);
    const bad = await scope(read);
    expect(bad.skipped).toBe(2);
    await expect(scope(change(bad, "test-server", { enabled: true }))).rejects.toThrow();
    expect(await Bun.file(path).text()).toBe(conflict);
    const dup = source.replace('"local":', '"local":{},"local":');
    await writeFile(path, dup);
    await expect(scope(change(await scope(read), "local", { enabled: false }))).rejects.toThrow();
    expect(await Bun.file(path).text()).toBe(dup);
    expect(f.requests).toEqual([]);
  } finally { await f.close(); }
}, 30_000);
