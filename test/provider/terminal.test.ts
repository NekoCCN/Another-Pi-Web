import { expect, test } from "bun:test";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, symlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { CliHistory } from "../../src/cli-history.ts";
import type { Engine } from "../../src/engine.ts";
import { SessionBranches, loadBranchSource } from "../../src/session-branches.ts";
import { discoverTerminalRegistry, registeredTerminal } from "../../src/terminal-registry.ts";
import { loopback } from "./loopback.ts";
import { http } from "./http.ts";
import { array, record } from "../../src/protocol.ts";
import { TerminalSessions } from "../../src/terminal-sessions.ts";

const live = test.skipIf(process.platform !== "linux" || !Bun.which("pi") || !Bun.which("script"));

/** Launch actual interactive Pi on an isolated PTY. Do not send a conformance
 * probe or a single model call through the user's CLI profile. */
type Fixture = Awaited<ReturnType<typeof loopback>>;
async function start(options: { configure?: (f: Fixture) => Promise<void>; resume?: { f: Fixture; path: string } } = {}) {
  const f = options.resume?.f ?? await loopback();
  await options.configure?.(f);
  const terminal = new TerminalSessions(f.profile, [f.cwd], () => {});
  const child = Bun.spawn(["script", "-qec",
    'stty rows 48 cols 120; exec pi --no-approve --tui-mode regular -e "$TERMINAL_EXTENSION"' +
      (options.resume ? ' --session "$TERMINAL_FILE"' : ""), "/dev/null"], {
    cwd: f.cwd, env: { ...f.env, TMPDIR: process.env.TMPDIR, TERM: "xterm-256color",
      TERMINAL_FILE: options.resume?.path,
      TERMINAL_EXTENSION: resolve(import.meta.dir, "../../native/web-pi-terminal.mjs") },
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  let output = "";
  void (async () => {
    const decoder = new TextDecoder();
    const reader = child.stdout.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      output = (output + decoder.decode(value, { stream: true })).slice(-16_384);
    }
  })();
  async function wait<T>(check: () => Promise<T | undefined>, timeout = 6_000): Promise<T> {
    const start = Date.now();
    while (Date.now() - start < timeout && child.exitCode === null) {
      const value = await check();
      if (value !== undefined) return value;
      await Bun.sleep(35);
    }
    throw new Error("Interactive Pi did not reach expected state: " + stripVTControlCharacters(output).slice(-1800));
  }
  async function quit() {
    if (child.exitCode === null) {
      child.stdin.write("\u0003\u0003");
      await child.stdin.flush();
      await Promise.race([child.exited, Bun.sleep(1_500)]);
      if (child.exitCode === null) child.kill();
    }
    await child.exited;
  }
  return { f, child, terminal, wait, quit, output: () => stripVTControlCharacters(output), async close() {
    terminal.stop();
    await quit();
    if (!options.resume) await f.close();
  } };
}

live("interactive Pi opts in to scoped observation, attachment, text delivery and detach", async () => {
  const host = await start();
  const { f, child, terminal, wait } = host;
  try {
    const { id } = await wait(async () => (await terminal.list()).sessions[0]);
    expect(await terminal.follow()).toMatchObject({ status: "ok", session: { cwd: f.cwd } });
    const hidden = new TerminalSessions(f.profile, [f.root], () => {});
    expect((await hidden.list()).sessions).toEqual([]);
    hidden.stop();
    const owner = await terminal.historyOwnersDetailed();
    expect(owner.cause).toBe("ok");
    expect(owner.owners).toHaveLength(1);
    const input = { message: "Hello 终端", mode: "prompt", clientMessageId: "terminal-input" } as const;
    await expect(terminal.input(id, input)).rejects.toMatchObject({ code: "terminal_not_attached" });
    expect((await terminal.attach(id)).session.attached).toBe(true);
    expect(await terminal.input(id, input)).toMatchObject({ disposition: "started", duplicate: false });
    expect(await terminal.input(id, input)).toMatchObject({ disposition: "started", duplicate: true });
    const answer = await wait(async () => {
      const result = await terminal.snapshot(id);
      if (!result.state.running && result.messages.at(-1)?.role === "assistant") return result;
    });
    expect(answer.messages.map(message => message.content)).toEqual([input.message, "你好，Pi!"]);
    expect(f.requests).toHaveLength(1);
    const source = await terminal.branchIdentity(id);
    expect(owner.owners?.[0].nativeId).toBe(source.nativeSessionId);
    expect(source.cwd).toBe(f.cwd);
    const history = new CliHistory(f.profile, [f.cwd]);
    const active = await history.branchSource(source.nativeSessionId, source.cwd);
    const raw = await readFile(active.sourcePath, "utf8");
    const branch = await loadBranchSource({ ...active, leafId: source.leafId });
    const engine = { request: f.provider.request.bind(f.provider), requestExisting: f.provider.request.bind(f.provider),
      capabilities: new Set(["entries_tail"]) } as unknown as Engine;
    const branches = new SessionBranches(engine, () => false);
    const area = join(f.root, "scratch");
    await mkdir(area, { mode: 0o700 });
    const copy = await branches.prepare(area, branch, { kind: "clone" });
    if (copy.cancelled) throw new Error("Unexpected clone cancellation");
    expect(copy.transcript).toContain(input.message);
    const first = branches.options(branch).forkMessages[0];
    const fork = await branches.prepare(area, branch, { kind: "fork", entryId: first.entryId });
    if (fork.cancelled) throw new Error("Unexpected fork cancellation");
    expect(fork.editorText).toBe(input.message);
    expect(fork.transcript).not.toContain(input.message);
    expect(await readFile(active.sourcePath, "utf8")).toBe(raw);
    expect(await terminal.detach(id)).toEqual({ detached: true });
    expect(child.exitCode).toBeNull();
    expect((await terminal.list()).sessions[0]).toMatchObject({ id, attached: false });
    await host.quit();
    expect((await terminal.list()).sessions).toEqual([]);
    expect(await readdir(join(f.profile, "rpc-host-daemon"))).toEqual([]);
  } finally { await host.close(); }
}, 20_000);

live("TUI protects active turns, sends follow-up and steering, interrupts and stays open", async () => {
  const host = await start();
  const { f, terminal, wait } = host;
  const paused = Promise.withResolvers<string>(), final = Promise.withResolvers<string>();
  try {
    const { id } = await wait(async () => (await terminal.list()).sessions[0]);
    await terminal.attach(id);
    f.replies.push(paused.promise, "follow-up received", final.promise);
    const sent = f.next("request");
    const send = { mode: "prompt", message: "one", clientMessageId: "one" } as const;
    expect((await terminal.input(id, send)).disposition).toBe("started");
    await sent;
    const { state } = await terminal.snapshot(id);
    expect(state.running).toBe(true);
    await expect(terminal.branchIdentity(id)).rejects.toMatchObject({ code: "terminal_busy" });
    await expect(terminal.interrupt(id, "12345")).rejects.toMatchObject({ code: "turn_conflict" });
    await expect(terminal.input(id, { ...send, clientMessageId: "two" })).rejects.toMatchObject({ code: "session_busy" });
    const follow = { mode: "follow_up", message: "then", clientMessageId: "two" } as const;
    expect((await terminal.input(id, follow)).disposition).toBe("queued");
    const next = f.next("request");
    paused.resolve("first response");
    await next;
    await wait(async () => {
      const result = await terminal.snapshot(id);
      if (!result.state.running && result.messages.at(-1)?.content === "follow-up received") return result;
    });
    const later = f.next("request");
    await terminal.input(id, { ...send, clientMessageId: "three", message: "third" });
    await later;
    const token = (await terminal.snapshot(id)).state.turnId!;
    expect(token).not.toBe(state.turnId);
    await expect(terminal.input(id, { mode: "steer", message: "more", clientMessageId: "four", expectedTurnId: state.turnId! }))
      .rejects.toMatchObject({ code: "turn_conflict" });
    expect((await terminal.input(id, { mode: "steer", message: "more", clientMessageId: "four", expectedTurnId: token }))
      .disposition).toBe("queued");
    expect(await terminal.interrupt(id, token)).toEqual({ interrupted: true, turnId: token });
    await wait(async () => (await terminal.snapshot(id)).state.running ? undefined : true);
    expect(f.requests).toHaveLength(3);
    expect(host.child.exitCode).toBeNull();
  } finally {
    paused.resolve("done");
    final.resolve("done");
    await host.close();
  }
}, 20_000);

live("TUI authenticates local streams before parsing, restricts attachments and rejects direct commands", async () => {
  const host = await start();
  const { f, terminal, wait } = host;
  try {
    const { id } = await wait(async () => (await terminal.list()).sessions[0]);
    const registry = (await discoverTerminalRegistry(f.profile))!;
    const { endpoint: { socket }, secret } = (await registeredTerminal(registry, registry.names[0]))!;
    for (const [path, mode] of [[registry.directory, 0o700], [socket, 0o600], [socket + ".secret", 0o600]] as const) {
      expect((await lstat(path)).mode & 0o777).toBe(mode);
    }
    const malformed = createConnection({ path: socket });
    await once(malformed, "connect");
    let leaked = false;
    malformed.on("data", () => { leaked = true; });
    malformed.write(Buffer.concat([Buffer.alloc(32), Buffer.from('{"id":"web-1","type":"list_sessions","observe":true}\n')]));
    await once(malformed, "close", { signal: AbortSignal.timeout(2_000) });
    expect(leaked).toBe(false);
    const observer = createConnection({ path: socket });
    await once(observer, "connect");
    try {
      observer.write(secret.subarray(0, 11));
      await Bun.sleep(35);
      observer.write(Buffer.concat([secret.subarray(11), Buffer.from('{"id":"web-2","type":"prompt","message":"bad"}\n')]));
      const [denied] = await once(observer, "data", { signal: AbortSignal.timeout(2_000) });
      expect(JSON.parse(denied.toString())).toMatchObject({ success: false, errorCode: "session_not_attached" });
      observer.write('{"id":"web-3","type":"bash","command":"echo bad"}\n');
      await once(observer, "close", { signal: AbortSignal.timeout(2_000) });
    } finally { observer.destroy(); }
    await terminal.attach(id);
    for (const message of ["/exit", "$HOME", "!echo test"]) {
      await expect(terminal.input(id, { mode: "prompt", message, clientMessageId: "reject" })).rejects.toMatchObject({ status: expect.any(Number) });
    }
    expect(f.requests).toHaveLength(0);
    expect((await terminal.snapshot(id)).messages).toEqual([]);
  } finally { await host.close(); }
}, 20_000);

live("symlinked terminal registry fails closed without disabling interactive Pi", async () => {
  const host = await start({ configure: async f => {
    const target = join(f.root, "other");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, join(f.profile, "rpc-host-daemon"));
  } });
  try {
    await host.wait(async () => host.output().includes("无法共享") ? true : undefined);
    expect(await readdir(join(host.f.root, "other"))).toEqual([]);
    expect((await host.terminal.list()).sessions).toEqual([]);
    expect(host.child.exitCode).toBeNull();
  } finally { await host.close(); }
}, 20_000);

