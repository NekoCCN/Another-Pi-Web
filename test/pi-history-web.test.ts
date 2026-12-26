import { expect, test } from "bun:test";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { array, record, type WireObject } from "../src/protocol.ts";
import { sessionDirName } from "../src/cli-history.ts";
import { claimPiJournal } from "../native/web-pi-history.mjs";
import { http } from "./provider/http.ts";
import { loopback } from "./provider/loopback.ts";

type Fixture = Awaited<ReturnType<typeof loopback>>;
type Api = Awaited<ReturnType<typeof http>>["api"];
const live = test.skipIf(process.platform !== "linux" || !Bun.which("pi"));
const rows = (value: unknown) => array(value).map(record);
const scope = (cwd: string) => "cli-history?cwd=" + encodeURIComponent(cwd);
const remove = (api: Api, cwd: string, id: string) => api("cli-history/delete", { cwd, confirm: true, ids: [id] });
const overviewDelete = (api: Api, id: string) => api("session-overview/delete", { confirm: true, ids: [id] });

async function withWorkbench(check: (fixture: Fixture, api: Api) => Promise<void>) {
  const f = await loopback();
  try {
    const app = await http(f);
    try { await check(f, app.api); }
    finally { await app.stop(); }
  } finally { await f.close(); }
}

// Create a cold journal with the unmodified CLI. No workbench extension or
// synthetic session contents. The only model endpoint is the loopback fixture.
async function cold(f: Fixture, cwd = f.cwd) {
  const rpc = Bun.spawn([f.command[0], "--mode", "rpc", "--no-approve", "--provider", "loopback", "--model", "reasoner"], {
    cwd, env: f.env, stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 9000,
  });
  try {
    const reader = rpc.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const send = async (type: string, fields: WireObject = {}) => {
      rpc.stdin.write(JSON.stringify({ id: type, type, ...fields }) + "\n");
      await rpc.stdin.flush();
    };
    await send("prompt", { message: "仅使用隔离的回环模型，保留这段历史。" });
    let carry = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Pi exited before saving the local journal.");
      const frames = (carry + value).split("\n");
      carry = frames.pop() ?? "";
      for (const line of frames) {
        if (!line) continue;
        const frame = JSON.parse(line);
        if (frame.type === "agent_end") await send("get_state");
        if (frame.type !== "response") continue;
        if (!frame.success) throw new Error("Pi RPC failed to produce a history fixture.");
        if (frame.id !== "get_state") continue;
        const path = String(frame.data.sessionFile);
        const id = String(frame.data.sessionId);
        expect(dirname(path)).toBe(join(f.profile, "sessions", sessionDirName(cwd)));
        const bytes = await readFile(path);
        expect(JSON.parse(bytes.toString().split("\n")[0])).toMatchObject({ type: "session", version: 3, cwd, id });
        expect(bytes.toString()).toContain("你好，Pi!");
        return { path, id, bytes };
      }
    }
  } finally {
    if (rpc.exitCode === null) rpc.kill("SIGTERM");
    await rpc.exited;
  }
}

async function selection(api: Api, cwd: string) {
  const scoped = rows((await api(scope(cwd))).sessions);
  expect(scoped).toHaveLength(1);
  const groups = rows((await api("session-overview/groups")).groups);
  expect(groups).toMatchObject([{ cwd, sessionCount: 1 }]);
  const overview = rows((await api("session-overview/groups/" + groups[0].id + "/sessions")).sessions);
  expect(overview).toHaveLength(1);
  return { scoped: String(scoped[0].id), overview: String(overview[0].id) };
}

