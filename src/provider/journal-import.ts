import { constants, fstatSync, lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { claimPiJournal } from "../../native/web-pi-history.mjs";
import { trustedHistoryBucket, type CliHistory } from "../cli-history.ts";
import { fileStamp, hasFsCode, nodeKey } from "../cli-history-identity.ts";
import { historyRecoverySupported, openHistoryCopy, publishHistoryCopy, type ReserveHistoryCopy } from "../cli-history-recovery.ts";
import { WebError, type SessionKey } from "../protocol.ts";
import type { Sessions } from "../sessions.ts";
import type { WorkspaceAccess } from "../workspace-access.ts";
import { MAX_JOURNAL_BYTES, prepareJsonl, tooLarge } from "./jsonl.ts";

const decision = z.strictObject({ ticket: z.uuid(), confirmed: z.boolean() });
const ttl = 120_000;
const stale = () => new WebError(409, "journal_stale", "预检已失效，或工作区与 Pi 日志目录已变化，请重新预检。");
const unsafe = () => new WebError(409, "journal_unsafe", "无法核对 Pi 日志目录、权限或占用状态，未导入。");
const unsupported = () => new WebError(501, "journal_unsupported", "当前系统或文件系统不支持安全创建独立日志副本。");
type Pending = {
  binding: ReturnType<Sessions["composerAttachmentBinding"]>;
  workspaceKey: string;
  profileKey: string;
  bucketKey: string;
  bucket: string;
  prepared: ReturnType<typeof prepareJsonl>;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
};

/** Only a random, short-lived receipt crosses the confirmation boundary.
 * Keep the exact checked bytes in memory. No upload name or destination from the browser. */
export class JournalImports {
  readonly #pending = new Map<string, Pending>();
  #loading = 0;

  constructor(readonly profile: string, readonly workspaces: WorkspaceAccess, readonly history: CliHistory,
    readonly sessions: Sessions, readonly reserve: ReserveHistoryCopy) {}

  async #inventory(cwd: string) {
    const inventory = await this.history.deletionInventory(cwd);
    if (typeof inventory === "string" || !inventory.profileKey || !trustedHistoryBucket(inventory)) throw unsafe();
    return { inventory, profileKey: inventory.profileKey, bucketKey: nodeKey(inventory.identity) };
  }

  async preview(id: SessionKey, request: Request) {
    if (!historyRecoverySupported()) throw unsupported();
    if (Number(request.headers.get("content-length")) > MAX_JOURNAL_BYTES) throw tooLarge();
    if (this.#loading >= 2) throw new WebError(429, "journal_busy", "同时预检的日志过多，请稍后重试。");
    const binding = this.sessions.composerAttachmentBinding(id);
    this.#loading++;
    try {
      await binding.verify();
      const { cwd } = binding;
      const workspaceKey = await this.workspaces.exact(cwd);
      if (!workspaceKey) throw stale();
      // Bun also caps chunked bodies at the listener's 12 MiB ceiling.
      const prepared = prepareJsonl(new Uint8Array(await request.arrayBuffer()), cwd);
      const { inventory, bucketKey, profileKey } = await this.#inventory(cwd);
      await binding.verify();
      if (request.signal.aborted || workspaceKey !== await this.workspaces.exact(cwd)) throw stale();
      const ticket = crypto.randomUUID();
      const timer = setTimeout(() => this.#pending.delete(ticket), ttl);
      timer.unref();
      if (this.#pending.size >= 2) this.#discard(this.#pending.keys().next().value!);
      this.#pending.set(ticket, { binding, workspaceKey, profileKey, bucketKey, bucket: inventory.bucket, prepared,
        expires: Date.now() + ttl, timer });
      return { ticket, cwd, name: prepared.name, summary: prepared.summary };
    } catch (error) {
      if (error instanceof WebError) throw error;
      throw unsafe();
    } finally { this.#loading--; }
  }

  #discard(key: string) {
    clearTimeout(this.#pending.get(key)?.timer);
    this.#pending.delete(key);
  }

  close() {
    for (const key of this.#pending.keys()) this.#discard(key);
  }

  async decide(id: SessionKey, input: unknown, signal: AbortSignal) {
    const { ticket, confirmed } = decision.parse(input);
    const item = this.#pending.get(ticket);
    if (!item || item.binding.id !== id) throw stale();
    this.#discard(ticket);
    if (!confirmed) return { cancelled: true };
    if (!historyRecoverySupported()) throw unsupported();
    const { binding, workspaceKey, bucketKey, prepared } = item;
    const { cwd } = binding;
    const { id: nativeSessionId, output: bytes, name } = prepared;
    const target = join(item.bucket, new Date().toISOString().replace(/[:.]/gu, "-") + "_" + nativeSessionId + ".jsonl");
    try {
      await binding.verify();
      if (signal.aborted || item.expires <= Date.now() || workspaceKey !== await this.workspaces.exact(cwd)) throw stale();
      const { inventory, profileKey } = await this.#inventory(cwd);
      if (inventory.bucket !== item.bucket || nodeKey(inventory.identity) !== bucketKey || profileKey !== item.profileKey) throw stale();
      await using bucket = await open(item.bucket, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const unchanged = () => {
        const workspace = lstatSync(cwd, { bigint: true });
        return workspace.isDirectory() && nodeKey(workspace) === workspaceKey && realpathSync(cwd) === cwd &&
          nodeKey(fstatSync(bucket.fd, { bigint: true })) === bucketKey && realpathSync("/proc/self/fd/" + bucket.fd) === item.bucket;
      };
      if (!unchanged() || !trustedHistoryBucket(inventory)) throw stale();
      const lease = claimPiJournal(target, this.profile);
      if (lease.status !== "ok") throw unsafe();
      try {
        await using output = await openHistoryCopy(bucket);
        await output.writeFile(bytes);
        await output.sync();
        await binding.verify();
        if (signal.aborted || item.expires <= Date.now()) throw stale();
        const row = { id: ticket, name, cwd, updatedAt: Date.now(), workspaceKey, nativeSessionId,
          journal: { path: target, stamp: fileStamp(await output.stat({ bigint: true })), bucketKey, profileKey } };
        const status = await this.reserve(row, () => publishHistoryCopy({ bucket: item.bucket, nativeSessionId, size: bytes.length },
          target, bucket, output, inventory, () => unchanged() && lease.valid(), signal));
        if (status === "restored") return { imported: true, name, cwd };
        if (status === "outcome_unknown") throw new WebError(409, "journal_outcome_unknown", "副本可能已创建。请刷新 CLI 历史核对，勿重复导入。");
        if (status === "conflict") throw new WebError(409, "journal_conflict", "同名文件或会话 ID 已存在，未覆盖。");
        if (status === "stale") throw stale();
        throw unsafe();
      } finally { lease.release(); }
    } catch (error) {
      if (error instanceof WebError) throw error;
      if (hasFsCode(error) && ["EISDIR", "ENOTSUP", "EOPNOTSUPP", "EINVAL", "ENOSYS"].includes(error.code)) throw unsupported();
      throw unsafe();
    }
  }
}
