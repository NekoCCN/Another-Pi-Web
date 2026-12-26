import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { loopback } from "./loopback.ts";
import { http } from "./http.ts";

const native = test.skipIf(!Bun.which("pi") || process.platform === "win32");
let fixture: Awaited<ReturnType<typeof loopback>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

const bash = (cwd: string, command: string, excludeFromContext = true) =>
  ({ action: "bash", clientMessageId: crypto.randomUUID(), cwd, command, excludeFromContext, confirm: true });
async function current(read: () => Promise<WireObject>, accept = (job: WireObject) => job.running === false) {
  for (let i = 0; i < 120; i++) {
    const job = record(record((await read()).shell).current);
    if (accept(job)) return job;
    await Bun.sleep(35);
  }
  throw new Error("Shell did not reach its expected state");
}

native("User shell rejects unconfirmed, out-of-scope, disabled and conflicting commands", async () => {
  const f = fixture = await loopback(undefined, { allowShell: true });
  const s = await f.open();
  const run = (fields: WireObject) => s.request("provider_action", fields);
  const valid = bash(f.cwd, "printf normal");
  expect((await s.request("provider_options")).shell).toMatchObject({ enabled: true, available: true });
  for (const change of [{ confirm: false }, { command: "" }, { command: "x".repeat(8193) },
    { command: "printf \u0000" }, { clientMessageId: "x" }, { excludeFromContext: undefined }]) {
    await expect(run({ ...valid, ...change })).rejects.toMatchObject({ code: "invalid_input" });
  }
  await expect(run({ ...valid, cwd: f.root })).rejects.toMatchObject({ code: "workspace_changed" });
  for (const mode of ["chat", "plan", "read"]) {
    await s.request("provider_mode", { value: mode });
    expect((await s.request("provider_options")).shell).toMatchObject({ available: false });
    await expect(run(valid)).rejects.toMatchObject({ code: "shell_unavailable" });
  }
  await s.request("provider_configure", { activeTools: ["read"] });
  await expect(run(valid)).rejects.toMatchObject({ code: "shell_unavailable" });
  const child = await f.open({ isChild: true });
  expect((await child.request("provider_options")).shell).toEqual({ enabled: false, available: false });
  await expect(child.request("provider_action", valid)).rejects.toMatchObject({ code: "shell_disabled" });
  expect(f.requests).toHaveLength(0);
}, 20_000);

native("Shell streams to its session, limits output, respects context choice, prevents repeats and stops by id", async () => {
  const f = fixture = await loopback(undefined, { allowShell: true });
  const s = await f.open();
  const read = () => s.request("provider_options");
  const run = (fields: WireObject) => s.request("provider_action", fields);
  const original = bash(f.cwd, "printf x >> count.txt; printf excluded-text");
  const first = await run(original);
  expect(first.started).toBe(true);
  expect(await run(original)).toMatchObject({ id: first.id, duplicate: true });
  await expect(run({ ...original, command: "printf other" })).rejects.toMatchObject({ code: "client_message_id_conflict" });
  expect(await current(read)).toMatchObject({ output: "excluded-text", exitCode: 0, cancelled: false, excludeFromContext: true });
  expect(await readFile(join(f.cwd, "count.txt"), "utf8")).toBe("x");
  await run(bash(f.cwd, "printf '%018000d' 1"));
  const clipped = await current(read);
  expect(clipped.truncated).toBe(true);
  expect(String(clipped.output).length).toBe(16_000);
  const saved = record(array((await s.request("get_messages")).messages).at(-1));
  expect(saved.truncated).toBe(true);
  expect(saved.output).toBe(clipped.output);
  await run(bash(f.cwd, "printf visible-text", false));
  expect(await current(read)).toMatchObject({ output: "visible-text", excludeFromContext: false });
  const pending = await run(bash(f.cwd, "printf progress; sleep 10"));
  const live = await current(read, job => String(job.output).includes("progress"));
  expect(live.running).toBe(true);
  expect((await s.request("get_state")).isBashRunning).toBe(true);
  expect((await s.request("extension_request", { name: "omo.terminal.background.get" })).activeCount).toBe(1);
  await expect(run(bash(f.cwd, "printf duplicate"))).rejects.toMatchObject({ code: "session_busy" });
  await expect(s.request("prompt", { message: "blocked" })).rejects.toMatchObject({ code: "session_busy" });
  await expect(s.request("release_session")).rejects.toMatchObject({ code: "session_busy" });
  await expect(run({ action: "abortBash", cwd: f.cwd, id: first.id })).rejects.toMatchObject({ code: "shell_changed" });
  expect(await run({ action: "abortBash", cwd: f.cwd, id: pending.id })).toMatchObject({ stopping: true });
  expect(await current(read)).toMatchObject({ running: false, cancelled: true });
  expect((await s.request("get_state")).isBashRunning).toBe(false);
  const settled = f.next("agent_settled");
  await s.request("prompt", { message: "Use the included terminal output only" });
  await settled;
  expect(JSON.stringify(f.requests[0].messages)).toContain("visible-text");
  expect(JSON.stringify(f.requests[0].messages)).not.toContain("excluded-text");
  expect(JSON.stringify((await s.request("get_messages")).messages)).toContain("excluded-text");
  expect(f.requests).toHaveLength(1);
}, 20_000);