live("Pi CLI cold history is workspace-bound, quarantined by rename, and recoverable without replacing existing files", async () => {
  await withWorkbench(async (f, api) => {
    const other = join(f.root, "not authorized");
    await mkdir(other);
    const current = await cold(f);
    const foreign = await cold(f, other);
    const listed = rows((await api("cli-history")).sessions);
    expect(listed).toMatchObject([{ cwd: f.cwd }]);
    expect(await api(scope(other), undefined, 403)).toMatchObject({ code: "workspace_refused" });
    const { scoped, overview } = await selection(api, f.cwd);
    expect(scoped).toMatch(/^[a-f0-9]{64}$/u);
    expect(scoped).not.toBe(overview);
    expect(JSON.stringify(await api("cli-history/" + scoped))).toContain("你好，Pi!");
    expect(await api("cli-history/delete", { cwd: other, confirm: true, ids: [scoped] }, 403))
      .toMatchObject({ code: "workspace_refused" });
    await api("cli-history/delete", { cwd: f.cwd, confirm: false, ids: [scoped] }, 400);
    expect(await overviewDelete(api, scoped)).toEqual({ results: [{ id: scoped, status: "stale" }] });
    const info = await lstat(current.path, { bigint: true });
    expect(await remove(api, f.cwd, scoped)).toEqual({ results: [{ id: scoped, status: "deleted" }] });
    expect(await remove(api, f.cwd, scoped)).toEqual({ results: [{ id: scoped, status: "stale" }] });
    expect(await Bun.file(current.path).exists()).toBe(false);
    expect(await readFile(foreign.path)).toEqual(foreign.bytes);
    expect((await api(scope(f.cwd))).sessions).toEqual([]);
    expect((await api("session-overview/groups")).groups).toEqual([]);
    const bucket = dirname(current.path);
    expect(await readdir(bucket)).not.toContain("session-holders");
    const trash = join(bucket, ".another-pi-web-trash");
    const entries = await readdir(trash);
    expect(entries).toHaveLength(1);
    const slot = join(trash, entries[0]);
    expect((await lstat(slot)).mode & 0o777).toBe(0o700);
    const saved = join(slot, basename(current.path, ".jsonl") + ".trash");
    expect((await lstat(saved, { bigint: true })).ino).toBe(info.ino);
    expect(await readFile(saved)).toEqual(current.bytes);
    if (process.arch === "x64") {
      const removed = rows((await api("session-overview/removed")).sessions);
      expect(removed).toMatchObject([{ cwd: f.cwd, state: "ready", size: current.bytes.length }]);
      expect(JSON.stringify(removed)).not.toContain(current.id);
      expect(JSON.stringify(removed)).not.toContain(".trash");
      const request = { id: removed[0].id, confirm: true };
      expect(await api("session-overview/restore", request)).toEqual({ status: "restored" });
      expect(await readFile(current.path)).toEqual(current.bytes);
      const copy = await lstat(current.path, { bigint: true });
      expect(copy.ino).not.toBe(info.ino);
      expect(copy.nlink).toBe(1n);
      expect(copy.mode & 0o777n).toBe(0o600n);
      expect(await api("session-overview/restore", request)).toEqual({ status: "conflict" });
      expect(rows((await api("session-overview/removed")).sessions)).toMatchObject([{ state: "conflict" }]);
    } else await copyFile(saved, current.path, constants.COPYFILE_EXCL);
    await expect(copyFile(saved, current.path, constants.COPYFILE_EXCL)).rejects.toMatchObject({ code: "EEXIST" });
    const restored = await selection(api, f.cwd);
    const resumed = record((await api("cli-history/" + restored.scoped + "/resume", {})).session);
    expect(resumed.active).toBe(true);
    expect(JSON.stringify(await api("sessions/" + resumed.id))).toContain("你好，Pi!");
    expect(await readFile(saved)).toEqual(current.bytes);
    expect(f.requests).toHaveLength(2);
  });
}, 30_000);

live("a Pi RPC writer in another workbench and an active Web session both block deletion until release", async () => {
  await withWorkbench(async (f, api) => {
    const source = await cold(f);
    const prior = await selection(api, f.cwd);
    const remote = await f.open({ sessionPath: source.path, durableSessionId: source.id });
    expect(await remove(api, f.cwd, prior.scoped)).toMatchObject({ results: [{ status: "in_use" }] });
    expect(await overviewDelete(api, prior.overview)).toMatchObject({ results: [{ status: "in_use" }] });
    expect(await api("cli-history/" + prior.scoped + "/resume", {}, 409)).toMatchObject({ code: "session_held" });
    expect(await readFile(source.path)).toEqual(source.bytes);
    await remote.request("close_session");
    const session = record((await api("cli-history/" + prior.scoped + "/resume", {})).session);
    expect(session.active).toBe(true);
    expect(await remove(api, f.cwd, prior.scoped)).toMatchObject({ results: [{ status: "in_use" }] });
    expect(await overviewDelete(api, prior.overview)).toMatchObject({ results: [{ status: "in_use" }] });
    await api("sessions/" + session.id + "/handoff", {});
    const next = await selection(api, f.cwd);
    expect(await overviewDelete(api, next.overview)).toMatchObject({ results: [{ status: "deleted" }] });
    expect(await Bun.file(source.path).exists()).toBe(false);
    expect(f.requests).toHaveLength(1);
  });
}, 25_000);

