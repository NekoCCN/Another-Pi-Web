import { expect, test } from "bun:test";
import { chmod, link, lstat, mkdir, readFile, readdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sessionDirName } from "../../src/cli-history.ts";
import { historyRecoverySupported } from "../../src/cli-history-recovery.ts";
import { array, record, WebError, type WireObject } from "../../src/protocol.ts";
import { header } from "../../src/provider/journal.ts";
import { inspectJsonl, MAX_JOURNAL_BYTES, prepareJsonl } from "../../src/provider/jsonl.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";

const live = test.skipIf(!Bun.which("pi"));
const imports = test.skipIf(!Bun.which("pi") || !historyRecoverySupported());
type Fixture = Awaited<ReturnType<typeof loopback>>;
type App = Awaited<ReturnType<typeof http>>;
const rows = (value: unknown) => array(value).map(record);
const jsonl = (...records: unknown[]) => records.map(row => JSON.stringify(row)).join("\n") + "\n";
const parse = (data: unknown) => String(data).trim().split("\n").map(line => record(JSON.parse(line)));
const timestamp = "2026-07-24T10:00:00.000Z";
const message = { type: "message", timestamp, id: "one", parentId: null, message: { role: "user", content: "hello", timestamp: 123 } };
const read = { action: "journalCheck" };
const full = { action: "exportJsonl", scope: "all", confirmed: true };

async function workbench(run: (f: Fixture, app: App, route: string, bucket: string) => Promise<void>, env?: NodeJS.ProcessEnv) {
  const f = await loopback();
  try {
    const app = await http(f, env);
    try {
      const { session } = await app.api("sessions", { cwd: f.cwd, name: "Pi JSONL" });
      await run(f, app, "sessions/" + record(session).id + "/provider", join(f.profile, "sessions", sessionDirName(f.cwd)));
    } finally { await app.stop(); }
  } finally { await f.close(); }
}

async function post(app: App, path: string, body: string, status: number, headers: Record<string, string> = {}) {
  const r = await fetch(new URL("/api/" + path, app.url), { method: "POST", body,
    headers: { "X-OmO-Token": String(app.bootstrap.token), Origin: app.url.origin, "Content-Type": "application/x-ndjson", ...headers } });
  expect(r.status).toBe(status);
  return record(await r.json());
}

test("Pi v3 preflight validates history and preserves entries while replacing header and Web permissions", () => {
  const cwd = "/tmp/project";
  const first = { ...header("source", cwd), parentSession: "/ignored", path: "/untrusted" };
  const change = { type: "context_edit", id: "two", parentId: "one", timestamp, targetId: "one", replacement: { content: "changed" } };
  const access = { type: "custom", id: "three", parentId: "two", timestamp,
    customType: "another-pi-web.settings", data: { mode: "standard", askBeforeTools: false, activeTools: ["bash"] } };
  const original = jsonl(first, message, change, access);
  const prepared = prepareJsonl(Buffer.from(original), cwd);
  expect(prepared.summary).toMatchObject({ sourceId: "source", branches: 1, messages: 1, entries: 3 });
  const copy = parse(prepared.output);
  expect(copy[0]).toMatchObject({ id: prepared.id, cwd, version: 3 });
  expect(copy[0]).not.toHaveProperty("parentSession");
  expect(copy[0]).not.toHaveProperty("path");
  expect(copy.slice(1, 4)).toEqual([message, change, access]);
  expect(copy[4]).toMatchObject({ parentId: "three", data: { mode: "read", askBeforeTools: true } });
  expect(copy[5]).toMatchObject({ type: "session_info", parentId: copy[4].id, name: prepared.name });
  expect(prepared.id).not.toBe(first.id);
  expect(prepareJsonl(Buffer.from(original), cwd).id).not.toBe(prepared.id);
  for (const data of ["", "{", jsonl({ ...first, version: 2 }), jsonl({ ...first, id: "../wrong" }), jsonl(first, first),
    jsonl(first, message, message), jsonl(first, { ...message, parentId: "later" }), jsonl(first, { ...message, id: "bad/id" }),
    jsonl(first, { ...message, timestamp: "invalid" }), jsonl(first, { ...message, type: "unknown" }),
    jsonl(first, { ...message, message: { role: "user", content: [{ type: "toolCall" }], timestamp: 0 } }),
    jsonl(first, { ...message, message: { role: "assistant", content: [] } }),
    jsonl(first, message, { ...change, targetId: "missing" }), jsonl(first, message, { ...change, replacement: "bad" }),
    jsonl(first, message, { ...change, type: "compaction", firstKeptEntryId: "missing", summary: "s", tokensBefore: 5 }),
    jsonl(first, message).replace('"one"', '"one","__proto__":{}'), original + "{",
  ]) expect(() => prepareJsonl(Buffer.from(data), cwd)).toThrow(WebError);
  expect(() => prepareJsonl(Uint8Array.of(255), cwd)).toThrow(WebError);
  expect(() => prepareJsonl(new Uint8Array(MAX_JOURNAL_BYTES + 1), cwd)).toThrow("8 MiB");
  expect(() => prepareJsonl(Buffer.from(original), cwd + "-renamed")).toThrow("工作目录");
});

