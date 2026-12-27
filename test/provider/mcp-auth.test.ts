import { expect, test } from "bun:test";
import { chmod, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mcpChallenge } from "../../native/web-pi-mcp-auth.mjs";
import { record, type WireObject } from "../../src/protocol.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";
import { authorizationFixture } from "./mcp-auth-fixture.ts";

const native = test.skipIf(process.platform !== "linux" || !Bun.which("pi") || !Bun.which("node"));
const sibling = '{\n  "other":{"keep":123456789123456789,"private":"never-expose"}\n}';
const name = "test-login";
type Send = (action: string, data?: WireObject, status?: number) => Promise<WireObject>;

async function fixture(check: (send: Send, f: Awaited<ReturnType<typeof loopback>>, auth: ReturnType<typeof authorizationFixture>,
  file: string, endpoint: string, app: Awaited<ReturnType<typeof http>>) => Promise<void>) {
  const f = await loopback();
  const auth = authorizationFixture();
  try {
    const file = join(f.profile, "mcp-auth.json");
    await writeFile(file, sibling, { mode: 0o600 });
    await Bun.write(join(f.profile, "mcp.json"), JSON.stringify({ mcpServers: {
      [name]: { url: auth.url },
      custom: { url: auth.url, headers: { "X-Api-Key": "!never-run" }, enabled: false },
      path: { url: auth.url + "?token=disabled", enabled: false },
      provider: { url: auth.url, auth: { provider: "loopback" }, enabled: false },
      dynamic: { url: auth.url, oauth: { clientId: "example", clientSecret: "!never-run" }, enabled: false },
    } }));
    const app = await http(f);
    try {
      const session = record((await app.api("sessions", { cwd: f.cwd, name: "MCP sign-in" })).session);
      const endpoint = "sessions/" + session.id + "/provider-actions";
      const read = await app.api(endpoint, { action: "mcpRead" });
      expect(read).toMatchObject({ runtime: "verified", skipped: 0 });
      const send: Send = (action, data = {}, status) => app.api(endpoint,
        { action, name, revision: read.revision, ...data }, status);
      await check(send, f, auth, file, endpoint, app);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { auth.stop(); await f.close(); }
}

const decision = (view: WireObject) => ({ receipt: view.receipt, confirmed: true });
async function begin(send: Send, origin: string) {
  const review = await send("mcpAuthRead");
  expect(review).toMatchObject({ stage: "review", origin, present: false, enabled: true });
  const result = await send("mcpLogin", decision(review));
  expect(result.stage).toBe("pending");
  expect(mcpChallenge(origin, result.url)).toBe(true);
  return { link: String(result.url), flow: { flowId: result.flowId } };
}
async function authorize(send: Send, origin: string) {
  const { link, flow } = await begin(send, origin);
  expect((await fetch(link)).status).toBe(200);
  for (let i = 0; i < 50; i++) {
    if ((await send("mcpLoginPoll", flow)).stage === "authorized") return flow;
    await Bun.sleep(50);
  }
  throw new Error("Pi did not receive the simulated loopback grant");
}

test("MCP authorization links are limited to the reviewed origin, built-in loopback callback and expected fields", () => {
  const base = "https://example.invalid";
  const url = new URL(base + "/authorize");
  const params = { response_type: "code", client_id: "client", code_challenge: "x".repeat(43), code_challenge_method: "S256",
    redirect_uri: "http://127.0.0.1:12345/callback", state: "a".repeat(64), resource: base + "/mcp" };
  url.search = new URLSearchParams(params).toString();
  expect(mcpChallenge(base, url.href)).toBe(true);
  for (const bad of [url.href + "&state=duplicate", url.href + "#extra", url.href.replace("/authorize", "/other"),
    url.href.replace("example.invalid", "example.invalid.user"), url.href.replace("https:", "http:"),
    url.href.replace("https://", "https://user@"), "file:///etc/hosts", "javascript:alert(1)"]) {
    expect(mcpChallenge(base, bad)).toBe(false);
  }
  const patches: Record<string, string>[] = [{ redirect_uri: "https://example.invalid/callback" }, { redirect_uri: "http://127.0.0.1:9000/other" },
    { resource: "https://other.invalid/mcp" }, { state: "bad" }, { code_challenge_method: "plain" }, { extra: "value" }];
  for (const patch of patches) {
    url.search = new URLSearchParams({ ...params, ...patch }).toString();
    expect(mcpChallenge(base, url.href)).toBe(false);
  }
});

native("MCP native CLI exchanges a loopback grant only after explicit user action, preserves siblings and logs out offline", async () => {
  await fixture(async (send, f, auth, file, endpoint, app) => {
    const view = await send("mcpAuthRead");
    for (const values of [{ receipt: view.receipt }, { ...decision(view), confirmed: false },
      { ...decision(view), origin: auth.origin }, { ...decision(view), url: auth.url }]) await send("mcpLogin", values, 400);
    await send("mcpLogout", decision(view), 409);
    const flow = await authorize(send, auth.origin);
    expect(await readFile(file, "utf8")).toBe(sibling);
    await send("mcpLoginSave", flow, 400);
    await send("mcpLoginSave", { ...flow, confirmed: false }, 400);
    await send("mcpLoginPoll", { flowId: crypto.randomUUID() }, 409);
    expect((await send("mcpLoginSave", { ...flow, confirmed: true })).stage).toBe("complete");
    await send("mcpLoginSave", { ...flow, confirmed: true }, 409);
    const contents = await Bun.file(file).json();
    expect(contents["mcp__test_login|" + auth.url].tokens.access_token).toBe("loopback-only-access");
    expect(await readFile(file, "utf8")).toContain("123456789123456789");
    const logout = await send("mcpAuthRead");
    expect(logout.present).toBe(true);
    const projected = JSON.stringify([view, logout, await app.api(endpoint.slice(0, -8))]);
    for (const privateValue of ["loopback-only-access", "loopback-only-refresh", "never-expose", "!never-run", f.profile]) {
      expect(projected).not.toContain(privateValue);
    }
    const before = [...auth.requests];
    await send("mcpLogin", decision(logout), 409);
    await send("mcpLogout", { receipt: logout.receipt }, 400);
    expect((await send("mcpLogout", decision(logout))).stage).toBe("complete");
    expect(await readFile(file, "utf8")).toBe(sibling);
    expect(auth.requests).toEqual(before);
    await send("mcpLogout", decision(logout), 409);
  });
}, 35_000);

native("MCP grants are bound to a direct local session and discarded when it closes before saving", async () => {
  await fixture(async (send, f, auth, file, endpoint, app) => {
    const siblingSession = record((await app.api("sessions", { cwd: f.cwd, name: "Sibling" })).session);
    const siblingEndpoint = "sessions/" + siblingSession.id + "/provider-actions";
    const { revision } = await app.api(endpoint, { action: "mcpRead" });
    const input = { action: "mcpAuthRead", name, revision };
    const post = (data: WireObject, extra: Record<string, string> = {}) => fetch(new URL("/api/" + endpoint, app.url), {
      method: "POST", body: JSON.stringify(data), headers: { "Content-Type": "application/json", Origin: app.url.origin,
        "X-OmO-Token": String(app.bootstrap.token), ...extra },
    });
    for (const [key, value] of [["Origin", ""], ["Via", "proxy"], ["X-OmO-Token", "wrong"]]) {
      expect((await post(input, { [key]: value })).status).toBe(403);
    }
    const read = await post(input);
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("no-store");
    const grant = { action: "mcpLogin", name, revision, ...decision(record(await read.json())) };
    await app.api(siblingEndpoint, grant, 409);
    expect((await post(grant, { Via: "proxy" })).status).toBe(403);
    const pending = await post(grant);
    expect(pending.status).toBe(200);
    expect(pending.headers.get("cache-control")).toBe("no-store");
    const view = record(await pending.json());
    expect(mcpChallenge(auth.origin, view.url)).toBe(true);
    const poll = { action: "mcpLoginPoll", name, revision, flowId: view.flowId };
    await app.api(siblingEndpoint, poll, 409);
    await app.api(siblingEndpoint, { ...poll, action: "mcpLoginCancel" }, 409);
    expect((await fetch(String(view.url))).status).toBe(200);
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await send("mcpLoginPoll", { flowId: view.flowId })).stage === "authorized") { ready = true; break; }
      await Bun.sleep(50);
    }
    expect(ready).toBe(true);
    const save = { ...poll, action: "mcpLoginSave", confirmed: true };
    await app.api(siblingEndpoint, save, 409);
    expect((await post(save, { Via: "proxy" })).status).toBe(403);
    await app.api(endpoint.replace("/provider-actions", "/actions"), { action: "close" });
    expect((await app.api(siblingEndpoint, input)).present).toBe(false);
    expect(await readFile(file, "utf8")).toBe(sibling);
  });
}, 30_000);

