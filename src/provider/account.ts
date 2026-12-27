import { spawn, type ChildProcessByStdio } from "node:child_process";
import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { accountProviders, challenge, supportsLogin } from "../../native/web-pi-account.mjs";
import { WebError, type WireObject } from "../protocol.ts";
import { mcpView, packageView, scopeView, trustView, type ScopeControl, type ScopeView } from "./controls.ts";

const provider = z.string().max(32).refine(id => Object.hasOwn(accountProviders, id));
const flowId = z.uuidv4();
export const accountControl = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read") }),
  z.strictObject({ action: z.literal("login"), provider, confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal("logout"), provider, confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal("poll"), flowId }),
  z.strictObject({ action: z.literal("cancel"), flowId }),
]);
export type AccountControl = z.infer<typeof accountControl>;
type Operation = Exclude<AccountControl, { flowId: string }>;
type Login = {
  provider: string; flowId: string;
  status: "pending" | "success" | "failed" | "canceled" | "expired";
  verificationUrl?: string; userCode?: string; expiresAt: number;
};
export type AccountView = {
  available: boolean;
  reason?: "local_only" | "service" | "unsupported" | "unavailable";
  providers: { id: string; name: string; loggedIn: boolean; canLogin: boolean; canLogout: boolean }[];
  busy: boolean;
  login?: Login;
};

const entries = z.array(z.strictObject({ id: provider, status: z.enum(["empty", "oauth", "blocked"]) }))
  .min(1).max(Object.keys(accountProviders).length).refine(rows => new Set(rows.map(row => row.id)).size === rows.length);
const response = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("pending"), providers: entries }),
  z.strictObject({ type: z.literal("challenge"), verificationUrl: z.string().max(1024),
    userCode: z.string().max(24).optional(), expiresAt: z.number().int().positive() }),
  z.strictObject({ type: z.literal("authorized") }),
  z.strictObject({ type: z.literal("complete"), providers: entries }),
  ...(["unsupported", "failed", "conflict"] as const).map(type => z.strictObject({ type: z.literal(type) })),
]);

type Child = ChildProcessByStdio<Writable, Readable, null>;
type Launch = () => { child: Child; binary: string } | undefined;
type Job = {
  finish: (result: "success" | "failed" | "expired" | "canceled" | "unsupported" | "conflict", scope?: ScopeView) => void;
  poll: () => void;
  login?: Login;
  done: Promise<void>;
};