live("Public CLI HTTP routes follow, attach, branch, interrupt and disconnect an actual TUI", async () => {
  const host = await start();
  const { f, wait } = host;
  const app = await http(f).catch(async error => { await host.close(); throw error; });
  const { api } = app;
  const paused = Promise.withResolvers<string>();
  const afterFollow = Promise.withResolvers<string>();
  try {
    const { id } = await wait(async () => {
      const listing = await api("cli-live");
      const first = array(listing.sessions)[0];
      if (first) return record(first);
    });
    expect(String(id)).toMatch(/^[0-9a-f]{64}$/);
    const path = "cli-live/" + String(id);
    expect(await api("cli-follow")).toMatchObject({ status: "ok", session: { cwd: f.cwd, running: false } });
    expect(await api(path, undefined, 409)).toMatchObject({ code: "terminal_not_attached" });
    const actions = path + "/actions";
    const connect = await api(actions, { action: "connect" });
    expect(connect.session).toMatchObject({ attached: true });
    expect(JSON.stringify(connect)).not.toContain(f.profile);
    const prompt = { action: "input", mode: "prompt", message: "Live HTTP", clientMessageId: crypto.randomUUID() };
    expect(await api(actions, prompt)).toMatchObject({ disposition: "started" });
    const end = await wait(async () => {
      const result = await api(path);
      if (!record(result.state).running && array(result.messages).length === 2) return result;
    });
    expect(array(end.messages).map(message => record(message).content)).toEqual(["Live HTTP", "你好，Pi!"]);
    expect((await api("cli-follow")).messages).toEqual(end.messages);
    const history = await api("cli-history?cwd=" + encodeURIComponent(f.cwd));
    const historyID = record(array(history.sessions)[0]).id;
    expect(await api("cli-history/" + String(historyID) + "/resume", {}, 409)).toMatchObject({ code: "terminal_in_use" });
    const removal = await api("cli-history/delete", { confirm: true, ids: [historyID], cwd: f.cwd });
    expect(array(removal.results)[0]).toMatchObject({ status: "in_use" });
    expect(await api(path + "/branch-options")).toMatchObject({ canClone: true });
    const clone = await api(path + "/branches", { kind: "clone" });
    expect(clone.cancelled).not.toBe(true);
    expect(record(clone.session).active).toBe(true);
    f.replies.push(paused.promise, afterFollow.promise);
    const sent = f.next("request");
    await api(actions, { ...prompt, clientMessageId: crypto.randomUUID(), message: "Interrupt this turn" });
    await sent;
    const earlier = record((await api(path)).state).turnId;
    const follow = { ...prompt, clientMessageId: crypto.randomUUID(), message: "Then", mode: "follow_up" };
    expect(await api(actions, { ...follow, expectedTurnId: earlier }, 400)).toHaveProperty("code");
    expect(await api(actions, follow)).toMatchObject({ disposition: "queued" });
    const sentAgain = f.next("request");
    paused.resolve("earlier reply");
    await sentAgain;
    const token = record((await api(path)).state).turnId;
    expect(token).not.toBe(earlier);
    const steer = { ...prompt, clientMessageId: crypto.randomUUID(), message: "Now", mode: "steer" };
    expect(await api(actions, steer, 400)).toHaveProperty("code");
    expect(await api(actions, { ...steer, expectedTurnId: earlier }, 409)).toMatchObject({ code: "turn_conflict" });
    expect(await api(actions, { ...steer, expectedTurnId: token })).toMatchObject({ disposition: "queued" });
    expect(await api(actions, { action: "stop", expectedTurnId: token })).toMatchObject({ interrupted: true, turnId: token });
    expect(await api(actions, { action: "disconnect" })).toMatchObject({ detached: true });
    expect(host.child.exitCode).toBeNull();
    expect(f.requests).toHaveLength(3);
  } finally { paused.resolve("done"); afterFollow.resolve("done"); await app.stop(); await host.close(); }
}, 25_000);

