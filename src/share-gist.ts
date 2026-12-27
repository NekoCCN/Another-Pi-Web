import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { delimiter, isAbsolute } from "node:path";
import { z } from "zod";
import { WebError, type SessionKey } from "./protocol.ts";

const markdown = z.string().min(1).max(96 * 1024)
  .refine(text => !!text.trim() && !text.includes("\0") && Buffer.byteLength(text) <= 96 * 1024);
export const gistAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("gistReview"), markdown }),
  z.strictObject({ action: z.literal("gistPublish"), markdown, review: z.uuid(), consent: z.literal("GIST") }),
]);
const unavailable = () => new WebError(409, "gist_unavailable", "无法核对 GitHub CLI 登录。请在本机检查 gh 的 GitHub.com 账号。");
const changed = () => new WebError(409, "gist_changed", "内容、账号或确认状态已变化，请重新核对。");
const uncertain = () => new WebError(502, "gist_unconfirmed", "发布结果未确认。请先检查 GitHub Gist，避免重复发布。");

// Only use the user's installed gh and its credential store. No project directory, shell, inherited API token or arbitrary destination.
function github(env: NodeJS.ProcessEnv, signal: AbortSignal, text?: string) {
  const PATH = (env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  const gh = PATH && Bun.which("gh", { PATH });
  const home = env.HOME || env.USERPROFILE;
  if (!gh || !home || !isAbsolute(home) || signal.aborted) throw unavailable();
  const args = ["api", "--hostname", "github.com", ...(text === undefined ? ["user", "--jq", ".login"]
    : ["gists", "--method", "POST", "--input", "-", "--jq", "[.owner.login,.public,.html_url]"])];
  const clean: NodeJS.ProcessEnv = { PATH, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat", NO_COLOR: "1" };
  for (const key of ["HOME", "USERPROFILE", "SystemRoot", "APPDATA", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) {
    if (env[key]) clean[key] = env[key];
  }
  return new Promise<string>((resolve, reject) => {
    const child = execFile(gh, args, { cwd: home, env: clean, encoding: "utf8", timeout: 20_000,
      maxBuffer: 32 * 1024, windowsHide: true, signal }, (error, output) => {
      if (error) reject(text === undefined ? unavailable() : uncertain());
      else resolve(output.trim());
    });
    child.stdin?.on("error", () => reject(text === undefined ? unavailable() : uncertain()));
    child.stdin?.end(text === undefined ? undefined : JSON.stringify({ public: false, files: { "pi-session.md": { content: text } } }));
  });
}

export class GistPublisher {
  readonly #reviews = new Map<SessionKey, { code: string; hash: string; login: string; expires: number }>();
  async run(id: SessionKey, input: z.infer<typeof gistAction>, env: NodeJS.ProcessEnv, signal: AbortSignal, check: () => Promise<string>) {
    const cwd = await check();
    const hash = createHash("sha256").update(input.markdown).digest("hex");
    const prior = this.#reviews.get(id);
    this.#reviews.delete(id);
    if (input.action === "gistPublish" && (!prior || input.review !== prior.code || hash !== prior.hash || Date.now() >= prior.expires)) {
      throw changed();
    }
    const login = await github(env, signal);
    if (!/^[a-z0-9][a-z0-9-]{0,38}$/iu.test(login)) throw unavailable();
    if (signal.aborted || await check() !== cwd) throw changed();
    if (input.action === "gistReview") {
      const code = crypto.randomUUID();
      if (this.#reviews.size >= 64) this.#reviews.delete(this.#reviews.keys().next().value!);
      this.#reviews.set(id, { login, code, hash, expires: Date.now() + 120_000 });
      return { login, review: code, bytes: Buffer.byteLength(input.markdown) };
    }
    if (!prior || prior.login !== login || Date.now() >= prior.expires) throw changed();
    const result = await github(env, signal, input.markdown);
    try {
      const [owner, visible, href] = JSON.parse(result);
      const match = typeof href === "string" && /^https:\/\/gist\.github\.com\/([a-z0-9-]+)\/[a-f0-9]{10,64}$/iu.exec(href);
      if (owner === login && visible === false && match && match[1] === login) return { href };
    } catch { /* Never expose raw gh output. */ }
    throw uncertain();
  }
}