function start(command: readonly string[], env: NodeJS.ProcessEnv, profile: string): ReturnType<Launch> {
  const search = (env.PATH || "").split(delimiter).filter(isAbsolute).join(delimiter);
  const find = (name: string) => isAbsolute(name) ? name : search && /^[a-z0-9._-]+$/iu.test(name)
    ? Bun.which(name, { PATH: search }) : null;
  const mode = command.indexOf("--mode");
  const cli = mode === 1 ? find(command[0]) : mode === 2 && /^node(?:\.exe)?$/iu.test(command[0]) &&
    isAbsolute(command[1]) ? command[1] : undefined;
  const executable = find("node");
  if (!executable || !cli || command[mode + 1] !== "rpc") return;
  const binary = realpathSync(cli), node = realpathSync(executable);
  if (!/^node(?:\.exe)?$/iu.test(basename(node)) || basename(binary) !== "cli.js") return;
  const info = lstatSync(node);
  if (!info.isFile() || (process.platform !== "win32" &&
      ((info.mode & 0o022) !== 0 || (info.uid !== process.getuid?.() && info.uid !== 0)))) return;
  // A script named node on PATH is not an interpreter for the auth bridge.
  const handle = openSync(node, "r");
  const magic = Buffer.alloc(4);
  try { if (readSync(handle, magic) !== 4) return; }
  finally { closeSync(handle); }
  if (process.platform === "win32" ? magic.toString("ascii", 0, 2) !== "MZ" :
      !["7f454c46", "cffaedfe", "feedfacf", "cafebabe", "cafebabf"].includes(magic.toString("hex"))) return;
  const packaged = basename(fileURLToPath(import.meta.url)) !== "account.ts";
  const helper = fileURLToPath(new URL(packaged ? "../native/web-pi-account.mjs" : "../../native/web-pi-account.mjs", import.meta.url));
  // No project cwd, NODE_OPTIONS, proxy, provider keys, API endpoints or debug
  // flags. Native account operations do not run in the Pi session process.
  const isolated: NodeJS.ProcessEnv = {
    HOME: profile, USERPROFILE: profile, PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1",
    PI_OAUTH_CALLBACK_HOST: "127.0.0.1", NODE_DISABLE_COMPILE_CACHE: "1",
  };
  if (process.platform === "win32") isolated.SystemRoot = env.SystemRoot;
  const child = spawn(node, ["--no-warnings", "--no-global-search-paths", helper, "--pi-account"], {
    cwd: dirname(helper), env: isolated, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  return { child, binary };
}

const failure = () => new WebError(503, "pi_account_unavailable", "无法操作 Pi 账户，请在本机 Pi 终端检查登录状态。");
const conflict = () => new WebError(409, "pi_account_conflict", "Pi 账户状态已变化或有操作正在进行，请刷新后重试。");
const closed = (reason: AccountView["reason"]): AccountView => ({ available: false, reason, providers: [], busy: false });

/** One helper per explicit operation. The random receipt stays with the
 * initiating window. In particular read never returns pending login data. */
export class PiAccount {
  #task?: Job;
  #last?: Login;
  #providers: AccountView["providers"] = [];
  #children = new Set<Promise<void>>();
  #stopped = false;

  constructor(readonly command: readonly string[], readonly env: NodeJS.ProcessEnv, readonly profile: string,
    readonly launch: Launch = () => start(command, env, profile), readonly idleMs = 45_000) {}

  #view(login?: Login): AccountView {
    return { available: true, busy: !!this.#task, providers: this.#providers, ...(login && { login: { ...login } }) };
  }

  async request(fields: WireObject, timeout = 15_000): Promise<AccountView> {
    const { directLocal, signal, ...body } = fields;
    const result = accountControl.safeParse(body);
    if (!result.success || (signal !== undefined && !(signal instanceof AbortSignal))) {
      throw new WebError(400, "invalid_pi_account", "Pi 账户请求格式无效。");
    }
    const input = result.data;
    const service = this.env.ANOTHER_PI_WEB_MANAGED_SERVICE === "1" || this.env.ANOTHER_PI_WEB_SERVICE_STDIN === "1";
    if (directLocal !== true || service) {
      if (input.action === "read") return closed(service ? "service" : "local_only");
      throw new WebError(403, "pi_account_local_only", "请从手动启动的本机直连工作台管理 Pi 账户。");
    }
    if (this.#stopped || signal?.aborted) throw failure();
    if ("flowId" in input) {
      const job = this.#task;
      if (job?.login?.flowId === input.flowId) {
        if (input.action === "cancel") {
          job.finish("canceled");
          await job.done;
        } else job.poll();
        return this.#view(job.login);
      }
      if (this.#last?.flowId === input.flowId) return this.#view(this.#last);
      throw new WebError(404, "pi_login_missing", "找不到本窗口的 Pi 登录请求，请刷新后重试。");
    }
    if (this.#task) {
      if (input.action === "read") return this.#view();
      throw conflict();
    }
    if (input.action === "login" && !supportsLogin(input.provider)) throw conflict();
    let launched;
    try { launched = this.launch(); } catch { /* Never forward launcher errors. */ }
    if (!launched) {
      if (input.action === "read") return closed("unsupported");
      throw failure();
    }
    return this.#run(input, launched, signal, timeout);
  }

  // Scope changes share the verified, project-free SDK process with account
  // management. The session and browser cannot supply a binary or profile path.
  async scope(input: ScopeControl, timeout: number): Promise<ScopeView> {
    if (this.#task) throw new WebError(409, "scope_busy", "请等待本机 Pi 配置操作结束。");
    let launched;
    try { if (!this.#stopped) launched = this.launch(); } catch { /* Do not expose installation paths. */ }
    if (!launched) throw new WebError(503, "scope_unsupported", "请使用官方 npm 版 Pi 1.8.0 管理本机设置。");
    return this.#run(input, launched, undefined, timeout);
  }

  #run(input: Operation, launched: NonNullable<ReturnType<Launch>>, signal: AbortSignal | undefined, timeout: number): Promise<AccountView>;
  #run(input: ScopeControl, launched: NonNullable<ReturnType<Launch>>, signal: undefined, timeout: number): Promise<ScopeView>;
  #run(input: Operation | ScopeControl, { child, binary }: NonNullable<ReturnType<Launch>>, signal: AbortSignal | undefined,
    timeout: number): Promise<AccountView | ScopeView> {
    const packages = input.action === "packagesRead" || input.action === "packageSet";
    const mcp = input.action === "mcpRead" || input.action === "mcpSet";
    const trust = input.action === "trustRead" || input.action === "trustSet";
    const scope = packages || mcp || trust || input.action === "scopeRead" || input.action === "scopeSet";
    const answer = Promise.withResolvers<AccountView | ScopeView>();
    const done = Promise.withResolvers<void>();
    this.#children.add(done.promise);
    let timer: ReturnType<typeof setTimeout>;
    let reap: ReturnType<typeof setTimeout> | undefined;
    let authorized = false, saving = false, delivered = false;
    const abort = () => job.finish("canceled");
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => job.finish(job.login ? "expired" : "failed"), Math.max(0, ms));
    };
    const job: Job = {
      done: done.promise,
      poll: () => {
        if (!job.login || this.#task !== job) return;
        const remaining = job.login.expiresAt - Date.now();
        if (remaining <= 0) return job.finish("expired");
        arm(Math.min(this.idleMs, remaining));
        if (authorized && delivered && !saving) {
          saving = true;
          child.stdin.write("save\n");
        }
        if (job.login.verificationUrl) delivered = true;
      },
      finish: (result, saved) => {
        if (this.#task !== job) return;
        this.#task = undefined;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        child.stdin.end();
        reap = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 850);
        if (job.login) {
          // Discard both browser URL and verification code on every terminal state.
          const { provider, flowId, expiresAt } = job.login;
          const status = result === "conflict" || result === "unsupported" ? "failed" : result;
          this.#last = job.login = { provider, flowId, expiresAt, status };
        }
        if (scope) {
          if (saved) answer.resolve(saved);
          else if (trust) answer.reject(result === "conflict"
            ? new WebError(409, "trust_conflict", "项目或信任设置已变化，请刷新后核对。")
            : new WebError(503, "trust_unavailable", "无法核验 Pi 信任记录或当前目录，请在本机 Pi 中检查设置。"));
          else if (mcp) answer.reject(result === "conflict"
            ? new WebError(409, "mcp_conflict", "MCP 设置已改变，或包含无法核验的服务。请刷新后核对。")
            : new WebError(503, "mcp_unavailable", "无法核验个人 mcp.json，请检查官方 npm 版 Pi 1.8.0、配置和权限。"));
          else if (packages) answer.reject(result === "conflict"
            ? new WebError(409, "package_conflict", "资源或设置已改变，或规则会影响其他资源。请重新读取。")
            : result === "unsupported" ? new WebError(503, "scope_unsupported", "需要官方 npm 版 Pi 1.8.0。")
            : new WebError(503, "package_unavailable", "无法核验 Pi 扩展包，请检查本机安装、配置及目录权限。"));
          else answer.reject(result === "conflict"
            ? new WebError(409, "scope_conflict", "Pi 设置已改变，请重新读取后再保存。")
            : new WebError(503, "scope_unavailable", "无法确认 Pi 的模型范围，请检查本机安装、配置与权限。"));
        } else if (result === "success") answer.resolve(this.#view(job.login));
        else if (input.action === "read") answer.resolve(closed(result === "unsupported" ? "unsupported" : "unavailable"));
        else answer.reject(result === "conflict" ? conflict() : failure());
      },
    };
    this.#task = job;
    if (!scope && input.action !== "read") this.#last = undefined;
    signal?.addEventListener("abort", abort, { once: true });
    arm(Math.min(15_000, timeout));
    const failed = () => job.finish("failed");
    child.once("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.once("close", () => {
      failed();
      clearTimeout(reap);
      this.#children.delete(done.promise);
      done.resolve();
    });
    const accept = (row: z.infer<typeof response>) => {
      if (row.type === "complete" || row.type === "pending") {
        const current = "provider" in input && row.providers.find(value => value.id === input.provider);
        if (row.type === "pending") {
          if (job.login || input.action !== "login" || !current || current.status !== "empty") return failed();
        } else if (input.action !== "read" && (!current || (input.action === "login"
          ? !saving || current.status !== "oauth" : current.status !== "empty"))) return failed();
        this.#providers = row.providers.map(({ id, status }) => ({
          id, name: accountProviders[id], loggedIn: status === "oauth",
          canLogin: status === "empty" && supportsLogin(id), canLogout: status === "oauth",
        }));
        if (row.type === "complete") return job.finish("success");
        if (input.action !== "login") return failed();
        job.login = { provider: input.provider, flowId: crypto.randomUUID(),
          expiresAt: Date.now() + 900_000, status: "pending" };
        signal?.removeEventListener("abort", abort);
        arm(this.idleMs);
        answer.resolve(this.#view(job.login));
      } else if (row.type === "challenge") {
        if (!job.login || job.login.verificationUrl) return failed();
        const page = challenge(job.login.provider, row.verificationUrl, row.userCode);
        if (!page) return failed();
        job.login.expiresAt = Math.min(job.login.expiresAt, row.expiresAt);
        if (job.login.expiresAt <= Date.now()) return job.finish("expired");
        Object.assign(job.login, page);
        arm(Math.min(this.idleMs, job.login.expiresAt - Date.now()));
      } else if (row.type === "authorized") {
        if (authorized || !job.login?.verificationUrl) return failed();
        authorized = true;
      } else job.finish(row.type);
    };
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part: string) => {
      if (this.#task !== job) return;
      buffer += part;
      if (buffer.length > (scope ? 256 * 1024 : 16_384)) return failed();
      let end;
      while (this.#task === job && (end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const row = JSON.parse(line);
          if (scope) {
            if (row.type === "conflict") return job.finish("conflict");
            if (row.type === "unsupported") return job.finish("unsupported");
            const schema = packages ? packageView : mcp ? mcpView : trust ? trustView : scopeView;
            return job.finish("success", schema.parse(row));
          }
          accept(response.parse(row));
        }
        catch { return failed(); }
      }
    });
    child.stdin.write(JSON.stringify({ ...input, binary, profile: this.profile,
      ...(trust && { projectHome: this.env.HOME || this.env.USERPROFILE }) }) + "\n");
    return answer.promise;
  }

  async stop() {
    this.#stopped = true;
    this.#task?.finish("canceled");
    this.#last = undefined;
    this.#providers = [];
    await Promise.all(this.#children);
  }
}