test("Pi history inspection fails closed for disk divergence, orphan leaves, links or swapped identities", async () => {
  const f = await loopback();
  try {
    const file = join(f.root, "source.jsonl");
    const source = { cwd: f.cwd, path: file, id: "fixture" };
    const data = jsonl(header(source.id, f.cwd), message);
    await writeFile(file, data);
    const entries = [message];
    const rpc = async () => ({ entries, leafId: "one" });
    expect(await inspectJsonl(source, rpc)).toMatchObject({ entries: 1, branchEntries: 1, latest: true });
    expect(await inspectJsonl(source, async () => ({ entries, leafId: null }), "branch")).toMatchObject({ branchEntries: 0, latest: false });
    await expect(inspectJsonl(source, async () => ({ entries, leafId: "missing" }))).rejects.toThrow(WebError);
    await expect(inspectJsonl({ ...source, id: "changed" }, rpc)).rejects.toThrow(WebError);
    await expect(inspectJsonl({ ...source, cwd: f.root }, rpc)).rejects.toThrow(WebError);
    await writeFile(file, data.replace("hello", "other"));
    await expect(inspectJsonl(source, rpc)).rejects.toThrow("不一致");
    await writeFile(file, data);
    if (process.platform !== "win32") {
      const other = file + ".jsonl";
      await link(file, other);
      await expect(inspectJsonl(source, rpc)).rejects.toThrow(WebError);
      await unlink(other);
      await symlink(file, other);
      await expect(inspectJsonl({ ...source, path: other }, rpc)).rejects.toThrow(WebError);
    }
  } finally { await f.close(); }
});

live("real Pi checks disk against RPC, exports only after confirmation and separates the active path from full history", async () => {
  await workbench(async (f, app, route) => {
    const actions = route + "-actions";
    const path = route.slice(0, -"/provider".length);
    const { api } = app;
    await api(actions, { action: "exportJsonl", scope: "all" }, 400);
    await api(actions, { ...full, confirmed: false }, 400);
    await api(actions, { ...full, destination: f.cwd }, 400);
    await post(app, actions, JSON.stringify(full), 403, { "Content-Type": "application/json", Via: "proxy" });
    const barrier = Promise.withResolvers<string>();
    const started = f.next("request");
    f.replies.push(barrier.promise);
    try {
      await api(path + "/actions", { action: "prompt", message: "old branch" });
      await started;
      await api(actions, read, 409);
      await api(actions, full, 409);
    } finally { barrier.resolve("previous response"); }
    const wait = async () => {
      for (let i = 0; i < 80 && record((await api(path)).state).isStreaming; i++) await Bun.sleep(25);
    };
    await wait();
    const tree = await api(path + "/tree");
    const targetId = rows(tree.nodes).find(row => row.role === "user")!.id;
    await api(path + "/actions", { action: "navigate", expectedLeafId: tree.leafId, targetId });
    const stats = await api(actions, read);
    expect(stats.latest).toBe(false);
    expect(stats).not.toHaveProperty("data");
    expect(stats.branchEntries).toBeLessThan(Number(stats.entries));
    const received = f.next("request");
    await api(path + "/actions", { action: "prompt", message: "new branch" });
    await received;
    await wait();
    const all = await api(actions, full);
    const branch = await api(actions, { ...full, scope: "branch" });
    expect(all).toMatchObject({ branches: 2, latest: true });
    expect(String(all.data)).toContain("previous response");
    expect(String(branch.data)).not.toContain("previous response");
    expect(String(branch.data)).toContain("new branch");
    expect(parse(branch.data).length).toBe(Number(branch.branchEntries) + 1);
    expect(parse(all.data).length).toBe(Number(all.entries) + 1);
    expect(prepareJsonl(Buffer.from(String(all.data)), f.cwd).summary.branches).toBe(2);
    expect(f.requests).toHaveLength(2);
  });
}, 25_000);

