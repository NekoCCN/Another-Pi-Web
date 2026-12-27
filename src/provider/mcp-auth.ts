import { z } from "zod";
import { mcpChallenge } from "../../native/web-pi-mcp-auth.mjs";
import { WebError, type WireObject } from "../protocol.ts";
import type { PiAccount } from "./account.ts";
import type { McpAuthControl } from "./controls.ts";
import type { PiSession } from "./session.ts";

const conflict = () => new WebError(409, "mcp_auth_conflict", "服务或登录记录已变化，请重新核对。");
const unavailable = () => new WebError(503, "mcp_auth_unavailable", "无法安全处理此服务的认证，请在本机 Pi 终端核对。");
const review = z.strictObject({
  type: z.literal("review"), authRevision: z.string().regex(/^[a-f0-9]{64}$/u), present: z.boolean(), enabled: z.boolean(),
  origin: z.string().max(300).refine(value => {
    try {
      const url = new URL(value);
      return url.origin === value && (url.protocol === "https:" ||
        (url.protocol === "http:" && url.hostname === "127.0.0.1" && Number(url.port) > 1023));
    } catch { return false; }
  }),
});
type Review = z.infer<typeof review> & { name: string; revision: string; receipt: string; expires: number };
type Job = { session: PiSession; name: string; revision: string; flowId: string;
  ready: boolean; saving: boolean; cancel(): void; save(): Promise<WireObject> };

/** Each review, temporary callback and final write belongs to one open
 * session. The authorization link is returned only in the initiating response. */
export class McpAuthorizations {
  readonly #reviews = new WeakMap<PiSession, Review>();
  readonly #children = new Set<Promise<void>>();
  #job?: Job;
  #stopped = false;
  constructor(readonly account: PiAccount) {}

  cancel(session: PiSession) {
    this.#reviews.delete(session);
    if (this.#job?.session === session && !this.#job.saving) this.#job.cancel();
  }

  async stop() {
    this.#stopped = true;
    this.#job?.cancel();
    await Promise.allSettled(this.#children);
  }

  async request(session: PiSession, input: McpAuthControl): Promise<WireObject> {
    const { name, revision, action } = input;
    if (this.#stopped) throw unavailable();
    const active = this.#job;
    if ("flowId" in input) {
      if (!active || active.session !== session || active.name !== name || active.revision !== revision ||
          active.flowId !== input.flowId || active.saving) throw conflict();
      if (action === "mcpLoginCancel") { active.cancel(); return { stage: "canceled" }; }
      if (!session.mcpKnown(revision)) { active.cancel(); throw conflict(); }
      if (action === "mcpLoginPoll") return { stage: active.ready ? "authorized" : "pending" };
      if (!active.ready || input.action !== "mcpLoginSave" || !input.confirmed) throw conflict();
      return active.save();
    }
    if (active) throw new WebError(409, "scope_busy", "请等当前 MCP 登录操作结束。");
    if (!session.mcpKnown(revision)) throw conflict();
    const previous = this.#reviews.get(session);
    if ("receipt" in input && (!previous || previous.receipt !== input.receipt || previous.expires <= Date.now() ||
        previous.revision !== revision || previous.name !== name || previous.present !== (action === "mcpLogout") ||
        (action === "mcpLogin" && !previous.enabled))) throw conflict();
    this.#reviews.delete(session);
    let launch;
    try { launch = this.account.launch(); } catch { throw unavailable(); }
    if (!launch) throw unavailable();
    const { child, binary } = launch;
    const finished = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<WireObject>();
    let saving: ReturnType<typeof Promise.withResolvers<WireObject>> | undefined;
    let challenge = false, buffer = "";
    let timer: ReturnType<typeof setTimeout>;
    let reap: ReturnType<typeof setTimeout> | undefined;
    const finish = (result?: WireObject, changed = false) => {
      if (this.#job !== job) return;
      this.#job = undefined;
      clearTimeout(timer);
      child.stdin.end();
      reap = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 900);
      if (result) (saving ?? answer).resolve(result);
      else (saving ?? answer).reject(changed ? conflict() : unavailable());
    };
    const job: Job = {
      session, name, revision, flowId: crypto.randomUUID(), ready: false, saving: false,
      cancel: () => finish(),
      save: () => {
        job.saving = true;
        saving = Promise.withResolvers<WireObject>();
        child.stdin.write("save\n");
        clearTimeout(timer);
        timer = setTimeout(job.cancel, 12_000);
        return saving.promise;
      },
    };
    this.#job = job;
    timer = setTimeout(job.cancel, 20_000);
    this.#children.add(finished.promise);
    child.once("error", job.cancel);
    child.stdin.on("error", job.cancel);
    child.stdout.on("error", job.cancel);
    child.once("close", () => {
      finish();
      clearTimeout(reap);
      this.#children.delete(finished.promise);
      finished.resolve();
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part: string) => {
      buffer += part;
      if (buffer.length > 8192) return finish();
      let end;
      while (this.#job === job && (end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const row = JSON.parse(line);
          if (row.type === "conflict" || !session.mcpKnown(revision)) return finish(undefined, true);
          if (action === "mcpAuthRead") {
            const checked = review.parse(row);
            const receipt = crypto.randomUUID();
            this.#reviews.set(session, { ...checked, name, revision, receipt, expires: Date.now() + 120_000 });
            return finish({ stage: "review", origin: checked.origin, present: checked.present, enabled: checked.enabled, receipt });
          }
          if (row.type === "complete" && (action === "mcpLogout" || job.saving)) return finish({ stage: "complete" });
          if (action !== "mcpLogin" || !previous) return finish();
          if (!challenge && row.type === "challenge" && mcpChallenge(previous.origin, row.url)) {
            challenge = true;
            clearTimeout(timer);
            timer = setTimeout(job.cancel, 180_000);
            answer.resolve({ stage: "pending", flowId: job.flowId, url: row.url });
          } else if (challenge && !job.ready && row.type === "authorized") job.ready = true;
          else return finish();
        } catch { return finish(); }
      }
    });
    child.stdin.write(JSON.stringify({ ...input, binary, profile: this.account.profile,
      ...("receipt" in input && { origin: previous?.origin, authRevision: previous?.authRevision }) }) + "\n");
    return answer.promise;
  }
}
