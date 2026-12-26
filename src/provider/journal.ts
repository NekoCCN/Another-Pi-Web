import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readOwnedJournalHeader, sessionDirName } from "../cli-history.ts";
import { WebError, array, entryId, record } from "../protocol.ts";
import { bookmarkText } from "./controls.ts";
import type { WireObject } from "../protocol.ts";

export const changed = () => new WebError(409, "session_changed", "Pi 会话来源与工作目录不一致，请重新打开。");
const validId = (id: unknown): id is string =>
  typeof id === "string" && id.length <= 200 && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u.test(id);

export function header(id: string, cwd: string) {
  return { type: "session", id, version: 3, cwd, timestamp: new Date().toISOString() };
}

/** Pi normally waits for the first user message. Persist an empty v3 journal so a new tab survives a restart. */
export async function journal(fields: WireObject, profile: string) {
  const { cwd, sessionPath, durableSessionId } = fields;
  if (typeof cwd !== "string" || resolve(cwd) !== cwd || await realpath(cwd) !== cwd ||
    (durableSessionId !== undefined && !validId(durableSessionId))) throw changed();
  const id = durableSessionId ?? crypto.randomUUID();
  const first = header(id, cwd);
  const path = sessionPath ?? join(profile, "sessions", sessionDirName(cwd),
    `${first.timestamp.replace(/[:.]/gu, "-")}_${id}.jsonl`);
  if (typeof path !== "string" || !path.endsWith(".jsonl") || resolve(path) !== path) throw changed();
  const directory = dirname(path);
  if (sessionPath === undefined || durableSessionId === undefined) await mkdir(directory, { recursive: true, mode: 0o700 });
  if (await realpath(directory) !== directory) throw changed();
  const exists = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (exists) {
    const previous = await readOwnedJournalHeader(path);
    if (sessionPath === undefined || previous?.version !== 3 || previous.cwd !== cwd || !validId(previous.sessionId) ||
        (durableSessionId && previous.sessionId !== durableSessionId)) throw changed();
    return { path, cwd, id: previous.sessionId };
  }
  if (sessionPath !== undefined && durableSessionId !== undefined) throw changed();
  await writeFile(path, JSON.stringify(first) + "\n", { flag: "wx", mode: 0o600 });
  return { path, cwd, id };
}

// Label edits append separate records. Resolve the last edit across the complete
// RPC journal before slicing, so old pages cannot restore a removed bookmark.
function bookmarksForPage(all: readonly unknown[], page: readonly unknown[], first: boolean): {
  bookmarks?: { id: string; label: string }[]; moreBookmarks?: true;
} {
  const labels = new Map<string, string>();
  for (const value of all) {
    const row = record(value);
    if (row.type !== "label" || typeof row.targetId !== "string") continue;
    labels.delete(row.targetId);
    const label = bookmarkText.safeParse(row.label);
    if (label.success && entryId.safeParse(row.targetId).success) labels.set(row.targetId, label.data);
  }
  if (!labels.size) return {};
  const present = new Set(page.map(value => record(value).id));
  const targets = new Set<string>();
  for (const value of all) {
    const row = record(value);
    if (row.type !== "label" && typeof row.id === "string" && labels.has(row.id)) targets.add(row.id);
  }
  const bookmarks: { id: string; label: string }[] = [];
  for (const [id, label] of Array.from(labels).reverse()) {
    if (targets.has(id) && (present.has(id) || (first && bookmarks.length < 256))) bookmarks.push({ id, label });
  }
  return { bookmarks, ...(first && targets.size > bookmarks.length && { moreBookmarks: true }) };
}

export function entriesPage(raw: WireObject, fields: WireObject) {
  if (!Array.isArray(raw.entries) || (raw.leafId !== null && typeof raw.leafId !== "string")) throw changed();
  const all = array(raw.entries);
  const end = fields.before === undefined ? all.length : all.findIndex(entry => record(entry).id === fields.before);
  if (end < 0) throw new WebError(409, "not_found", "会话位置已变化，请刷新会话树。");
  const tail = typeof fields.tail === "number" ? Math.max(1, Math.min(40, fields.tail)) : 40;
  const limit = typeof fields.maxBytes === "number" ? Math.min(262_144, fields.maxBytes) : 262_144;
  let start = end;
  let bytes = 0;
  while (start > 0 && end - start < tail) {
    bytes += Buffer.byteLength(JSON.stringify(all[start - 1])) + 1;
    if (bytes > limit && start !== end) break;
    start--;
  }
  const entries = all.slice(start, end);
  return { entries, leafId: raw.leafId, hasMore: start > 0,
    ...(fields.includeBookmarks === true && bookmarksForPage(all, entries, fields.before === undefined)),
    ...(start > 0 ? { next_before: record(all[start]).id } : {}) };
}

export async function instructions(cwd: string, path: unknown): Promise<WireObject> {
  const refused = () => new WebError(403, "project_file_not_allowed", "无法读取当前工作目录的 AGENTS.md。");
  if (path !== "AGENTS.md") throw refused();
  const target = join(cwd, path);
  try {
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || await realpath(target) !== target ||
          (process.platform === "linux" && await realpath(`/proc/self/fd/${file.fd}`) !== target)) throw refused();
      const limit = 64 * 1024;
      const buffer = Buffer.alloc(limit + 1);
      const { bytesRead } = await file.read(buffer);
      if (stat.size > limit || bytesRead > limit) throw new WebError(413, "project_file_too_large", "AGENTS.md 超过读取上限。");
      return { cwd, path, exists: true, content: new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead)) };
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof WebError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { cwd, path, exists: false, content: null };
    throw refused();
  }
}
