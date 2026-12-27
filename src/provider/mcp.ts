import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { array, record, WebError, type WireObject } from "../protocol.ts";
import type { McpView } from "./controls.ts";
import type { Peer } from "./peer.ts";

// Match the account helper's locked revision. A project override or a changed
// configuration means a live name alone cannot identify the selected server.
function revision(profile: string | undefined, cwd: string): string | undefined {
  if (!profile) return;
  try {
    const project = join(cwd, ".pi");
    const local = lstatSync(project, { throwIfNoEntry: false });
    if (local && (!local.isDirectory() || realpathSync(project) !== project ||
        lstatSync(join(project, "mcp.json"), { throwIfNoEntry: false }))) return;
    const dir = lstatSync(profile, { bigint: true });
    const path = join(profile, "mcp.json");
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!dir.isDirectory() || realpathSync(profile) !== profile ||
        (file && (!file.isFile() || file.nlink !== 1n || realpathSync(path) !== path))) return;
    const stamp = file ? [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("/") : "missing";
    return createHash("sha256").update([dir.dev, dir.ino, stamp].join("/")).digest("hex");
  } catch { return; }
}

const unconfirmed = () => new WebError(409, "mcp_unconfirmed", "Pi 未确认重连结果，请刷新服务状态。");
const unsafe = () => new WebError(409, "mcp_source_changed", "无法核对当前 MCP 服务来源。请在本机 Pi 中核对设置。");
const line = /^([\w-]{1,128}): (disabled|connecting|connected|failed|closed|starting|disconnected, reconnects on next call|needs sign-in, run \/mcp login \1)(?:, (\d{1,7}) tools)? \((codemode|direct|deferred|hidden)\)$/u;

// The built-in command sends plain text through ctx.ui.notify. Only project
// fixed statuses and counts. Errors may contain command output or credentials.
export function parseMcpStatus(text: string) {
  const result: { name: string; status: string; count: number; exposure: string }[] = [];
  for (const value of text.slice(0, 128 * 1024).split("\n")) {
    const match = line.exec(value);
    if (!match) continue;
    const [, name, raw, tools, exposure] = match;
    const status = raw.startsWith("needs") ? "needs-auth" : raw.startsWith("disconnected") ? "disconnected" : raw;
    result.push({ name, status, count: Number(tools ?? 0), exposure });
    if (result.length === 512) break;
  }
  return result;
}

export class McpRuntime {
  #loaded?: string;
  #capture?: (text: string) => void;
  busy = false;
  constructor(readonly profile: string | undefined, readonly cwd: string, readonly peer: Peer) {
    this.#loaded = revision(profile, cwd);
  }

  known(expected: string) {
    return this.#loaded === expected && revision(this.profile, this.cwd) === expected;
  }

  async reload<T>(operation: () => Promise<T>) {
    if (this.busy) throw unsafe();
    this.busy = true;
    const before = revision(this.profile, this.cwd);
    this.#loaded = undefined;
    try {
      const result = await operation();
      if (before === revision(this.profile, this.cwd)) this.#loaded = before;
      return result;
    } finally { this.busy = false; }
  }

  capture(frame: WireObject) {
    if (!this.#capture || frame.method !== "notify") return false;
    if (frame.notifyType === "info" && typeof frame.message === "string") this.#capture(frame.message);
    return true;
  }

  async #invoke(message: string, accept: (text: string) => void, guard?: () => boolean) {
    const commands = array((await this.peer.request("get_commands", {}, 8000)).commands).map(record)
      .filter(command => command.name === "mcp");
    const info = record(commands[0]?.sourceInfo);
    if (commands.length !== 1 || commands[0].source !== "extension" || info.source !== "builtin" ||
        info.path !== "builtin:mcp" || info.scope !== "temporary" || info.origin !== "top-level" || guard?.() === false) throw unsafe();
    this.#capture = accept;
    try {
      const reply = await this.peer.request("prompt", { message }, 25_000);
      if (reply.disposition !== "handled") throw unconfirmed();
    } finally { this.#capture = undefined; }
  }

  async inspect(view: McpView, reconnect?: string) {
    if (this.busy) throw unsafe();
    this.busy = true;
    const known = () => this.known(view.revision);
    try {
      const read = async () => {
        let live: ReturnType<typeof parseMcpStatus> = [];
        await this.#invoke("/mcp", text => {
          const rows = parseMcpStatus(text);
          if (rows.length) live = rows;
        });
        return live;
      };
      let live = await read();
      if (reconnect) {
        const server = view.servers.find(row => row.name === reconnect);
        const current = live.find(row => row.name === reconnect);
        if (!known() || view.skipped || !server?.enabled || !current || current.status === "disabled" || current.exposure !== server.exposure) throw unsafe();
        let ok = false;
        await this.#invoke("/mcp reconnect " + server.name, text => {
          if (text.startsWith('Reconnected to MCP server "' + server.name + '" (connected')) ok = true;
        }, known);
        if (!ok) throw unconfirmed();
        live = await read();
        if (!known() || !live.some(item => item.name === reconnect && item.status === "connected")) throw unconfirmed();
      }
      return { ...view, live, runtime: known() ? "verified" : "different", reconnected: Boolean(reconnect) };
    } catch (error) {
      if (reconnect) throw error instanceof WebError && error.code === "mcp_source_changed" ? error : unconfirmed();
      return { ...view, runtime: "unavailable" };
    } finally { this.busy = false; }
  }
}