native("MCP authorization refuses redirected discovery and ambiguous credentials, never overwrites concurrent sign-in", async () => {
  await fixture(async (send, f, auth, file) => {
    const other = authorizationFixture();
    try {
      auth.useOtherOrigin(other.origin);
      await send("mcpLogin", decision(await send("mcpAuthRead")), 503);
      expect(other.requests).toHaveLength(0);
      expect(await readFile(file, "utf8")).toBe(sibling);
      auth.useOtherOrigin("");
    } finally { other.stop(); }
    for (const name of ["custom", "path", "provider", "dynamic", "unknown"]) await send("mcpAuthRead", { name }, 503);
    expect(auth.requests).not.toContain("POST /token");
    const { flow } = await begin(send, auth.origin);
    expect((await send("mcpLoginPoll", flow)).stage).toBe("pending");
    await send("mcpLoginSave", { ...flow, confirmed: true }, 409);
    expect((await send("mcpLoginCancel", flow)).stage).toBe("canceled");
    await send("mcpLoginPoll", flow, 409);
    expect(await readFile(file, "utf8")).toBe(sibling);
    const ready = await authorize(send, auth.origin);
    const existing = JSON.stringify({ ["mcp__test_login|" + auth.url]: { serverUrl: auth.url, tokens: { access_token: "replacement" } } });
    await writeFile(file, existing);
    await send("mcpLoginSave", { ...ready, confirmed: true }, 409);
    expect(await readFile(file, "utf8")).toBe(existing);
    const logout = await send("mcpAuthRead");
    await writeFile(file, existing + "\n");
    await send("mcpLogout", decision(logout), 409);
    expect(await readFile(file, "utf8")).toBe(existing + "\n");
    const legacy = JSON.stringify({ [auth.url]: { tokens: { access_token: "legacy" } } });
    await writeFile(file, legacy);
    await send("mcpAuthRead", {}, 503);
    expect(await readFile(file, "utf8")).toBe(legacy);
    const previous = file + ".old";
    await rename(file, previous);
    await symlink(previous, file);
    await send("mcpAuthRead", {}, 503);
    await unlink(file);
    await rename(previous, file);
    await chmod(file, 0o644);
    await send("mcpAuthRead", {}, 503);
    expect(await readFile(file, "utf8")).toBe(legacy);
    await Bun.write(join(f.cwd, ".pi/mcp.json"), "{}");
    await send("mcpAuthRead", {}, 409);
  });
}, 40_000);