live("replacing an authorized workspace invalidates a Pi overview selection and prevents both deletion routes", async () => {
  await withWorkbench(async (f, api) => {
    const source = await cold(f);
    const selected = await selection(api, f.cwd);
    await rename(f.cwd, f.cwd + "-old");
    await mkdir(f.cwd);
    expect(await api("cli-history/delete", { cwd: f.cwd, ids: [selected.scoped], confirm: true }, 403))
      .toMatchObject({ code: "workspace_refused" });
    expect(await overviewDelete(api, selected.overview)).toMatchObject({ results: [{ status: "unsafe" }] });
    expect(await readFile(source.path)).toEqual(source.bytes);
  });
}, 15_000);

test.skipIf(process.platform !== "linux" || !Bun.which("pi") || !Bun.which("script"))(
  "a registered Pi TUI protects a cold journal even before the browser attaches", async () => {
    await withWorkbench(async (f, api) => {
      const source = await cold(f);
      const selected = await selection(api, f.cwd);
      const child = Bun.spawn(["script", "-qec", 'stty rows 42 cols 100; exec pi --no-approve --tui-mode regular -e "$LINK" --session "$HISTORY"', "/dev/null"], {
        cwd: f.cwd, env: { ...f.env, TMPDIR: process.env.TMPDIR, TERM: "xterm-256color", HISTORY: source.path,
          LINK: resolve(import.meta.dir, "../native/web-pi-terminal.mjs") },
        stdin: "pipe", stdout: "ignore", stderr: "ignore", timeout: 15_000,
      });
      try {
        for (let n = 0; n < 80 && !rows((await api("cli-live")).sessions).length; n++) await Bun.sleep(60);
        expect(rows((await api("cli-live")).sessions)).toMatchObject([{ attached: false }]);
        expect(await remove(api, f.cwd, selected.scoped)).toMatchObject({ results: [{ status: "in_use" }] });
        expect(await overviewDelete(api, selected.overview)).toMatchObject({ results: [{ status: "in_use" }] });
        expect(await api("cli-history/" + selected.scoped + "/resume", {}, 409)).toMatchObject({ code: "terminal_in_use" });
        await expect(f.open({ sessionPath: source.path, durableSessionId: source.id })).rejects.toMatchObject({ code: "session_held" });
        expect(child.exitCode).toBeNull();
        expect(await readFile(source.path)).toEqual(source.bytes);
      } finally {
        if (child.exitCode === null) {
          child.stdin.write("\x03\x03");
          await child.stdin.flush();
          await Promise.race([child.exited, Bun.sleep(1800)]);
          if (child.exitCode === null) child.kill();
        }
        await child.exited;
      }
      const fresh = await selection(api, f.cwd);
      expect(await remove(api, f.cwd, fresh.scoped)).toMatchObject({ results: [{ status: "deleted" }] });
      expect(f.requests).toHaveLength(1);
    });
  }, 25_000);