live("Web handoff cannot resume in parallel with a registered terminal, then reopens its new text after exit", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const { api } = app;
  let host: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const session = record((await api("sessions", { cwd: f.cwd, name: "交接" })).session);
    const route = "sessions/" + String(session.id);
    const { command } = await api(route + "/handoff", {});
    const catalog = new CliHistory(f.profile, [f.cwd]);
    const prior = (await catalog.listWithIds()).sessions[0];
    const { sourcePath } = await catalog.branchSource(prior.nativeSessionId, f.cwd);
    expect(String(command)).toContain(sourcePath);
    host = await start({ resume: { f, path: sourcePath } });
    const { id } = await host.wait(async () => (await host!.terminal.list()).sessions[0]);
    const reopen = { action: "resume" };
    expect(await api(route + "/actions", reopen, 409)).toMatchObject({ code: "terminal_in_use" });
    const history = await api("cli-history");
    const row = record(array(history.sessions)[0]);
    expect(await api("cli-history/" + String(row.id) + "/resume", {}, 409)).toMatchObject({ code: "terminal_in_use" });
    // Local TUI input, without attaching a browser client.
    const sent = f.next("request");
    host.child.stdin.write("local terminal text\r");
    await host.child.stdin.flush();
    await sent;
    await host.wait(async () => {
      const page = await api("cli-follow");
      if (record(page.session).running === false && array(page.messages).length === 2) return true;
    });
    expect((await host.terminal.list()).sessions).toMatchObject([{ id, attached: false }]);
    await host.quit();
    expect((await api(route + "/actions", reopen)).session).toMatchObject({ active: true });
    expect(JSON.stringify(await api(route))).toContain("local terminal text");
    expect(f.requests).toHaveLength(1);
  } finally { await host?.close(); await app.stop(); await f.close(); }
}, 25_000);

live("Switching sessions in the physical TUI invalidates the browser attachment and its turn tokens", async () => {
  const host = await start();
  const { terminal, wait, child } = host;
  try {
    const original = await wait(async () => (await terminal.list()).sessions[0]);
    await terminal.attach(original.id);
    child.stdin.write("/new\r");
    await child.stdin.flush();
    const replacement = await wait(async () => {
      const sessions = (await terminal.list()).sessions;
      if (sessions.length === 1 && sessions[0].id !== original.id) return sessions[0];
    });
    await expect(terminal.snapshot(original.id)).rejects.toMatchObject({ code: "terminal_not_found" });
    expect(replacement.attached).toBe(false);
    expect((await terminal.attach(replacement.id)).messages).toEqual([]);
    expect(host.f.requests).toHaveLength(0);
  } finally { await host.close(); }
}, 15_000);
