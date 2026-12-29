import { reportZip } from "./report.ts";
import type { PeerPlugins } from "../plugin-bridge.ts";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { HistoryRowSink } from "../bounded-messages.ts";
import { WebError, array, dialog, pick, record } from "../protocol.ts";
import type { WireObject } from "../protocol.ts";
import { inventory, llamaResult, piMode, providerControl, providerSettings } from "./controls.ts";
import { changed, entriesPage, header, instructions } from "./journal.ts";
import { inspectJsonl } from "./jsonl.ts";
import type { McpView } from "./controls.ts";
import { McpRuntime } from "./mcp.ts";
import { Peer } from "./peer.ts";
import { PiWorkflow } from "./pi-workflow.ts";
import { projectShellMessage, UserShell } from "./shell.ts";
import { PartialMessage } from "./stream.ts";

const unsupported = () => new WebError(409, "unsupported", "当前 Pi 会话不提供这项操作。");
const busy = () => new WebError(409, "session_busy", "请等待当前回合和队列结束。");
const noDialog = () => new WebError(409, "unknown_dialog", "这项 Pi 交互已结束。");
const privateInput = /\b(?:password|passphrase|api[-_ ]?key|private key|access token|oauth|sign[- ]in|login code|credential)\b|密码|私钥|密钥|口令|登录码|验证码|凭据/iu;
const str = (value: unknown) => typeof value === "string" ? value : "";
const maxControls = 128;

type Source = { cwd: string; id: string; path: string };
type Dialog = { value: WireObject; timer?: ReturnType<typeof setTimeout> };
type Receipt = { data?: WireObject };
export type Delegate = (parent: string, callId: string, input: unknown, signal: AbortSignal) => Promise<string>;

export class PiSession {
  readonly route = crypto.randomUUID();
  readonly #peer: Peer;
  readonly #mcp: McpRuntime;
  readonly #channel = "apw-" + crypto.randomUUID().replaceAll("-", "");
  readonly #receipts = new Map<string, Receipt>();
  readonly #requests = new Map<string, { signature: string; pending: Promise<WireObject> }>();
  readonly #dialogs = new Map<string, Dialog>();
  readonly #delegations = new Map<string, AbortController | null>();
  readonly #status = new Map<string, string>();
  readonly #widgets = new Map<string, string[]>();
  readonly #shells = new Map<string, WireObject>();
  readonly #userShell: UserShell;
  #userShellRow?: WireObject;
  readonly #partial = new PartialMessage();
  readonly #workflow?: PiWorkflow;
  #bridge?: { cwd: string; id: string; mode: string; subagent?: string };
  #treeBusy = false;
  #stats?: Promise<WireObject>;
  #queue: WireObject[] = [];
  #ready = false;
  #autoTitle: boolean;
  #title?: string;
  #editorText?: string;
  #currentTurnId?: string;
  #latestCacheHitRate?: number;
  #shellNumber = 0;
  #archived?: boolean;
  #settled?: boolean;
  #retrying = false;
  #autoRetry?: boolean;
  #scratch: boolean;
  readonly isChild: boolean;
  #startupDialog = false;

