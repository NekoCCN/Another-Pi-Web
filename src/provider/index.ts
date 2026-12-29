import { PeerPlugins } from "../plugin-bridge.ts";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { HistoryRowSink } from "../bounded-messages.ts";
import { WebError, array } from "../protocol.ts";
import type { WireObject } from "../protocol.ts";
import { readOwnedJournalHeader } from "../cli-history.ts";
import { claimPiJournal, type PiJournalLease } from "../../native/web-pi-history.mjs";
import { changed, journal } from "./journal.ts";
import { PiSession, type Delegate } from "./session.ts";
import { PiAccount } from "./account.ts";
import { mcpAuthControl, mcpView, scopeControl, trustView } from "./controls.ts";
import { McpAuthorizations } from "./mcp-auth.ts";
import { registeredModel } from "../model-options.ts";

const unavailable = () => new WebError(503, "engine_unavailable", "找不到可用的 Pi，请检查 pi --version 和 ANOTHER_PI_WEB_BIN。");

/** Pi has one RPC stream per session. Keep independent child failures scoped to that route. */
export class Provider {
  readonly #sessions = new Map<string, PiSession>();
  readonly #opening = new Set<string>();
  readonly #leases = new Map<string, PiJournalLease>();
  readonly #stopping = new Set<Promise<void>>();
  readonly #profile: string;
  readonly #account: PiAccount;
  readonly #mcpAuth: McpAuthorizations;
  readonly #trust = new WeakMap<PiSession, { revision: string; expires: number; allow: string; deny: string }>();
  readonly env: NodeJS.ProcessEnv;
  #stopped = false;

  constructor(readonly command: readonly [string, ...string[]], readonly cwd: string,
    readonly onEvent: (frame: WireObject) => void, _onExit: (error: WebError) => void,
    env: NodeJS.ProcessEnv = process.env, private readonly delegate?: Delegate) {
    this.#profile = resolve(env.PI_CODING_AGENT_DIR || join(env.HOME || env.USERPROFILE || homedir(), ".pi", "agent"));
    this.env = { ...env, PI_CODING_AGENT_DIR: this.#profile };
    this.#account = new PiAccount(command, this.env, this.#profile);
    this.#mcpAuth = new McpAuthorizations(this.#account);
  }

  async #probe() {
    const mode = this.command.indexOf("--mode");
    const args = mode > 1 ? this.command.slice(1, mode) : [];
    const serverVersion = await new Promise<string>((resolve, reject) => {
      execFile(this.command[0], [...args, "--version"], { cwd: this.cwd, env: { ...this.env, PI_OFFLINE: "1" },
        timeout: 8_000, windowsHide: true, maxBuffer: 64 * 1024 }, (error, output) => {
        if (error || typeof output !== "string") return reject(unavailable());
        const version = /^(?:pi(?:-coding-agent)?\s+(?:version\s+)?v?)?(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?)$/iu.exec(output.trim())?.[1];
        if (!version) reject(unavailable());
        else resolve(version);
      });
    });
    return { mode: "multi", protocolVersion: 1, serverVersion,
      capabilities: ["release_caller_aware", "session_held", "session_model_scope", "entries_tail"] };
  }

