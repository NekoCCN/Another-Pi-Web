import { WorkbenchPeer } from "./workbench-peer.ts";
import type { HistoryRowSink } from "./bounded-messages.ts";
import { SocketPeer } from "./engine-socket.ts";
import type { EngineSocketTransport } from "./engine-socket.ts";
import { WebError, array } from "./protocol.ts";
import type { WireObject } from "./protocol.ts";
import { Peer } from "./provider/peer.ts";

export type EngineStatus = { readonly online: boolean; readonly version?: string; readonly error?: string };

function offline(message = "Pi 连接已断开。请重试；不会自动重发你的输入。"): WebError {
  return new WebError(503, "engine_unavailable", message);
}

type Connection = {
  request(type: string, fields?: WireObject, timeout?: number, onHistoryRow?: HistoryRowSink): Promise<WireObject>;
  stop(): Promise<void>;
};

export class Engine {
  #peer: Connection | undefined;
  #boot: Promise<Connection> | undefined;
  #restarting: Promise<EngineStatus> | undefined;
  #stopping = new Set<Promise<void>>();
  #stopped = false;
  status: EngineStatus = { online: false };
  capabilities: ReadonlySet<unknown> = new Set();

  constructor(readonly command: readonly [string, ...string[]], readonly cwd: string,
    readonly onEvent: (event: WireObject) => void, readonly onStatus: (status: EngineStatus) => void,
    readonly transport?: EngineSocketTransport,
    readonly scope: { readonly dataDir?: string; readonly privateHost?: boolean; readonly env?: NodeJS.ProcessEnv } = {}) {}

  /** Web-owned private non-listening stdio host. Socket hosts are never private:
   * a discoverable endpoint lets another stock TUI attach instead of refusing. */
  get isPrivateHost(): boolean {
    return this.scope.privateHost === true;
  }

  /** A listening host publishes an attach endpoint; scoped force release never applies there. */
  get usesListeningTransport(): boolean {
    return this.transport?.kind === "socket";
  }

  get usesPrivateSocketTransport(): boolean {
    return this.transport?.kind === "socket";
  }

  request(type: string, fields?: WireObject, timeout?: number): Promise<WireObject> {
    return this.#connect().then(peer => peer.request(type, fields, timeout));
  }

  /** Stage read-only rows provisionally; publish only after the receipt and live-binding checks succeed.
   * Compatibility transports may return a recent window without invoking the sink. */
  requestExisting(type: string, fields?: WireObject, timeout?: number, onHistoryRow?: HistoryRowSink): Promise<WireObject> {
    if (!this.#peer || !this.status.online) return Promise.reject(offline());
    return this.#peer.request(type, fields, timeout, onHistoryRow);
  }

  get taskProgress() {
    return this.#peer instanceof WorkbenchPeer ? this.#peer.taskProgress : undefined;
  }

  async probe(): Promise<void> {
    await this.#connect();
  }

  /** Restart the Pi host behind this Web session without losing Web
   * state. Live native routes are dropped first; the browser reconciles after
   * the fresh host reports online. Concurrent calls share one attempt. */
  restart(): Promise<EngineStatus> {
    this.#restarting ??= this.#restart();
    return this.#restarting;
  }

  async #restart(): Promise<EngineStatus> {
    try {
      const current = this.#peer;
      this.#peer = undefined;
      this.capabilities = new Set();
      if (current) await this.#trackStop(current);
      const boot = this.#boot;
      if (boot) await boot.then(() => undefined, () => undefined);
      if (this.#stopped) return this.status;
      this.status = { online: false };
      this.onStatus(this.status);
      try { await this.#connect(); } catch (error) { if (!(error instanceof WebError)) throw error; }
      return this.status;
    } finally {
      this.#restarting = undefined;
    }
  }

  #trackStop(peer: Connection): Promise<void> {
    const stopping = peer.stop().finally(() => { this.#stopping.delete(stopping); });
    this.#stopping.add(stopping);
    return stopping;
  }

  async #connect(): Promise<Connection> {
    if (this.#stopped) throw offline();
    if (this.#boot) return this.#boot;
    if (this.#peer && this.status.online) return this.#peer;
    const onExit = (error: WebError) => {
      if (peer instanceof Peer || peer instanceof WorkbenchPeer) void this.#trackStop(peer);
      if (this.#peer !== peer) return;
      this.#peer = undefined;
      this.capabilities = new Set();
      this.status = { online: false, error: error.message };
      this.onStatus(this.status);
    };
    const socket = this.transport?.kind === "socket" ? this.transport : undefined;
    let peer: Connection | undefined;
    const launchSocket = async (): Promise<Connection> => {
      if (this.scope.dataDir) {
        return new WorkbenchPeer(this.command, this.cwd, this.onEvent, onExit, this.scope.env ?? process.env, this.scope.dataDir);
      }
      if (!socket) return new Peer(this.command, this.cwd, this.onEvent, onExit, this.scope.env);
      try {
        return await SocketPeer.launch({
          command: [...this.command, "--listen", `unix://${socket.socketPath}`, "--session-runtime", "in-process"],
          cwd: this.cwd,
          socketPath: socket.socketPath,
          keyRoot: socket.keyRoot,
          env: { ...process.env, OMO_CODING_AGENT_DIR: socket.keyRoot, SENPI_CODING_AGENT_DIR: socket.keyRoot, PI_CODING_AGENT_DIR: socket.keyRoot, SENPI_RPC_REQUIRE_TOKEN: "1" },
        }, { onEvent: this.onEvent, onClose: onExit });
      } catch (error) {
        if (!(error instanceof WebError)) throw error;
        this.status = { online: false, error: error.message };
        this.onStatus(this.status);
        throw error;
      }
    };
    this.#boot = (async () => {
      try {
        peer = await launchSocket();
        this.#peer = peer;
        if (this.#stopped) throw offline();
        const info = await peer.request("get_protocol_info", {}, 12_000);
        if (this.#stopped) throw offline();
        if (info.mode !== "multi" || info.protocolVersion !== 1) {
          throw new WebError(503, "incompatible_engine", "需要支持多会话 RPC v1 的 Pi。");
        }
        await peer.request("set_client_info", { width: 96, capabilities: ["interactive_user", "question", "extension_events"] });
        if (this.#stopped) throw offline();
        this.capabilities = new Set([...array(info.capabilities), ...(this.scope.dataDir ? ["web_orchestration"] : [])]);
        this.status = { online: true, version: typeof info.serverVersion === "string" ? info.serverVersion : undefined };
        this.onStatus(this.status);
        return peer;
      } catch (error) {
        if (this.#peer === peer) {
          this.#peer = undefined;
          this.capabilities = new Set();
        }
        if (peer) await this.#trackStop(peer);
        if (!(error instanceof WebError)) throw error;
        this.status = { online: false, error: error.message };
        this.onStatus(this.status);
        throw error;
      } finally {
        this.#boot = undefined;
      }
    })();
    return this.#boot;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    const current = this.#peer;
    if (current) await this.#trackStop(current);
    const boot = this.#boot;
    if (boot) await boot.then(() => undefined, () => undefined);
    if (this.#peer && this.#peer !== current) await this.#trackStop(this.#peer);
    if (this.#stopping.size) await Promise.allSettled(this.#stopping);
  }
}