native("Direct user commands remain disabled on a normal launch, even with a valid confirmation", async () => {
  const f = fixture = await loopback();
  const s = await f.open();
  expect((await s.request("provider_options")).shell).toEqual({ enabled: false, available: false });
  await expect(s.request("provider_action", bash(f.cwd, "printf disabled"))).rejects.toMatchObject({ code: "shell_disabled" });
  await expect(s.request("bash", { command: "printf disabled" })).rejects.toMatchObject({ code: "unknown_command" });
  await expect(s.request("abort_bash")).rejects.toMatchObject({ code: "unknown_command" });
  expect((await s.request("get_messages")).messages).toEqual([]);
  expect(f.requests).toHaveLength(0);
}, 10_000);

native("Shell HTTP requires direct local access, valid confirmation, idle session and the exact running id", async () => {
  const f = fixture = await loopback();
  const app = await http(f, { ANOTHER_PI_WEB_ALLOW_SHELL: "1" });
  const { api, url, bootstrap } = app;
  try {
    const create = async () => "sessions/" + String(record((await api("sessions", { cwd: f.cwd })).session).id);
    const first = await create(), second = await create();
    const action = first + "/provider-actions";
    const valid = bash(f.cwd, "printf progress; sleep 10");
    const path = new URL("/api/" + action, url);
    const post = (headers: Record<string, string>, body = valid) => fetch(path, {
      method: "POST", headers: {
        Origin: url.origin, "X-OmO-Token": String(bootstrap.token), "Content-Type": "application/json", ...headers,
      }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
    });
    expect((await api(first + "/provider")).shell).toMatchObject({ enabled: true, available: true });
    expect(await api(action, {}, 400)).toHaveProperty("code");
    expect(await api(action, { ...valid, confirm: undefined }, 400)).toHaveProperty("code");
    const raw = { method: "POST", headers: { Host: url.host, "X-OmO-Token": String(bootstrap.token),
      "Content-Type": "application/json" }, body: JSON.stringify(valid) };
    expect((await fetch(path, raw)).status).toBe(403);
    expect((await app.internal(new Request(path, { ...raw, headers: { ...raw.headers, Origin: url.origin } }))).status).toBe(403);
    const refused: Record<string, string>[] = [{ Host: "unrelated.invalid" }, { Origin: "https://unrelated.invalid" },
      { Origin: "" }, { "X-OmO-Token": "" }, { "X-OmO-Token": "invalid" },
      { Forwarded: "host=proxy.invalid" }, { "X-Forwarded-For": "192.0.2.1" }, { "X-Forwarded-Host": "proxy.invalid" },
      { "X-Real-IP": "192.0.2.1" }, { "X-Forwarded-Proto": "https" }, { Via: "1.1 proxy.invalid" }];
    for (const headers of refused) {
      expect((await post(headers)).status, JSON.stringify(headers)).toBe(403);
    }
    expect(record((await api(first + "/provider")).shell).current).toBeUndefined();
    const job = await api(action, valid);
    const read = () => api(first + "/provider");
    expect((await current(read, item => item.output === "progress")).id).toBe(job.id);
    const otherView = await fetch(new URL("/api/bootstrap", url));
    const otherToken = String(record(await otherView.json()).token);
    expect((await post({ "X-OmO-Token": otherToken }, bash(f.cwd, "printf overlap"))).status).toBe(409);
    const stop = { action: "abortBash", cwd: f.cwd, id: job.id };
    expect((await fetch(path, { ...raw, body: JSON.stringify(stop) })).status).toBe(403);
    expect(await api(second + "/provider-actions", stop, 409)).toMatchObject({ code: "shell_changed" });
    expect(await api(action, stop)).toMatchObject({ id: job.id, stopping: true });
    expect(await current(read)).toMatchObject({ cancelled: true });
    expect(await api(action, stop, 409)).toMatchObject({ code: "shell_changed" });
    for (const operation of ["provider", "provider-settings"]) {
      const settings = operation === "provider-settings";
      const forwarded = await fetch(new URL("/api/" + first + "/" + operation, url), {
        headers: { ...raw.headers, "X-Forwarded-For": "192.0.2.1", Origin: url.origin },
        ...(settings && { method: "POST", body: JSON.stringify({ askBeforeTools: true }) }),
      });
      expect(record(await forwarded.json()).shell).toEqual({ enabled: false, available: false });
    }
    expect((await api(second + "/provider")).shell).toEqual({ enabled: true, available: true });
    expect(f.requests).toHaveLength(0);
  } finally { await app.stop(); }
}, 25_000);

native("Explicit proxy and disabled web settings override inherited shell permission", async () => {
  const f = fixture = await loopback(undefined, { allowShell: true });
  const origin = "https://workbench.example.test";
  for (const webEnv of [{}, {
    ANOTHER_PI_WEB_PROXY_ORIGIN: origin, ANOTHER_PI_WEB_ALLOW_UNAUTHENTICATED: "1", ANOTHER_PI_WEB_ALLOW_SHELL: "1",
  }]) {
    const app = await http(f, webEnv);
    try {
      const route = "sessions/" + String(record((await app.api("sessions", { cwd: f.cwd })).session).id);
      expect((await app.api(route + "/provider")).shell).toEqual({ enabled: false, available: false });
      const action = route + "/provider-actions";
      const input = bash(f.cwd, "printf forbidden");
      expect(await app.api(action, input, 403)).toHaveProperty("code");
      if (webEnv.ANOTHER_PI_WEB_PROXY_ORIGIN) {
        const proxied = await fetch(new URL("/api/" + action, app.url), {
          method: "POST", headers: { Host: new URL(origin).host, Origin: origin,
            "X-OmO-Token": String(app.bootstrap.token), "Content-Type": "application/json" },
          body: JSON.stringify(input), signal: AbortSignal.timeout(5_000),
        });
        expect(proxied.status).toBe(403);
      }
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  }
}, 25_000);