  async #open(fields: WireObject, timeout: number) {
    const key = String(fields.sessionPath ?? fields.durableSessionId ?? crypto.randomUUID());
    const held = () => new WebError(409, "session_held", "这个 Pi 会话已在工作台中打开。");
    if (this.#opening.has(key) || (fields.sessionPath === undefined && fields.durableSessionId !== undefined &&
        [...this.#sessions.values()].some(session => session.source.id === fields.durableSessionId))) throw held();
    const plugins = fields.peerPlugins instanceof PeerPlugins ? fields.peerPlugins : undefined;
    this.#opening.add(key);
    let lease: PiJournalLease | undefined;
    try {
      if (plugins) {
        if (fields.isChild || !fields.retain_on_disconnect || (fields.durableSessionId && fields.sessionPath)) throw changed();
        await plugins.stage();
      }
      const source = await journal(fields, this.#profile);
      if (this.#stopped) throw unavailable();
      if ([...this.#sessions.values()].some(s => s.source.path === source.path || s.source.id === source.id)) throw held();
      const claim = claimPiJournal(source.path, this.#profile);
      if (claim.status === "in_use") throw held();
      if (claim.status === "ok") {
        lease = claim;
        // A different workbench may have moved the file after journal() read
        // it. Pi must never recreate that stale session during --session.
        const header = await readOwnedJournalHeader(source.path);
        if (!lease.valid() || header?.sessionId !== source.id || header.cwd !== source.cwd || header.version !== 3) throw changed();
        if (this.#stopped) throw unavailable();
      } else if (claim.status !== "outside") throw changed();
      const session = new PiSession(source, this.command, this.env, fields, this.onEvent, () => {
        if (this.#sessions.delete(session.route)) {
          this.onEvent({ type: "session_closed", sessionId: session.route, reason: "engine_disconnected" });
          void this.#stop(session);
        }
      }, lease?.fd, plugins, this.delegate);
      if (lease) this.#leases.set(session.route, lease);
      lease = undefined;
      this.#sessions.set(session.route, session);
      try { return await session.open(timeout); }
      catch (error) {
        await this.#stop(session);
        throw error;
      }
    } catch (error) {
      await plugins?.close();
      if (error instanceof WebError) throw error;
      throw new WebError(409, "session_open_failed", "无法创建或打开 Pi 会话，请检查目录与日志权限。");
    } finally {
      lease?.release();
      this.#opening.delete(key);
    }
  }

  async #stop(session: PiSession) {
    this.#sessions.delete(session.route);
    this.#mcpAuth.cancel(session);
    const stopped = session.stop();
    this.#stopping.add(stopped);
    try { await stopped; }
    finally {
      this.#leases.get(session.route)?.release();
      this.#leases.delete(session.route);
      this.#stopping.delete(stopped);
    }
  }

  async request(type: string, fields: WireObject = {}, timeout = 30_000, onHistoryRow?: HistoryRowSink): Promise<WireObject> {
    if (this.#stopped) throw unavailable();
    switch (type) {
      case "get_protocol_info": return this.#probe();
      case "set_client_info": return {};
      case "pi_account": return this.#account.request(fields, timeout);
      case "open_session": return this.#open(fields, timeout);
      case "list_sessions": return { sessions: [...this.#sessions.values()].filter(value => !value.isChild).map(value => value.summary) };
    }
    const { sessionId, ...input } = fields;
    const session = typeof sessionId === "string" && this.#sessions.get(sessionId);
    if (!session) throw new WebError(409, "unknown_session", "Pi 会话未打开，请重新恢复会话。");
    if (type === "provider_scope") {
      const { directLocal, ...body } = input;
      if (directLocal !== true || session.isChild || this.env.ANOTHER_PI_WEB_MANAGED_SERVICE === "1" ||
          this.env.ANOTHER_PI_WEB_SERVICE_STDIN === "1") {
        throw new WebError(403, "scope_local_only", "请从前台启动的本机直连工作台管理 Pi 设置。");
      }
      const action = scopeControl.parse(body);
      if (action.action === "scopeSet") {
        const { models } = await session.request("get_available_models", {}, timeout);
        if (action.items.some(item => typeof item !== "number" && !registeredModel(models, item))) {
          throw new WebError(409, "scope_model_missing", "选择的模型已不可用，请刷新模型列表。");
        }
      }
      if (action.action === "scopeSet" || action.action === "packageSet" || action.action === "mcpSet" ||
          action.action === "mcpLogin" || action.action === "mcpLoginSave" || action.action === "mcpLogout" ||
          action.action === "mcpReconnect" || action.action === "trustSet") {
        const state = await session.request("get_state", {}, timeout);
        if (state.isStreaming || state.isCompacting || state.isBashRunning || state.pendingMessageCount ||
            array(state.pendingDialogs).length || !this.#sessions.has(session.route)) {
          throw new WebError(409, "session_busy", "请等当前会话空闲后再修改 Pi 设置。");
        }
      }
      const auth = mcpAuthControl.safeParse(action);
      if (auth.success) return this.#mcpAuth.request(session, auth.data);
      if (action.action === "trustRead" || action.action === "trustSet") {
        const stale = () => new WebError(409, "trust_conflict", "当前目录或信任记录已变化，请刷新后重新核对。");
        if (action.cwd !== session.source.cwd) throw stale();
        if (action.action === "trustSet") {
          const review = this.#trust.get(session);
          if (!review || review.expires <= Date.now() || action.revision !== review.revision ||
              action.receipt !== (action.trusted ? review.allow : review.deny)) throw stale();
          this.#trust.delete(session);
        }
        const saved = trustView.parse(await this.#account.scope({ ...action, cwd: session.source.cwd }, timeout));
        if (!this.#sessions.has(session.route)) throw changed();
        const allow = crypto.randomUUID(), deny = crypto.randomUUID();
        this.#trust.set(session, { allow, deny, revision: saved.revision, expires: Date.now() + 120_000 });
        return { ...saved, allow, deny };
      }
      if (action.action === "mcpRead" || action.action === "mcpSet" || action.action === "mcpReconnect") {
        const account = mcpView.parse(await this.#account.scope(action.action === "mcpReconnect" ? { action: "mcpRead" } : action, timeout));
        if (!this.#sessions.has(session.route)) throw changed();
        if (action.action === "mcpReconnect" && (action.revision !== account.revision || account.skipped ||
            !account.servers.some(item => item.enabled && item.name === action.name))) {
          throw new WebError(409, "mcp_conflict", "MCP 服务已更改或停用，请刷新后核对。");
        }
        return session.mcp(account, action.action === "mcpReconnect" ? action.name : undefined);
      }
      return this.#account.scope(action, timeout);
    }
    if (type === "close_session" || type === "release_session") {
      if (type === "release_session") {
        const state = await session.request("get_state", {}, timeout);
        if (state.isStreaming || state.isCompacting || state.isBashRunning || state.pendingMessageCount ||
          array(state.pendingDialogs).length) throw new WebError(409, "session_busy", "请等当前回合和待处理输入结束后再交接。");
      }
      await this.#stop(session);
      return type === "close_session" ? {} : { released: true, session_path: session.source.path,
        dropped: { deliveries: [], user_messages: [] } };
    }
    return session.request(type, input, timeout, onHistoryRow);
  }

  async stop() {
    this.#stopped = true;
    await Promise.allSettled([this.#account.stop(), this.#mcpAuth.stop(), ...[...this.#sessions.values()].map(session => this.#stop(session))]);
    await Promise.allSettled(this.#stopping);
  }
}
