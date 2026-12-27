import { dlopen, ptr } from "bun:ffi";
import { createHash, randomBytes } from "node:crypto";
import { constants, fstatSync, fsyncSync, lstatSync, opendirSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { claimPiJournal, type PiJournalLease } from "../native/web-pi-history.mjs";
import { trustedHistoryBucket, type CliHistory, type DeletionInventory, type ScopedSummary } from "./cli-history.ts";
import { fileStamp, hasFsCode, nodeKey, owned, ownedDirectory } from "./cli-history-identity.ts";
import { scanRemovedJournals, summarizeProfileJournal, type RemovedJournal } from "./cli-history-profile.ts";
import { WebError } from "./protocol.ts";
import type { WorkspaceAccess } from "./workspace-access.ts";

const kernel = () => dlopen("libc.so.6", {
  linkat: { args: ["i32", "ptr", "i32", "ptr", "i32"], returns: "i32" },
});
let library: ReturnType<typeof kernel> | undefined;
const AT_FDCWD = -100, AT_SYMLINK_FOLLOW = 0x400;
const O_TMPFILE = 0o20000000 | constants.O_DIRECTORY;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_BYTES = 256 * 1024 * 1024;
const PAGE_SIZE = 24;
const opaque = () => randomBytes(32).toString("hex");
const id = z.string().regex(/^[a-f0-9]{64}$/u);
const query = z.strictObject({ cursor: id.optional() });
export const restoreInput = z.strictObject({ id, confirm: z.literal(true) });

export function historyRecoverySupported(): boolean {
  if (process.platform !== "linux" || process.arch !== "x64" || !process.getuid) return false;
  try { return Boolean(library ??= kernel()); } catch { return false; }
}

type Status = "restored" | "conflict" | "stale" | "unsafe" | "in_use" | "unverified" | "unsupported" | "failed" | "outcome_unknown";
export type ReserveHistoryCopy = (row: ScopedSummary, publish: () => Status) => Promise<Status>;
type Catalog = { expires: number; rows: RemovedJournal[]; truncated: boolean;
  cursors: Map<string, number>; issued: Map<string, RemovedJournal>; identifiers: Map<RemovedJournal, string> };
const descriptor = (fd: number) => "/proc/self/fd/" + fd;
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const stale = () => new WebError(409, "history_catalog_stale", "已移除记录发生变化，请刷新。");
const destination = (row: RemovedJournal) => join(row.bucket, row.filename.slice(0, -".trash".length) + ".jsonl");

function validDirectory(path: string, key: string, privateOnly = false) {
  const current = stat(path);
  return current && ownedDirectory(current) && nodeKey(current) === key &&
    (!privateOnly || !(current.mode & 0o077n)) && realpathSync(path) === path;
}

function unchanged(row: RemovedJournal, bucket: FileHandle, source: FileHandle) {
  const workspace = stat(row.cwd);
  const info = fstatSync(source.fd, { bigint: true });
  const saved = stat(row.journal.path);
  return workspace?.isDirectory() && nodeKey(workspace) === row.workspaceKey && realpathSync(row.cwd) === row.cwd &&
    validDirectory(row.bucket, row.bucketKey) && nodeKey(fstatSync(bucket.fd, { bigint: true })) === row.bucketKey &&
    realpathSync(descriptor(bucket.fd)) === row.bucket && validDirectory(dirname(row.directory), row.trashKey, true) &&
    validDirectory(row.directory, row.journal.bucketKey, true) && saved && fileStamp(saved) === row.journal.stamp &&
    info.isFile() && owned(info) && info.nlink === 1n && fileStamp(info) === row.journal.stamp &&
    realpathSync(descriptor(source.fd)) === row.journal.path;
}

function importedHolder(row: Pick<RemovedJournal, "bucket" | "nativeSessionId">): boolean {
  const dir = join(row.bucket, "session-holders");
  const folders = stat(dir);
  if (!folders) return false;
  const encoded = encodeURIComponent(row.nativeSessionId);
  if (!ownedDirectory(folders) || encoded === "." || encoded === ".." || encoded.length > 255) return true;
  const path = join(dir, encoded);
  const entry = stat(path);
  if (!entry) return false;
  if (!ownedDirectory(entry) || realpathSync(path) !== path) return true;
  const children = opendirSync(path);
  try { return children.readSync() !== null; }
  finally { children.closeSync(); }
}

async function copyJournal(source: FileHandle, output: FileHandle, size: number, signal: AbortSignal) {
  const buffer = Buffer.alloc(128 * 1024);
  for (let offset = 0; offset < size;) {
    if (signal.aborted) return false;
    const length = Math.min(buffer.length, size - offset);
    const { bytesRead } = await source.read(buffer, 0, length, offset);
    if (!bytesRead) return false;
    for (let pos = 0; pos < bytesRead;) {
      const { bytesWritten } = await output.write(buffer, pos, bytesRead - pos, offset + pos);
      if (!bytesWritten) return false;
      pos += bytesWritten;
    }
    offset += bytesRead;
  }
  await output.sync();
  return !signal.aborted;
}

export function openHistoryCopy(bucket: FileHandle) {
  return open(descriptor(bucket.fd) + "/.", O_TMPFILE | constants.O_RDWR, 0o600);
}

/** Publish an anonymous copy, never the backup inode. linkat is the single
 * no-replace operation. Before that point disconnects leave no named file.
 * After publication we never unlink an entry to try to roll back a race. */
export function publishHistoryCopy(row: Pick<RemovedJournal, "bucket" | "nativeSessionId" | "size">,
  target: string, bucket: FileHandle, output: FileHandle, inventory: DeletionInventory,
  unchanged: () => boolean, signal: AbortSignal): Status {
  if (dirname(target) !== inventory.bucket || row.bucket !== inventory.bucket || !target.endsWith(".jsonl")) return "unsafe";
  const pinnedTarget = join(descriptor(bucket.fd), basename(target));
  const valid = () => trustedHistoryBucket(inventory) && unchanged();
  if (!library || signal.aborted || !valid()) return "stale";
  if (inventory.journalCounts.has(row.nativeSessionId) || stat(pinnedTarget)) return "conflict";
  if (importedHolder(row)) return "in_use";
  if (fileStamp(fstatSync(bucket.fd, { bigint: true })) !== inventory.stamp) return "unverified";
  const copy = fstatSync(output.fd, { bigint: true });
  if (!copy.isFile() || !owned(copy) || copy.nlink !== 0n || copy.size !== BigInt(row.size) ||
      copy.dev !== inventory.identity.dev || (copy.mode & 0o077n)) return "unsafe";
  const file = Buffer.from(descriptor(output.fd) + "\0"), name = Buffer.from(basename(target) + "\0");
  if (library.symbols.linkat(AT_FDCWD, ptr(file), bucket.fd, ptr(name), AT_SYMLINK_FOLLOW) !== 0) {
    return stat(pinnedTarget) ? "conflict" : "failed";
  }
  try {
    fsyncSync(bucket.fd);
    const after = stat(pinnedTarget);
    return valid() && after?.isFile() && nodeKey(after) === nodeKey(copy) && after.nlink === 1n &&
      after.size === copy.size && realpathSync(pinnedTarget) === target ? "restored" : "outcome_unknown";
  } catch { return "outcome_unknown"; }
}

export class HistoryRecovery {
  readonly #catalogs: Catalog[] = [];
  constructor(readonly profile: string, readonly workspaces: WorkspaceAccess, readonly history: CliHistory) {}

  async list(search: URLSearchParams) {
    if (search.size > 1) throw new WebError(400, "invalid_request", "请求参数不正确。");
    const { cursor } = query.parse(Object.fromEntries(search));
    let catalog: Catalog | undefined;
    if (cursor) {
      catalog = this.#catalogs.find(item => item.cursors.has(cursor));
      if (!catalog || catalog.expires <= Date.now()) throw stale();
    } else {
      const roots = new Map<string, string>();
      for (const cwd of await this.workspaces.paths()) {
        const key = await this.workspaces.exact(cwd);
        if (key) roots.set(cwd, key);
      }
      const scan = await scanRemovedJournals(this.profile, roots);
      catalog = { rows: scan.journals, truncated: scan.truncated, expires: Date.now() + 300_000,
        cursors: new Map(), issued: new Map(), identifiers: new Map() };
      this.#catalogs.push(catalog);
      if (this.#catalogs.length > 4) this.#catalogs.shift();
    }
    const start = cursor ? catalog.cursors.get(cursor)! : 0;
    const sessions = [];
    for (const row of catalog.rows.slice(start, start + PAGE_SIZE)) {
      if (await this.workspaces.exact(row.cwd) !== row.workspaceKey) throw stale();
      const name = await summarizeProfileJournal(this.profile, row);
      if (!name || !validDirectory(row.bucket, row.bucketKey) || !validDirectory(dirname(row.directory), row.trashKey, true) ||
          !validDirectory(row.directory, row.journal.bucketKey, true)) continue;
      const key = catalog.identifiers.get(row) ?? opaque();
      catalog.identifiers.set(row, key);
      catalog.issued.set(key, row);
      sessions.push({ id: key, cwd: row.cwd, name, updatedAt: row.updatedAt, removedAt: row.removedAt,
        size: row.size, state: stat(destination(row)) ? "conflict" : row.size > MAX_BYTES ? "manual" : "ready" });
    }
    const issued = [...catalog.cursors].find(([, offset]) => offset === start + PAGE_SIZE);
    const nextCursor = start + PAGE_SIZE < catalog.rows.length ? issued?.[0] ?? opaque() : null;
    if (nextCursor) catalog.cursors.set(nextCursor, start + PAGE_SIZE);
    return { sessions, nextCursor, truncated: catalog.truncated };
  }

  async restore(key: string, signal: AbortSignal, reserve: ReserveHistoryCopy): Promise<Status> {
    const catalog = this.#catalogs.find(item => item.issued.has(key));
    const row = catalog?.issued.get(key);
    if (!catalog || !row || catalog.expires <= Date.now()) return "stale";
    if (await this.workspaces.exact(row.cwd) !== row.workspaceKey) return "unsafe";
    if (!historyRecoverySupported() || row.size > MAX_BYTES) return "unsupported";
    const target = destination(row);
    const leases: PiJournalLease[] = [];
    try {
      await using bucket = await open(row.bucket, readFlags | constants.O_DIRECTORY);
      await using source = await open(row.journal.path, readFlags);
      if (!unchanged(row, bucket, source) || signal.aborted) return "stale";
      // Two backups with the same native id may have different basenames.
      // Reserve both the id and the actual filename across workbenches.
      const tag = createHash("sha256").update(row.nativeSessionId).digest("hex");
      for (const file of [join(row.bucket, ".restore-" + tag + ".jsonl"), target]) {
        const claim = claimPiJournal(file, this.profile);
        if (claim.status !== "ok") return claim.status === "outside" ? "unsafe" : claim.status;
        leases.push(claim);
      }
      if (stat(target)) return "conflict";
      await using output = await openHistoryCopy(bucket);
      if (!await copyJournal(source, output, row.size, signal)) return "unverified";
      const inventory = await this.history.deletionInventory(row.cwd);
      if (typeof inventory === "string") return inventory;
      if (inventory.bucket !== row.bucket || inventory.profileKey !== row.journal.profileKey ||
          nodeKey(inventory.identity) !== row.bucketKey || catalog.expires <= Date.now()) return "stale";
      if (inventory.journalCounts.has(row.nativeSessionId)) return "conflict";
      const selected = { id: key, name: "", cwd: row.cwd, updatedAt: row.updatedAt, workspaceKey: row.workspaceKey,
        nativeSessionId: row.nativeSessionId, journal: { ...row.journal, path: target, bucketKey: row.bucketKey } };
      return await reserve(selected, () => publishHistoryCopy(row, target, bucket, output, inventory,
        () => Boolean(unchanged(row, bucket, source)) && leases.every(lease => lease.valid()), signal));
    } catch (error) {
      if (hasFsCode(error)) {
        if (error.code === "ENOENT") return "stale";
        if (["ELOOP", "ENOTDIR", "EXDEV"].includes(error.code)) return "unsafe";
        if (["EISDIR", "ENOTSUP", "EOPNOTSUPP", "EINVAL", "ENOSYS"].includes(error.code)) return "unsupported";
      }
      return "failed";
    } finally {
      for (const lease of leases) lease.release();
    }
  }
}
