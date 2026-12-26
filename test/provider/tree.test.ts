import { expect, test } from "bun:test";
import { entriesPage } from "../../src/provider/journal.ts";
import { array, record } from "../../src/protocol.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";

test("Pi bookmark projections resolve the latest edit across pages and exclude removed or malformed labels", () => {
  const entries = Array.from({ length: 90 }, (_, i) => ({ id: "m" + i, type: "message", label: "raw spoof" }));
  const change = (targetId: string, label?: string) => ({ type: "label", targetId, label });
  const raw = { leafId: "latest", entries: [...entries, change("m0", "old"), change("m0", "release"),
    change("m5", "remove"), change("m5"), change("m1", "bad\nname"), change("absent", "private")] };
  const newest = entriesPage(raw, { includeBookmarks: true });
  expect(newest.bookmarks).toEqual([{ id: "m0", label: "release" }]);
  expect(entriesPage(raw, { before: "m30", includeBookmarks: true }).bookmarks).toEqual(newest.bookmarks);
  expect(entriesPage(raw, { tail: 1 }).bookmarks).toBeUndefined();
});

test("Pi sends a bounded bookmark index plus any older marks on the requested page", () => {
  const messages = Array.from({ length: 320 }, (_, i) => ({ id: "m" + i, type: "message" }));
  const labels = messages.map(({ id }, i) => ({ id: "l" + i, type: "label", targetId: id, label: "mark-" + i }));
  const raw = { leafId: "l319", entries: [...messages, ...labels] };
  const head = entriesPage(raw, { includeBookmarks: true });
  expect(head.bookmarks).toHaveLength(256);
  expect(head.moreBookmarks).toBe(true);
  expect(head.bookmarks?.[0]).toEqual({ id: "m319", label: "mark-319" });
  expect(entriesPage(raw, { includeBookmarks: true, before: "m40" }).bookmarks)
    .toContainEqual({ id: "m0", label: "mark-0" });
  expect(entriesPage(raw, { tail: 40 })).not.toHaveProperty("bookmarks");
});

test.skipIf(!Bun.which("pi"))("real Pi bookmarks enforce stale leaves and branch summaries require explicit cost consent", async () => {
  const f = await loopback();
  const web = await http(f).catch(async error => { await f.close(); throw error; });
  const { api } = web;
  try {
    const { session } = await api("sessions", { cwd: f.cwd });
    const path = "sessions/" + record(session).id;
    for (const message of ["first private question", "second private question"]) {
      const incoming = f.next("request");
      await api(path + "/actions", { action: "prompt", message, clientMessageId: crypto.randomUUID() });
      await incoming;
      for (let i = 0; i < 80 && record((await api(path)).state).isStreaming; i++) await Bun.sleep(25);
    }
    const page = await api(path + "/tree");
    const users = array(page.nodes).map(record).filter(node => node.role === "user");
    expect(users).toHaveLength(2);
    const bookmark = (expectedLeafId: unknown, label: string | null, status?: number) =>
      api(path + "/provider-actions", { action: "bookmark", targetId: users[0].id, expectedLeafId, label }, status);
    await bookmark(page.leafId, "bad\nlabel", 400);
    await bookmark(page.leafId, "a".repeat(97), 400);
    const first = await bookmark(page.leafId, "Release v1");
    expect(first).toMatchObject({ targetId: users[0].id, label: "Release v1" });
    expect(first.leafId).not.toBe(page.leafId);
    expect(await bookmark(page.leafId, "stale", 409)).toHaveProperty("code", "stale_leaf");
    const renamed = await bookmark(first.leafId, "Release v2");
    expect((await bookmark(renamed.leafId, "Release v2")).leafId).toBe(renamed.leafId);
    const marked = await api(path + "/tree");
    expect(marked.bookmarks).toEqual([{ id: users[0].id, label: "Release v2" }]);
    expect(JSON.stringify(marked)).not.toContain("private question");
    const removed = await bookmark(renamed.leafId, null);
    expect((await api(path + "/tree")).bookmarks).toBeUndefined();
    const navigate = { action: "navigate", targetId: users[1].id, expectedLeafId: removed.leafId };
    await api(path + "/actions", { ...navigate, summary: { instructions: "not approved" } }, 400);
    await api(path + "/actions", { ...navigate, summary: { confirmCost: false } }, 400);
    await api(path + "/actions", { ...navigate, summary: { confirmCost: true, instructions: "x".repeat(2001) } }, 400);
    expect(f.requests).toHaveLength(2);
    const release = Promise.withResolvers<string>();
    const requested = f.next("request");
    f.replies.push(release.promise);
    const switching = api(path + "/actions", { ...navigate, summary: { confirmCost: true, instructions: "Keep choice six" } });
    try {
      await requested;
      await bookmark(removed.leafId, "late edit", 409);
      await api(path + "/actions", { action: "prompt", message: "late send", clientMessageId: crypto.randomUUID() }, 409);
      expect(f.requests).toHaveLength(3);
    } finally { release.resolve("Summary from local model"); }
    const response = await switching;
    expect(response.result).toMatchObject({ cancelled: false, editorText: "second private question" });
    expect(f.requests).toHaveLength(3);
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("Keep choice six");
    const after = await api(path + "/tree");
    expect(array(after.nodes).map(record).some(row => row.type === "branch_summary")).toBe(true);
    await api(path + "/actions", { action: "navigate", targetId: users[0].id, expectedLeafId: after.leafId });
    expect(f.requests).toHaveLength(3);
  } finally {
    await web.stop();
    await f.close();
  }
}, 30_000);