imports("real Pi journal preflight, cancellation and one-use import never overwrite the source or auto-resume", async () => {
  await workbench(async (f, app, route, bucket) => {
    const { api } = app;
    const path = route + "-journal";
    const [source] = (await readdir(bucket)).filter(value => value.endsWith(".jsonl"));
    const before = await readFile(join(bucket, source));
    const data = String((await api(route + "-actions", full)).data);
    const upload = () => post(app, path, data, 200);
    const ticket = (await upload()).ticket;
    await api(path, { ticket }, 400);
    await api(path, { ticket, confirmed: true, path: source }, 400);
    expect(await api(path, { ticket, confirmed: false })).toEqual({ cancelled: true });
    await api(path, { ticket, confirmed: true }, 409);
    const preview = await upload();
    expect(preview).not.toHaveProperty("data");
    expect(preview).not.toHaveProperty("path");
    expect((await readdir(bucket)).filter(value => value.endsWith(".jsonl"))).toEqual([source]);
    const decision = { ticket: preview.ticket, confirmed: true };
    await api("sessions/" + crypto.randomUUID() + "/provider-journal", decision, 409);
    expect(await api(path, decision)).toMatchObject({ imported: true, name: preview.name, cwd: f.cwd });
    await api(path, decision, 409);
    const files = (await readdir(bucket)).filter(value => value.endsWith(".jsonl") && value !== source);
    expect(files).toHaveLength(1);
    const copy = join(bucket, files[0]);
    expect((await lstat(copy)).mode & 0o777).toBe(0o600);
    expect(parse(await readFile(copy))[0].id).not.toBe(parse(data)[0].id);
    expect(await readFile(join(bucket, source))).toEqual(before);
    const history = rows((await api("cli-history?cwd=" + encodeURIComponent(f.cwd))).sessions);
    const saved = history.find(item => item.name === preview.name)!;
    expect(saved.adopted).toBe(false);
    expect(history).toHaveLength(2);
    const resumed = await api("cli-history/" + saved.id + "/resume", {});
    const open = "sessions/" + record(resumed.session).id + "/provider";
    expect(await api(open)).toMatchObject({ mode: "read", askBeforeTools: true });
    expect(await api(open + "-actions", read)).toMatchObject({ latest: true });
    expect(f.requests).toHaveLength(0);
  });
}, 25_000);

imports("Pi JSONL imports require direct origin, token, strict metadata and the identical workspace and bucket", async () => {
  await workbench(async (f, app, route, bucket) => {
    const path = route + "-journal";
    const data = jsonl(header("source", f.cwd), message);
    const other = f.root + "-project";
    expect(sessionDirName(other)).toBe(sessionDirName(f.cwd));
    await post(app, path, jsonl(header("source", other), message), 409);
    await post(app, path + "?path=untrusted", data, 400);
    await post(app, path, data, 403, { "X-Forwarded-For": "127.0.0.1" });
    await post(app, path, data, 403, { Origin: "https://example.invalid" });
    await post(app, path, data, 403, { "X-OmO-Token": "not-valid" });
    await post(app, path, data, 415, { "Content-Type": "text/plain" });
    await post(app, path, data + "{", 400);
    await post(app, path, "x".repeat(MAX_JOURNAL_BYTES + 1), 413);
    const preview = () => post(app, path, data, 200);
    const first = await preview();
    await post(app, path, JSON.stringify({ ticket: first.ticket, confirmed: true }), 403,
      { "Content-Type": "application/json", Forwarded: "for=127.0.0.1" });
    const original = bucket + "-original";
    await rename(bucket, original);
    await mkdir(bucket);
    await app.api(path, { ticket: first.ticket, confirmed: true }, 409);
    expect(await readdir(bucket)).toHaveLength(0);
    await rename(bucket, bucket + "-new");
    await symlink(original, bucket);
    await post(app, path, data, 409);
    await unlink(bucket);
    await rename(original, bucket);
    const second = await preview();
    await chmod(bucket, 0o777);
    await app.api(path, { ticket: second.ticket, confirmed: true }, 409);
    await chmod(bucket, 0o700);
    const third = await preview();
    await rename(f.cwd, f.cwd + "-moved");
    await mkdir(f.cwd);
    await app.api(path, { ticket: third.ticket, confirmed: true }, 403);
    expect((await readdir(bucket)).filter(value => value.endsWith(".jsonl"))).toHaveLength(1);
  });
}, 25_000);

live("managed Pi exposes inspection and a reason for disabled imports", async () => {
  await workbench(async (f, app, route) => {
    expect(await app.api(route)).toMatchObject({ journalImport: "managed" });
    await post(app, route + "-journal", jsonl(header("source", f.cwd), message), 403);
    expect(await app.api(route + "-actions", read)).toHaveProperty("entries");
  }, { ANOTHER_PI_WEB_MANAGED_SERVICE: "1" });
});
