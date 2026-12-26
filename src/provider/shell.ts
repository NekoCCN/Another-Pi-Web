import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { WebError, array, record, type WireObject } from "../protocol.ts";
import type { ProviderAction } from "./controls.ts";
import type { Peer } from "./peer.ts";

type Run = Extract<ProviderAction, { action: "bash" }>;
type Cancel = Extract<ProviderAction, { action: "abortBash" }>;
type Shell = {
  id: string; command: string; excludeFromContext: boolean; startedAtMs: number;
  running: boolean; output: string; truncated: boolean;
  exitCode?: number; cancelled?: boolean; error?: string; finishedAtMs?: number;
};
const MAX_OUTPUT = 16_000;
const MAX_DURATION = 120_000;
const busy = () => new WebError(409, "session_busy", "请等待当前操作结束。");
const unavailable = () => new WebError(403, "shell_disabled", "当前会话未开放本机 Shell。");

function output(shell: Pick<Shell, "output" | "truncated">, value: string) {
  const clipped = value.length > MAX_OUTPUT;
  const plain = stripVTControlCharacters(value.slice(-MAX_OUTPUT))
    .replace(/^[\udc00-\udfff]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "");
  shell.output = plain;
  shell.truncated ||= clipped;
}

export function projectShellMessage(row: WireObject): WireObject {
  if (row.role !== "bashExecution" || typeof row.output !== "string") return row;
  const visible = { output: "", truncated: row.truncated === true };
  output(visible, row.output);
  return { ...row, ...visible };
}

function identity(cwd: string) {
  const info = lstatSync(cwd, { bigint: true });
  if (info.isDirectory() && realpathSync(cwd) === cwd) return String(info.dev) + ":" + String(info.ino);
  return undefined;
}

/**
 * User commands are distinct from model tools. Only an explicitly enabled
 * local web route can use this class. The Pi child owns execution, cancellation
 * and journal persistence. No user command is sent through prompt().
 */
export class UserShell {
  readonly #receipts = new Map<string, { id: string; fingerprint: string }>();
  readonly #workspace?: string;
  #checking = false;
  #closed = false;
  #current?: Shell;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(readonly enabled: boolean, readonly cwd: string, readonly peer: Peer,
    readonly changed: (completed?: WireObject) => void) {
    if (enabled) {
      try { this.#workspace = identity(cwd); } catch { /* Disable until the next verified session open. */ }
    }
  }

  get running() { return this.#current?.running === true; }
  get busy() { return this.#checking || this.running; }

  #allowed(state: WireObject, info?: WireObject) {
    return !this.#closed && this.enabled && Boolean(this.#workspace) && !this.running &&
      !state.isStreaming && !state.isCompacting && !state.isBashRunning && !state.pendingMessageCount &&
      !array(state.pendingDialogs).length && info?.mode === "standard" && array(info.tools).some(row => {
        const tool = record(row);
        return tool.name === "bash" && tool.builtin === true && tool.active === true;
      });
  }

  view(state: WireObject, info?: WireObject) {
    return { enabled: this.enabled, available: !this.#checking && this.#allowed(state, info),
      ...(this.#current && { current: { ...this.#current } }) };
  }

  async start(input: Run, inspect: () => Promise<[WireObject, WireObject]>) {
    if (!this.enabled || this.#closed || !input.confirm) throw unavailable();
    if (input.cwd !== this.cwd) throw new WebError(409, "workspace_changed", "命令的工作目录已变化。");
    const { command, excludeFromContext, clientMessageId } = input;
    const fingerprint = createHash("sha256").update(JSON.stringify([command, excludeFromContext])).digest("hex");
    const prior = this.#receipts.get(clientMessageId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new WebError(409, "client_message_id_conflict", "此命令编号已被使用。");
      return { started: true, id: prior.id, duplicate: true };
    }
    if (this.busy) throw busy();
    if (this.#receipts.size >= 1024) throw new WebError(429, "shell_limit", "已达到本次连接的命令数量上限。");
    this.#checking = true;
    try {
      const [state, extra] = await inspect();
      if (!this.#allowed(state, extra)) throw new WebError(409, "shell_unavailable", "需要空闲的标准模式会话，并启用内置 bash。");
      let current;
      try { current = identity(this.cwd); } catch { /* The workspace was removed or replaced. */ }
      if (!current || current !== this.#workspace || state.cwd !== this.cwd) {
        throw new WebError(409, "workspace_changed", "工作目录已变化，请重新打开会话。");
      }
      const id = crypto.randomUUID();
      const job: Shell = { id, command, excludeFromContext, running: true,
        startedAtMs: Date.now(), output: "", truncated: false };
      this.#receipts.set(clientMessageId, { id, fingerprint });
      this.#current = job;
      void this.#execute(job);
      this.changed();
      return { started: true, id };
    } finally { this.#checking = false; }
  }

  async cancel({ cwd, id }: Cancel) {
    if (!this.enabled || this.#closed) throw unavailable();
    if (this.cwd !== cwd || !this.running || this.#current?.id !== id) {
      throw new WebError(409, "shell_changed", "命令已结束或已切换。");
    }
    await this.peer.request("abort_bash", {}, 5_000);
    return { id, stopping: true };
  }

  stop() {
    this.#closed = true;
    clearTimeout(this.#timer);
    if (this.running) void this.peer.request("abort_bash", {}, 2_000).catch(() => {});
  }

  async #execute(job: Shell) {
    let timedOut = false;
    this.#timer = setTimeout(() => {
      timedOut = true;
      void this.peer.request("abort_bash", {}, 5_000).catch(() => {});
    }, MAX_DURATION);
    let message: WireObject | undefined;
    try {
      const result = await this.peer.request("bash", {
        command: job.command, excludeFromContext: job.excludeFromContext,
      }, MAX_DURATION + 10_000, undefined, delta => output(job, job.output + delta));
      if (typeof result.output === "string") output(job, result.output);
      job.truncated ||= result.truncated === true;
      job.cancelled = result.cancelled === true;
      if (Number.isSafeInteger(result.exitCode)) job.exitCode = result.exitCode as number;
      if (timedOut) job.error = "已达到 120 秒执行上限。";
      message = { role: "bashExecution", command: job.command, output: job.output, truncated: job.truncated,
        cancelled: job.cancelled, exitCode: job.exitCode, excludeFromContext: job.excludeFromContext, timestamp: Date.now() };
    } catch (error) {
      job.error = "Pi 未确认命令结果，请核对后再操作。";
      // If the abort itself failed, do not reuse a potentially executing process.
      if (error instanceof WebError && error.code === "engine_timeout") void this.peer.stop();
    } finally {
      clearTimeout(this.#timer);
      job.running = false;
      job.finishedAtMs = Date.now();
      if (!this.#closed) this.changed(message);
    }
  }
}