  constructor(readonly source: Source, command: readonly [string, ...string[]], env: NodeJS.ProcessEnv, fields: WireObject,
    readonly emit: (event: WireObject) => void, onExit: () => void, leaseFd?: number, private readonly plugins?: PeerPlugins,
    private readonly delegate?: Delegate) {
    this.#autoTitle = fields.auto_title === true;
    this.isChild = fields.isChild === true;
    this.#scratch = basename(source.path) === "source.jsonl" && !fields.retain_on_disconnect;
    if (!this.#scratch && !this.isChild && env.PI_CODING_AGENT_DIR) {
      this.#workflow = new PiWorkflow(env.PI_CODING_AGENT_DIR, source);
    }
    const args = [...command.slice(1)];
    for (const path of plugins?.skills ?? []) args.push("--skill", path);
    for (const path of plugins?.prompts ?? []) args.push("--prompt-template", path);
    if (this.isChild || this.#scratch) {
      for (let i = args.length - 2; i >= 0; i--) {
        if (args[i] === "--extension" && ["web-send-file.mjs", "web-genui.mjs"].includes(basename(args[i + 1]))) args.splice(i, 2);
      }
      const { OMO_WEB_LINK_BRIDGE, OMO_WEB_LINK_SECRET, OMO_WEB_SEND_FILE_BRIDGE, OMO_WEB_SEND_FILE_SECRET, ...rest } = env;
      env = { ...rest, ANOTHER_PI_WEB_CHILD: "1" };
    }
    const { ANOTHER_PI_WEB_ALLOW_SHELL, ...piEnv } = env;
    this.#peer = new Peer([command[0], ...args, "--session-dir", dirname(source.path), "--session", source.path],
      source.cwd, frame => this.#receive(frame), onExit, { ...piEnv, PI_OFFLINE: "1", ANOTHER_PI_WEB_CHANNEL: this.#channel,
        ANOTHER_PI_WEB_SUBAGENT: delegate && !this.isChild && !this.#scratch ? "1" : undefined,
        ANOTHER_PI_WEB_PEER_MCP: plugins ? JSON.stringify(plugins.servers) : undefined }, leaseFd);
    this.#mcp = new McpRuntime(env.PI_CODING_AGENT_DIR, source.cwd, this.#peer);
    this.#userShell = new UserShell(ANOTHER_PI_WEB_ALLOW_SHELL === "1" && !this.#scratch && !this.isChild,
      source.cwd, this.#peer, message => {
        this.#userShellRow = this.#userShell.running ?
          { id: `bash_${++this.#shellNumber}`, description: "bash", startedAtMs: Date.now() } : undefined;
        this.#shellEvent();
        if (message) {
          this.#stats = undefined;
          this.#notify({ type: "message_end", message });
        }
      });
  }

  get summary() {
    return { sessionId: this.route, cwd: this.source.cwd, sessionPath: this.source.path,
      durableSessionId: this.source.id, attachments: 1 };
  }

  async #checkPlugins(timeout?: number, skill = false) {
    const { plugins } = this;
    if (!skill && !plugins?.skills.length && !plugins?.prompts.length) return [];
    const commands = array((await this.#peer.request("get_commands", {}, timeout)).commands).map(record);
    if (plugins) for (const path of [...plugins.skills, ...plugins.prompts]) {
      const isSkill = basename(path) === "SKILL.md";
      const name = isSkill ? "skill:" + basename(dirname(path)) : basename(path, ".md");
      const found = commands.filter(item => item.name === name);
      if (found.length !== 1 || found[0].source !== (isSkill ? "skill" : "prompt") ||
          record(found[0].sourceInfo).path !== path) {
        throw new WebError(409, "plugin_conflict", "Pi 未载入已选的 Codex 资源。请移除重名项后重载，或另开会话。");
      }
    }
    return commands;
  }

  async open(timeout: number) {
    try {
      const state = await this.#state(timeout);
      await this.#checkPlugins(timeout);
      this.#ready = true;
      if (state.sessionName) this.#autoTitle = false;
      return { sessionId: this.route, state, attached: false };
    } catch (error) {
      if (this.#startupDialog) throw new WebError(409, "startup_dialog",
        "Pi 扩展在启动时请求交互，请先在本机终端完成扩展设置。");
      throw error;
    }
  }

  stop() {
    this.#cancelDelegations();
    this.#userShell.stop();
    for (const pending of this.#dialogs.values()) clearTimeout(pending.timer);
    this.#dialogs.clear();
    return this.#peer.stop().finally(() => this.plugins?.close());
  }

  #notify(event: WireObject) {
    this.emit({ ...event, sessionId: this.route });
  }

  #receive(frame: WireObject) {
    if (this.#currentTurnId && this.#bridge?.subagent !== "subagent") this.#workflow?.observe(frame);
    switch (frame.type) {
      case "extension_ui_request": return this.#ui(frame);
      case "extension_error":
        this.#notify({ type: "extension_error", error: "Pi 扩展出现错误，请在本机检查扩展设置。" });
        return;
      case "agent_start":
        this.#stats = undefined;
        break;
      case "turn_start":
        this.#currentTurnId = crypto.randomUUID();
        frame = { ...frame, turnId: this.#currentTurnId };
        break;
      case "agent_settled":
        this.#cancelDelegations();
        this.#currentTurnId = undefined;
        this.#retrying = false;
        this.#stats = undefined;
        if (frame.aborted === true) for (const id of this.#dialogs.keys()) this.#resolve(id);
        if (this.#shells.size) {
          this.#shells.clear();
          this.#shellEvent();
        }
        break;
      case "auto_retry_start": this.#retrying = true; break;
      case "auto_retry_end": this.#retrying = false; break;
      case "compaction_end":
      case "entry_appended": this.#stats = undefined; break;
      case "message_end": {
        this.#stats = undefined;
        const message = record(frame.message);
        if (message.role === "assistant") {
          const { input, cacheRead, cacheWrite } = record(message.usage);
          this.#latestCacheHitRate = typeof input === "number" && typeof cacheRead === "number" &&
            typeof cacheWrite === "number" && input + cacheRead + cacheWrite > 0
            ? 100 * cacheRead / (input + cacheRead + cacheWrite) : undefined;
        }
        break;
      }
      case "queue_update":
        this.#queue = ["steering", "followUp"].flatMap(key => array(frame[key]).map(item =>
          ({ text: str(item) || str(record(item).text), requestedMode: key === "steering" ? "steer" : "followUp", state: "queued" })));
        break;
      case "tool_execution_start":
        if (this.#bridge?.subagent && frame.toolName === this.#bridge.subagent && this.#currentTurnId &&
            this.#delegations.size < maxControls && !this.#delegations.has(str(frame.toolCallId))) {
          this.#delegations.set(str(frame.toolCallId), null);
        }
        if (frame.toolName === "bash" || frame.toolName === "powershell") {
          this.#shells.set(str(frame.toolCallId), { id: `bash_${++this.#shellNumber}`,
            description: frame.toolName, startedAtMs: Date.now() });
          this.#shellEvent();
        }
        break;
      case "tool_execution_end":
        if (this.#bridge?.subagent && frame.toolName === this.#bridge.subagent) {
          this.#delegations.get(str(frame.toolCallId))?.abort();
          this.#delegations.delete(str(frame.toolCallId));
        }
        if (this.#shells.delete(str(frame.toolCallId))) this.#shellEvent();
        break;
      case "thinking_level_changed":
        this.#notify({ type: "model_changed", thinkingLevel: frame.level });
        return;
      case "session_info_changed": this.#autoTitle = false; break;
    }
    const event = this.#partial.receive(frame);
    if (event) this.#notify(event);
  }

  #shellEvent() {
    this.#notify({ type: "extension_event", name: "omo.terminal.background", data: this.#shellRoster() });
  }

  #shellRoster() {
    const sessions = [...this.#shells.values()];
    if (this.#userShellRow) sessions.push(this.#userShellRow);
    return { status: "ok", activeCount: sessions.length, sessions };
  }

  #cancelDelegations() {
    for (const controller of this.#delegations.values()) controller?.abort();
    this.#delegations.clear();
  }

  async #delegate(id: string, payload: string) {
    let value: string | undefined;
    try {
      const { id: callId, input } = record(JSON.parse(payload));
      if (this.delegate && this.#ready && !this.#archived && !this.isChild && !this.#scratch &&
          this.#bridge?.mode === "standard" && typeof callId === "string" && callId && this.#delegations.get(callId) === null) {
        const controller = new AbortController();
        this.#delegations.set(callId, controller);
        value = await this.delegate(this.route, callId, input, controller.signal);
        if (controller.signal.aborted) return;
        this.#delegations.delete(callId);
      }
    } catch { /* Do not expose private channel or provider errors. */ }
    await this.#peer.answer(value === undefined ? { id, cancelled: true } : { id, value }).catch(() => {});
  }

  #ui(frame: WireObject) {
    if (this.#mcp.capture(frame)) return;
    if (frame.method === "setStatus" && frame.statusKey === this.#channel) {
      let value: WireObject;
      try { value = record(JSON.parse(str(frame.statusText))); } catch { return; }
      if (value.kind === "ready") {
        const subagent = value.subagent === "subagent" || value.subagent === "omo_subagent" ? value.subagent : undefined;
        this.#bridge = { id: str(value.id), cwd: str(value.cwd), mode: str(value.mode), subagent };
      } else if (value.kind === "receipt") {
        const receipt = this.#receipts.get(str(value.id));
        if (receipt) receipt.data = record(value.data);
      }
      return;
    }
    const id = str(frame.id);
    if (!id || id.length > 200) return;
    if (frame.method === "input" && frame.title === this.#channel) return void this.#delegate(id, str(frame.placeholder));
    const open = ["select", "confirm", "input", "editor"].includes(str(frame.method));
    if (open && !this.#ready) {
      this.#startupDialog = true;
      void this.stop();
      return;
    }
    if (frame.secret === true || frame.private === true || frame.privateInput ||
      (open && frame.method !== "confirm" && privateInput.test([frame.title, frame.placeholder, frame.message].join(" ")))) {
      if (open) void this.#peer.answer({ id, cancelled: true }).catch(() => undefined);
      this.#notify({ type: "extension_ui_request", method: "notify", notifyType: "warning",
        message: "请在本机 Pi 终端重新发起并完成私密输入。" });
      return;
    }
    if (open) {
      const value = dialog(frame);
      if (!value || this.#dialogs.has(id) || this.#dialogs.size >= maxControls) {
        void this.#peer.answer({ id, cancelled: true }).catch(() => undefined);
        return;
      }
      const pending: Dialog = { value };
      if (typeof frame.timeout === "number" && frame.timeout > 0 && frame.timeout <= 2_147_483_647) {
        value.deadlineAtMs = Date.now() + frame.timeout;
        pending.timer = setTimeout(() => this.#resolve(id), frame.timeout);
      }
      this.#dialogs.set(id, pending);
      this.#notify(value);
    } else if (frame.method === "setStatus") {
      const key = str(frame.statusKey).slice(0, 160);
      if (!frame.statusText) this.#status.delete(key);
      else if (this.#status.has(key) || this.#status.size < maxControls) this.#status.set(key, str(frame.statusText).slice(0, 2000));
    } else if (frame.method === "setWidget") {
      const key = str(frame.widgetKey).slice(0, 160);
      if (!Array.isArray(frame.widgetLines)) this.#widgets.delete(key);
      else if (this.#widgets.has(key) || this.#widgets.size < 32)
        this.#widgets.set(key, frame.widgetLines.slice(0, 40).map(line => str(line).slice(0, 640)));
    } else if (frame.method === "setTitle") this.#title = str(frame.title).slice(0, 240);
    else if (frame.method === "set_editor_text") this.#editorText = str(frame.text).slice(0, 200_000);
    else if (frame.method === "notify") this.#notify(frame);
  }

  #resolve(id: string) {
    const pending = this.#dialogs.get(id);
    if (!pending) return;
    this.#dialogs.delete(id);
    clearTimeout(pending.timer);
    this.#notify({ type: "extension_ui_resolved", id });
  }

  async #answer(fields: WireObject) {
    const id = str(fields.uiRequestId);
    const pending = this.#dialogs.get(id);
    if (!pending) throw noDialog();
    const request = pending.value;
    const response = fields.cancelled === true ? { cancelled: true } :
      request.method === "confirm" ? { confirmed: fields.confirmed } : { value: fields.value };
    if (!fields.cancelled && (request.method === "confirm" ? typeof fields.confirmed !== "boolean" :
      typeof fields.value !== "string" || (request.method === "select" && !array(request.options).includes(fields.value)))) {
      throw new WebError(400, "invalid_answer", "与 Pi 请求不匹配的回答。");
    }
    this.#dialogs.delete(id);
    clearTimeout(pending.timer);
    await this.#peer.answer({ id, ...response });
    return {};
  }

  async #state(timeout?: number, includeUserShell = true): Promise<WireObject> {
    const [raw, stats] = await Promise.all([this.#peer.request("get_state", {}, timeout),
      this.#stats ??= this.#peer.request("get_session_stats", {}, timeout).catch(() => ({} as WireObject))]);
    const { cwd, path, id } = this.source;
    if (raw.sessionId !== id || raw.sessionFile !== path || (raw.cwd !== undefined && raw.cwd !== cwd) ||
      (this.#bridge && (this.#bridge.id !== id || this.#bridge.cwd !== cwd))) throw changed();
    return { ...raw, cwd, isBashRunning: raw.isBashRunning === true || this.#shells.size > 0 || (includeUserShell && this.#userShell.running),
      runPaused: false, currentTurnId: this.#currentTurnId,
      pendingDialogs: Array.from(this.#dialogs.values(), pending => pending.value), pendingQuestions: [],
      archived: this.#archived, settled: this.#settled, contextUsage: stats.contextUsage,
      usageTotals: { ...record(stats.tokens), latestCacheHitRate: this.#latestCacheHitRate } };
  }

  async #extension(type: string, fields: WireObject = {}, timeout = 15_000) {
    if (!this.#bridge) throw unsupported();
    const registry = await this.#peer.request("get_commands", {}, timeout);
    if (!array(registry.commands).some(raw => {
      const command = record(raw);
      return command.name === this.#channel && command.source === "extension" &&
        basename(str(record(command.sourceInfo).path)) === "web-pi.mjs";
    })) throw unsupported();
    const id = crypto.randomUUID();
    const previous = this.#bridge;
    const receipt: Receipt = {};
    this.#receipts.set(id, receipt);
    try {
      const message = `/${this.#channel} ${JSON.stringify({ ...fields, id, type })}`;
      const reply = await this.#peer.request("prompt", { message }, timeout);
      if (type === "reload" && reply.disposition === "handled" && previous !== this.#bridge &&
          this.#bridge.id === this.source.id && this.#bridge.cwd === this.source.cwd) return { reloaded: true } as WireObject;
      if (!receipt.data || reply.disposition !== "handled") {
        throw new WebError(502, "pi_control_unconfirmed", "Pi 未确认操作结果，请刷新后核对。");
      }
      const { error, mode } = receipt.data;
      if (error === "streaming") throw busy();
      if (error === "stale_leaf" || error === "not_found") throw new WebError(409, error, "会话位置已变化，请刷新会话树。");
      if (error) throw new WebError(409, "pi_control_failed", "Pi 无法完成本次操作，请核对会话状态。");
      if (typeof mode === "string") this.#bridge.mode = mode;
      return receipt.data;
    } finally { this.#receipts.delete(id); }
  }

  async #options() {
    // A short command can settle while the tool inventory is loading. The
    // shell view samples its own current activity once both RPCs finish.
    const [state, extra] = await Promise.all([this.#state(undefined, false),
      this.#bridge ? this.#extension("inspect", { inventory: true }) : undefined]);
    return { ...pick(state, ["steeringMode", "followUpMode"]), model: pick(record(state.model), ["provider", "id"]),
      bridge: Boolean(extra), mode: extra?.mode ?? "standard",
      ...inventory.parse(extra ?? {}), shell: this.#userShell.view(state, extra), autoRetry: extra?.autoRetry ?? this.#autoRetry,
      askBeforeTools: extra?.askBeforeTools === true, trusted: extra?.trusted, retrying: this.#retrying,
      status: Array.from(this.#status, ([key, text]) => ({ key, text })),
      widgets: Array.from(this.#widgets, ([key, lines]) => ({ key, lines })), editorText: this.#editorText, title: this.#title };
  }

  async #configure(fields: WireObject) {
    const parsed = providerSettings.safeParse(fields);
    if (!parsed.success) throw new WebError(400, "invalid_input", "Pi 设置无效。");
    const data = parsed.data;
    if (data.mode || data.activeTools || data.askBeforeTools !== undefined) {
      await this.#extension("configure", pick(data, ["mode", "activeTools", "askBeforeTools"]));
      this.#notify({ type: "loaded_surfaces_changed" });
    }
    if (data.steeringMode) await this.#peer.request("set_steering_mode", { mode: data.steeringMode });
    if (data.followUpMode) await this.#peer.request("set_follow_up_mode", { mode: data.followUpMode });
    if (data.autoRetry !== undefined) {
      await this.#peer.request("set_auto_retry", { enabled: data.autoRetry });
      this.#autoRetry = data.autoRetry;
    }
    return this.#options();
  }

  async #control(fields: WireObject): Promise<WireObject> {
    const parsed = providerControl.safeParse(fields);
    if (!parsed.success) throw new WebError(400, "invalid_input", "Pi 操作无效。");
    const { action } = parsed.data;
    if (action === "piChildTranscript") return this.#workflow?.read(parsed.data.callId, parsed.data.index) ?? { entries: [] };
    if (action === "bash") return this.#userShell.start(parsed.data, () =>
      Promise.all([this.#state(), this.#extension("inspect")]));
    if (action === "abortBash") return this.#userShell.cancel(parsed.data);
    if (this.#userShell.busy) throw busy();
    if (action === "report") {
      if (this.isChild || this.#scratch) throw unsupported();
      const { reason, includeDetails } = parsed.data;
      return reportZip(async path => (await this.#extension("report", { path, reason, includeDetails }, 40_000)).saved === true);
    }
    if (action === "llama") {
      if (this.isChild || this.#scratch) throw unsupported();
      const result = llamaResult.safeParse(await this.#extension("llama", parsed.data.input, 28_000));
      if (!result.success) throw unsupported();
      if (result.data.synced) this.#notify({ type: "model_changed" });
      return result.data;
    }
    if (action === "abortRetry") return this.#peer.request("abort_retry");
    if (action === "bookmark") return this.#changeTree("bookmark", pick(parsed.data, ["targetId", "expectedLeafId", "label"]));
    if (action === "journalCheck" || action === "exportJsonl") {
      const idle = async () => {
        const state = await this.#state();
        if (this.isChild || this.#scratch || this.#treeBusy || this.#retrying || state.isStreaming || state.isCompacting ||
            state.isBashRunning || state.pendingMessageCount || this.#dialogs.size) throw busy();
      };
      await idle();
      const result = await inspectJsonl(this.source, () => this.#peer.request("get_entries"),
        action === "exportJsonl" ? parsed.data.scope : undefined);
      await idle();
      return result;
    }
    if (action === "exportHtml") {
      const dir = await mkdtemp(join(this.source.cwd, ".another-pi-export-"));
      const path = join(dir, "session.html");
      const result = await this.#peer.request("export_html", { outputPath: path }, 90_000);
      if (result.path !== path || !(await lstat(path)).isFile()) throw changed();
      return { path };
    }
    if (action === "reload") {
      const receipt = await this.#mcp.reload(async () => {
        const result = await this.#extension("reload", {}, 45_000);
        await this.#checkPlugins();
        return result;
      });
      this.#notify({ type: "loaded_surfaces_changed" });
      return receipt;
    }
    await this.#modelChange(action === "cycleModel" ? "cycle_model" : "cycle_thinking_level", {});
    return {};
  }

  async #changeTree(type: "bookmark" | "navigate", fields: WireObject, timeout?: number) {
    if (this.#treeBusy) throw busy();
    this.#treeBusy = true;
    try {
      return await this.#extension(type, fields, timeout);
    } finally {
      this.#stats = undefined;
      this.#treeBusy = false;
    }
  }

  async #modelChange(type: string, fields: WireObject) {
    const result = await this.#peer.request(type, fields);
    this.#stats = undefined;
    const next = await this.#state();
    this.#notify({ type: "model_changed", model: next.model, thinkingLevel: next.thinkingLevel });
    return result;
  }

  async #send(type: string, fields: WireObject, timeout?: number) {
    const id = str(fields.clientMessageId);
    const signature = id && createHash("sha256").update(JSON.stringify([
      type, fields.titleHint ?? fields.message, fields.expectedTurnId, fields.images,
    ])).digest("hex");
    const earlier = id && this.#requests.get(id);
    if (earlier) {
      if (earlier.signature !== signature) throw new WebError(409, "client_message_id_conflict", "这条消息编号已经用于其他输入。");
      return { ...await earlier.pending, duplicate: true };
    }
    const send = async () => {
      let message = str(fields.message);
      const skill = /^\$([a-zA-Z0-9-]{1,64})(?:\s|$)/u.exec(message);
      // A reload can replace a temporary resource with a same-name local file.
      if (skill || this.plugins) {
        const commands = await this.#checkPlugins(timeout, !!skill);
        if (this.#mcp.busy) throw busy();
        if (skill && commands.some(command => command.name === "skill:" + skill[1])) message = "/skill:" + message.slice(1);
      }
      if (message.startsWith("/" + this.#channel)) throw unsupported();
      if (this.#userShell.busy) throw busy();
      // Check immediately before writing. Resolving a skill may have crossed a turn boundary.
      if (fields.expectedTurnId !== undefined && this.#currentTurnId !== fields.expectedTurnId) {
        throw new WebError(409, "stale_turn", "当前回合已变化，消息没有发送。");
      }
      const reply = await this.#peer.request(type, { message, images: fields.images }, timeout);
      if (type === "prompt" && this.#autoTitle && reply.disposition === "started" && message.trim()) {
        this.#autoTitle = false;
        const name = str(fields.titleHint || message).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 64);
        if (name) await this.#peer.request("set_session_name", { name }).catch(() => undefined);
      }
      return { ...reply, turnId: this.#currentTurnId, clientMessageId: id || undefined };
    };
    const pending = send();
    if (id) {
      this.#requests.set(id, { signature, pending });
      if (this.#requests.size > 256) this.#requests.delete(this.#requests.keys().next().value!);
    }
    try { return await pending; }
    catch (error) {
      if (id && error instanceof WebError && error.status < 500) this.#requests.delete(id);
      throw error;
    }
  }

  async #branch(type: string, fields: WireObject, timeout?: number) {
    if (!this.#scratch) throw unsupported();
    const response = await this.#peer.request(type, pick(fields, ["entryId"]), timeout);
    if (response.cancelled === true) return response;
    const state = await this.#peer.request("get_state", {}, timeout);
    if (typeof state.sessionId !== "string" || typeof state.sessionFile !== "string" ||
      dirname(state.sessionFile) !== dirname(this.source.path) || state.sessionId === this.source.id) throw changed();
    this.source.id = state.sessionId;
    this.source.path = state.sessionFile;
    this.#stats = undefined;
    return response;
  }

  mcpKnown(revision: string) {
    return !this.isChild && !this.#scratch && !this.#mcp.busy && this.#mcp.known(revision);
  }

  async mcp(view: McpView, reconnect?: string) {
    const state = await this.#state();
    if (this.isChild || this.#scratch || this.#treeBusy || this.#retrying || this.#userShell.busy || this.#dialogs.size ||
        state.isStreaming || state.isCompacting || state.pendingMessageCount || state.isBashRunning || this.#mcp.busy) {
      if (reconnect) throw busy();
      return { ...view, runtime: "busy" };
    }
    return this.#mcp.inspect(view, reconnect);
  }

  async request(type: string, fields: WireObject, timeout?: number, onHistoryRow?: HistoryRowSink): Promise<WireObject> {
    if (this.#mcp.busy && !type.startsWith("get_") && !["abort", "extension_ui_response"].includes(type)) throw busy();
    if (this.#treeBusy && !type.startsWith("get_") && !["abort", "extension_ui_response"].includes(type)) throw busy();
    if (this.#userShell.busy && !type.startsWith("get_") &&
        !["provider_options", "provider_action", "extension_request", "extension_ui_response"].includes(type) &&
        !(type === "provider_mode" && fields.value === undefined)) throw busy();
    switch (type) {
      case "get_state": return this.#state(timeout);
      case "get_messages": {
        const result = await this.#peer.request(type, {}, timeout, onHistoryRow ?
          row => onHistoryRow(projectShellMessage(row)) : undefined);
        return { ...result, messages: array(result.messages).map(row => projectShellMessage(record(row))) };
      }
      case "get_pending_inputs": return { inputs: this.#queue };
      case "get_entries": return entriesPage(await this.#peer.request(type, {}, timeout), fields);
      case "get_commands": {
        const { commands } = await this.#peer.request(type, {}, timeout);
        return { commands: array(commands).filter(raw => record(raw).name !== this.#channel) };
      }
      case "get_loaded_surfaces": return pick(await this.#extension("inspect"), ["extensions", "mcpServers"]);
      case "get_model_thinking_level": return this.#extension("profile", pick(fields, ["provider", "modelId"]));
      case "get_tree":
      case "get_fork_messages":
      case "get_available_models":
      case "get_available_thinking_levels":
      case "get_last_assistant_text":
      case "get_session_stats":
      case "clear_queue": return this.#peer.request(type, {}, timeout);
      case "set_session_archived": this.#archived = Boolean(fields.archived); return {};
      case "set_session_settled": this.#settled = Boolean(fields.settled); return {};
      case "set_session_name": return this.#peer.request(type, pick(fields, ["name"]), timeout);
      case "set_model": return this.#modelChange(type, pick(fields, ["provider", "modelId"]));
      case "set_thinking_level": return this.#modelChange(type, pick(fields, ["level"]));
      case "set_auto_compaction": return this.#peer.request(type, pick(fields, ["enabled"]), timeout);
      case "compact": return this.#peer.request(type, pick(fields, ["customInstructions"]), timeout);
      case "provider_options": return this.#options();
      case "get_child_permissions": return this.#extension("child_permissions");
      case "inherit_permissions":
        if (!this.isChild) throw unsupported();
        return this.#extension("inherit_permissions", pick(fields, ["permissions"]));
      case "provider_configure": return this.#configure(fields);
      case "provider_action": return this.#control(fields);
      case "provider_mode": {
        if (!this.#bridge) throw unsupported();
        const mode = fields.value === undefined ? this.#bridge.mode : piMode.parse(fields.value);
        const changed = mode !== this.#bridge.mode;
        if (changed) await this.#extension("configure", { mode });
        return { mode: this.#bridge.mode, changed };
      }
      case "prompt":
      case "steer":
      case "follow_up": return this.#send(type, fields, timeout);
      case "abort": {
        // Pi continues pending inputs after abort unless clear_queue runs first.
        const removed = await this.#peer.request("clear_queue", {}, timeout);
        const returned = [...array(removed.steering), ...array(removed.followUp)].map(str).filter(Boolean);
        try {
          for (const id of this.#dialogs.keys()) await this.#answer({ uiRequestId: id, cancelled: true });
          await this.#peer.request(type, {}, timeout);
        } catch (error) {
          if (this.isChild || !returned.length) throw error;
          return { returned, stopUnconfirmed: true };
        }
        return returned.length ? { returned } : {};
      }
      case "extension_ui_response": return this.#answer(fields);
      case "read_project_file": return instructions(this.source.cwd, fields.path);
      case "navigate_tree": return this.#changeTree("navigate", pick(fields, ["targetId", "expectedLeafId", "summary"]), timeout);
      case "clone":
      case "fork": return this.#branch(type, fields, timeout);
      case "export_jsonl": {
        const path = join(dirname(this.source.path), "empty-native-branch.jsonl");
        if (!this.#scratch || fields.outputPath !== path) throw unsupported();
        const data = await this.#peer.request("get_entries", {}, timeout);
        const lines = [header(this.source.id, this.source.cwd), ...array(data.entries)];
        await writeFile(path, lines.map(line => JSON.stringify(line)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
        return { path };
      }
      case "extension_request":
        if (fields.name === "omo.terminal.background.get") return this.#shellRoster();
        throw unsupported();
      default: throw new WebError(400, "unknown_command", "Pi 不支持这项命令。");
    }
  }
}
