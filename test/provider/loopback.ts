import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EventEmitter, once } from "node:events";
import { Provider } from "../../src/provider/index.ts";
import type { Delegate } from "../../src/provider/session.ts";
import { record, type WireObject } from "../../src/protocol.ts";

type Reply = string | { tool: string; args: WireObject } | { status: number; error: string };
const extension = (name: string) => resolve(import.meta.dir, "../../native", name + ".mjs");

/** Real Pi and a loopback-only model. Never inherit auth, proxy, startup settings or workspace files. */
export async function loopback(extensionSource?: string, options: {
  allowShell?: boolean; respectTrust?: boolean; thirdModel?: boolean; delegate?: Delegate;
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-integration-")));
  const profile = join(root, "pi");
  const cwd = join(root, "project");
  const events: WireObject[] = [], requests: WireObject[] = [], bridgeRequests: WireObject[] = [];
  const replies: (Reply | Promise<Reply>)[] = [];
  const bus = new EventEmitter();
  const next = async (event: string) => (await once(bus, event, { signal: AbortSignal.timeout(8_000) }))[0] as WireObject;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = record(await request.json());
      const url = new URL(request.url);
      if (url.pathname === "/file" || url.pathname === "/link") {
        if (request.headers.get("authorization") !== "Bearer bridge-fixture") return new Response(null, { status: 403 });
        bridgeRequests.push(body);
        return Response.json({ id: crypto.randomUUID(), title: "Preview", name: body.path });
      }
      requests.push(body);
      bus.emit("request", body);
      const id = "mock" + requests.length;
      const chunk = (delta: WireObject, finish_reason: string | null = null) =>
        "data: " + JSON.stringify({ id, object: "chat.completion.chunk", model: body.model,
          choices: [{ index: 0, delta, finish_reason }], ...(finish_reason && { usage: { prompt_tokens: 100,
            completion_tokens: 12, total_tokens: 112, prompt_tokens_details: { cached_tokens: 20 } } }) }) + "\n\n";
      const answer = await (replies.shift() ?? "你好，Pi!");
      if (typeof answer === "object" && "status" in answer) {
        return Response.json({ error: { message: answer.error, type: "server_error" } },
          { status: answer.status, headers: { "x-should-retry": "false" } });
      }
      let content = chunk({ role: "assistant" });
      if (typeof answer === "string") {
        content += chunk({ content: answer.slice(0, 2) }) + chunk({ content: answer.slice(2) }) + chunk({}, "stop");
      } else {
        content += chunk({ tool_calls: [{ index: 0, id, type: "function",
          function: { name: answer.tool, arguments: JSON.stringify(answer.args) } }] }) + chunk({}, "tool_calls");
      }
      return new Response(content + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  await mkdir(profile); await mkdir(cwd);
  await writeFile(join(profile, "models.json"), JSON.stringify({ providers: {
    loopback: { baseUrl: server.url.href + "v1", api: "openai-completions", apiKey: "local-only",
      models: [{ id: "reasoner", name: "Test reasoner", reasoning: true, input: ["text", "image"],
        thinkingLevelMap: { xhigh: "xhigh", max: "max" } }, { id: "simple" },
        ...(options.thirdModel ? [{ id: "third" }] : [])] },
  } }));
  await writeFile(join(profile, "settings.json"), JSON.stringify({ defaultProvider: "loopback", defaultModel: "reasoner",
    retry: { enabled: false }, compaction: { keepRecentTokens: 8 } }));
  const command: [string, ...string[]] = [Bun.which("pi") ?? "pi", "--mode", "rpc", ...(options.respectTrust ? [] : ["--no-approve"]),
    "--extension", extension("web-pi"), "--extension", extension("web-genui"), "--extension", extension("web-send-file")];
  if (extensionSource) {
    const path = join(root, "fixture.mjs");
    await writeFile(path, extensionSource);
    command.push("--extension", path);
  }
  const env = { HOME: root, PATH: process.env.PATH, TMPDIR: root, PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1",
    ...(options.allowShell && { ANOTHER_PI_WEB_ALLOW_SHELL: "1" }),
    OMO_WEB_SEND_FILE_BRIDGE: server.url.href + "file", OMO_WEB_SEND_FILE_SECRET: "bridge-fixture",
    OMO_WEB_LINK_BRIDGE: server.url.href + "link", OMO_WEB_LINK_SECRET: "bridge-fixture" };
  const provider = new Provider(command, cwd, event => {
    events.push(event);
    bus.emit(String(event.type), event);
  }, () => {}, env, options.delegate);
  async function open(options: WireObject = {}) {
    const { sessionId, state } = await provider.request("open_session", { cwd, retain_on_disconnect: true, auto_title: true, ...options });
    const request = (type: string, fields: WireObject = {}) => provider.request(type, { ...fields, sessionId });
    return { sessionId, state: record(state), request };
  }
  return { root, profile, cwd, events, requests, bridgeRequests, replies, provider, next, open, command, env,
    close: async () => {
      await provider.stop();
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    } };
}