const chrome = process.env.BUN_CHROME_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome-stable");
test.skipIf(process.platform !== "linux" || process.arch !== "x64" || !Bun.which("pi") || !chrome || typeof Bun.WebView !== "function")(
  "session overview restores an actual Pi journal, retains the backup, and allows cancel at narrow width", async () => {
    const f = await loopback();
    try {
      const source = await cold(f);
      const app = await http(f);
      try {
        await using browser = new Bun.WebView({
          backend: { type: "chrome", path: chrome ?? undefined, url: false }, width: 1100, height: 800,
        });
        await browser.navigate(app.url.href);
        const wait = (condition: string) => browser.evaluate(`new Promise((resolve, reject) => {
          const stop = performance.now() + 7000;
          function tick() {
            if (${condition}) return resolve(true);
            if (performance.now() > stop) return reject(Error(${JSON.stringify(condition)}));
            requestAnimationFrame(tick);
          }
          tick();
        })`);
        await wait('document.querySelector("#connection").dataset.state === "online"');
        await browser.click("#session-overview-button");
        await wait('document.querySelectorAll(".session-overview-folder").length === 1');
        await browser.click(".session-overview-folder");
        await wait('document.querySelector("#session-overview-tree input")');
        await browser.click("#session-overview-tree input");
        await browser.click("#session-overview-delete");
        await browser.click("#session-overview-apply");
        await wait('document.querySelector("#session-overview-status").dataset.removal === "done"');
        expect(await Bun.file(source.path).exists()).toBe(false);
        await browser.click("#session-overview-removed");
        await wait('document.querySelector("#session-overview-removed-list button")');
        await browser.resize(375, 620);
        const fits = (id: string) => browser.evaluate(`(() => {
          const d = document.getElementById(${JSON.stringify(id)});
          const r = d.getBoundingClientRect();
          return d.open && r.left >= 0 && r.right <= innerWidth && d.scrollWidth <= d.clientWidth + 1;
        })()`);
        expect(await fits("session-overview-removed-dialog")).toBe(true);
        await browser.click("#session-overview-removed-list button");
        await wait('document.activeElement.id === "session-overview-restore-cancel"');
        expect(await fits("session-overview-restore-confirm")).toBe(true);
        await browser.press("Escape");
        await wait('!document.querySelector("#session-overview-restore-confirm").open');
        expect(await Bun.file(source.path).exists()).toBe(false);
        await browser.click("#session-overview-removed-list button");
        await browser.click("#session-overview-restore-apply");
        await wait('document.querySelector("#session-overview-removed-list [data-status=restored]")');
        expect(await readFile(source.path)).toEqual(source.bytes);
        await browser.click("#session-overview-removed-refresh");
        await wait('document.querySelector("#session-overview-removed-list li") && !document.querySelector("#session-overview-removed-list button")');
        await browser.click("#session-overview-removed-back");
        await wait('document.querySelectorAll(".session-overview-folder").length === 1 && !document.querySelector(".session-overview-branch").open');
        await browser.click(".session-overview-folder");
        await wait('document.querySelector("#session-overview-tree input")');
        await browser.click("#session-overview-tree .session-overview-preview-button");
        await wait('document.querySelector("#session-overview-preview-messages").textContent.includes("你好，Pi!")');
        expect(f.requests).toHaveLength(1);
      } finally { await app.stop(); }
    } finally { await f.close(); }
  }, 30_000);

test.skipIf(process.platform !== "linux" || process.arch !== "x64" || !Bun.which("pi"))(
  "restoration rejects invalid grants, stale receipts, links, duplicate identities, concurrent writers and forged requests", async () => {
    const f = await loopback();
    try {
      const source = await cold(f);
      const app = await http(f);
      try {
        const { api } = app;
        const { overview } = await selection(api, f.cwd);
        expect(await overviewDelete(api, overview)).toMatchObject({ results: [{ status: "deleted" }] });
        const trash = join(dirname(source.path), ".another-pi-web-trash");
        const slot = join(trash, (await readdir(trash))[0]);
        const saved = join(slot, basename(source.path, ".jsonl") + ".trash");
        const route = "session-overview/restore";
        const list = async () => rows((await api("session-overview/removed")).sessions);
        const id = (await list())[0].id;
        const restore = (id: unknown) => api(route, { id, confirm: true });
        await api(route, { id, confirm: false }, 400);
        await api(route, { id, confirm: true, path: source.path }, 400);
        await api(route, { id: "../", confirm: true }, 400);
        await api(route + "?cwd=.", { id, confirm: true }, 400);
        expect(await restore(overview)).toEqual({ status: "stale" });
        const foreign = await fetch(new URL("/api/session-overview/removed", app.url), { headers: { Via: "test" } });
        expect(foreign.status).toBe(403);
        const claim = claimPiJournal(source.path, f.profile);
        if (claim.status !== "ok") throw new Error("Could not lock target");
        try { expect(await restore(id)).toEqual({ status: "in_use" }); }
        finally { claim.release(); }
        const duplicate = join(dirname(source.path), "other.jsonl");
        await writeFile(duplicate, source.bytes, { mode: 0o600 });
        expect(await restore(id)).toEqual({ status: "conflict" });
        await rm(duplicate);
        await symlink(saved, source.path);
        expect(await restore(id)).toEqual({ status: "conflict" });
        await rm(source.path);
        const moved = join(f.root, "saved");
        await rename(saved, moved);
        await symlink(moved, saved);
        expect(await list()).toEqual([]);
        expect(await restore(id)).toEqual({ status: "unsafe" });
        await rm(saved);
        await rename(moved, saved);
        expect(await restore(id)).toEqual({ status: "stale" });
        const fresh = (await list())[0].id;
        await rename(f.cwd, join(f.root, "previous-project"));
        await mkdir(f.cwd);
        expect(await restore(fresh)).toEqual({ status: "unsafe" });
        expect(await list()).toEqual([]);
        expect(await Bun.file(source.path).exists()).toBe(false);
        expect(await readFile(saved)).toEqual(source.bytes);
      } finally { await app.stop(); }
    } finally { await f.close(); }
  }, 20_000);
