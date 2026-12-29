import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CliHistory } from "../../src/cli-history.ts";
import type { Engine } from "../../src/engine.ts";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { SessionBranches, loadBranchSource } from "../../src/session-branches.ts";
import { loopback } from "./loopback.ts";

const native = test.skipIf(!Bun.which("pi"));
let fixture: Awaited<ReturnType<typeof loopback>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });
const activeTools = (result: WireObject) => array(result.tools).map(record).filter(tool => tool.active).map(tool => tool.name);
const content = (event: WireObject) => record(array(record(event.message).content)[0]).text;

native("Pi owns independent journals, history, handoff and model settings across two workspaces", async () => {
  const f = fixture = await loopback();
  const info = await f.provider.request("get_protocol_info");
  expect(info.serverVersion).toMatch(/^\d+\.\d+\.\d+/);
  const second = join(f.root, "other");
  await mkdir(second);
  const durable = crypto.randomUUID();
  const [a, b] = await Promise.all([f.open({ durableSessionId: durable }), f.open({ cwd: second })]);
  expect(a.state.sessionId).toBe(durable);
  expect(a.state.cwd).toBe(f.cwd);
  expect(b.state.cwd).toBe(second);
  expect(a.state.sessionFile).not.toBe(b.state.sessionFile);
  const sessionPath = a.state.sessionFile as string;
  expect(JSON.parse((await readFile(sessionPath, "utf8")).split("\n")[0])).toMatchObject({ id: durable, version: 3, cwd: f.cwd });
  await expect(f.open({ sessionPath, durableSessionId: durable })).rejects.toMatchObject({ code: "session_held" });
  await expect(f.open({ durableSessionId: durable })).rejects.toMatchObject({ code: "session_held" });
  await expect(f.open({ sessionPath, cwd: second })).rejects.toMatchObject({ code: "session_changed" });
  await expect(f.open({ sessionPath: join(f.cwd, "missing.jsonl"), durableSessionId: durable })).rejects.toMatchObject({ code: "session_changed" });
  await a.request("set_session_name", { name: "测试项目" });
  expect(array((await f.provider.request("list_sessions")).sessions)).toHaveLength(2);
  expect((await new CliHistory(f.profile, [f.cwd]).list()).sessions[0].name).toBe("测试项目");
  const profile = await a.request("get_model_thinking_level", { provider: "loopback", modelId: "simple" });
  expect(profile.availableLevels).toEqual(["off"]);
  await a.request("set_model", { provider: "loopback", modelId: "simple" });
  expect(record((await a.request("get_state")).model).id).toBe("simple");
  expect(record((await b.request("get_state")).model).id).toBe("reasoner");
  await a.request("provider_action", { action: "cycleModel" });
  await a.request("set_thinking_level", { level: "max" });
  expect((await a.request("get_state")).thinkingLevel).toBe("max");
  await a.request("provider_action", { action: "cycleThinking" });
  expect((await a.request("get_state")).thinkingLevel).toBe("off");
  const release = await a.request("release_session");
  expect(release).toMatchObject({ released: true, session_path: sessionPath });
  await expect(a.request("get_state")).rejects.toMatchObject({ code: "unknown_session" });
  const restored = await f.open({ sessionPath, durableSessionId: durable });
  expect(restored.state.sessionName).toBe("测试项目");
  expect(f.requests).toHaveLength(0);
}, 20_000);

native("Pi configuration, four modes, prompt inventory and tool state use native extension receipts", async () => {
  const f = fixture = await loopback();
  const s = await f.open();
  expect(JSON.stringify(await s.request("get_commands"))).not.toContain("apw-");
  expect((await s.request("get_loaded_surfaces")).extensions).toEqual(expect.arrayContaining([
    { name: "web-genui", enabled: true }, { name: "web-send-file", enabled: true }, { name: "web-pi", enabled: true },
  ]));
  const initial = activeTools(await s.request("provider_options"));
  expect(initial).toContain("ask_user_question");
  expect(initial).toContain("send_link");
  expect(initial).toContain("render_genui");
  expect(await s.request("provider_mode", { value: "read" })).toEqual({ mode: "read", changed: true });
  expect(activeTools(await s.request("provider_options")).sort()).toEqual(["find", "grep", "ls", "read"]);
  await s.request("provider_mode", { value: "plan" });
  const turn = f.next("agent_settled");
  await s.request("prompt", { message: "Plan first" });
  await turn;
  expect(JSON.stringify(f.requests[0].messages)).toContain("Planning mode");
  await s.request("provider_mode", { value: "chat" });
  expect(activeTools(await s.request("provider_options"))).toEqual([]);
  await s.request("provider_mode", { value: "standard" });
  expect(activeTools(await s.request("provider_options"))).toEqual(initial);
  const settings = await s.request("provider_configure", { activeTools: ["read", "ls"], autoRetry: true,
    steeringMode: "all", followUpMode: "all", askBeforeTools: true });
  expect(settings).toMatchObject({ bridge: true, autoRetry: true, steeringMode: "all", followUpMode: "all", askBeforeTools: true });
  expect(activeTools(settings)).toEqual(["read", "ls"]);
  await expect(s.request("provider_configure", { activeTools: ["not-a-tool"] })).rejects.toMatchObject({ code: "pi_control_failed" });
  await expect(s.request("provider_action", { action: "bash", command: "x" })).rejects.toMatchObject({ code: "invalid_input" });
  await s.request("provider_mode", { value: "chat" });
  await s.request("set_auto_compaction", { enabled: false });
  expect((await s.request("get_state")).autoCompactionEnabled).toBe(false);
  expect(await s.request("provider_action", { action: "reload" })).toMatchObject({ reloaded: true });
  const after = await s.request("provider_options");
  expect(after.mode).toBe("chat");
  expect(after.askBeforeTools).toBe(true);
  await s.request("provider_mode", { value: "standard" });
  expect(activeTools(await s.request("provider_options"))).toEqual(["read", "ls"]);
  const html = await s.request("provider_action", { action: "exportHtml" });
  expect(await readFile(String(html.path), "utf8")).toContain("<html");
  expect(f.requests).toHaveLength(1);
}, 20_000);

native("Pi tool calls, questions, approvals, todo, streaming output, idempotency and usage pass through real RPC", async () => {
  const f = fixture = await loopback();
  const s = await f.open();
  await s.request("provider_configure", { askBeforeTools: true });
  f.replies.push({ tool: "ask_user_question", args: { question: "Which style?", options: ["短", "长"] } },
    { tool: "todo", args: { op: "init", items: ["读文档", "验证"] } },
    { tool: "bash", args: { command: "printf checked" } });
  const settled = f.next("agent_settled"), select = f.next("extension_ui_request");
  const input = { message: "测试工作台", clientMessageId: crypto.randomUUID() };
  expect((await s.request("prompt", input)).disposition).toBe("started");
  expect((await s.request("prompt", input)).duplicate).toBe(true);
  expect((await s.request("prompt", { ...input, titleHint: input.message, message: "Library\n" + input.message })).duplicate).toBe(true);
  await expect(s.request("prompt", { ...input, message: "不相同" })).rejects.toMatchObject({ code: "client_message_id_conflict" });
  const question = await select;
  expect(question).toMatchObject({ method: "select", sessionId: s.sessionId, options: ["短", "长"] });
  expect(array((await s.request("get_state")).pendingDialogs)[0]).toMatchObject({ id: question.id });
  await expect(s.request("release_session")).rejects.toMatchObject({ code: "session_busy" });
  await expect(s.request("extension_ui_response", { uiRequestId: question.id, value: "invalid" })).rejects.toMatchObject({ code: "invalid_answer" });
  const confirm = f.next("extension_ui_request");
  await s.request("extension_ui_response", { uiRequestId: question.id, value: "短" });
  const approval = await confirm;
  expect(approval).toMatchObject({ method: "confirm", message: "printf checked" });
  expect(await s.request("extension_request", { name: "omo.terminal.background.get" })).toMatchObject({ activeCount: 1 });
  await s.request("extension_ui_response", { uiRequestId: approval.id, confirmed: true });
  await settled;
  expect(await s.request("extension_request", { name: "omo.terminal.background.get" })).toMatchObject({ activeCount: 0 });
  expect((await s.request("get_state")).sessionName).toBe("测试工作台");
  expect((await s.request("get_last_assistant_text")).text).toBe("你好，Pi!");
  const history = JSON.stringify((await s.request("get_messages")).messages);
  expect(history).toContain("checked");
  expect(history).not.toContain("bridge-fixture");
  const entries = array((await s.request("get_entries")).entries).map(record);
  expect(entries.some(row => record(row.message).toolName === "todo" && array(record(record(row.message).details).phases).length === 1)).toBe(true);
  expect(f.events.some(e => e.type === "message_update" && content(e) === "你好")).toBe(true);
  expect(f.events.every(e => e.sessionId === s.sessionId)).toBe(true);
  expect(await s.request("get_session_stats")).toMatchObject({ userMessages: 1, toolCalls: 3, contextUsage: { tokens: 112 } });
  expect(f.requests).toHaveLength(4);
}, 20_000);

native("Pi delegates only from an active parent tool call and can read child permissions during streaming", async () => {
  const calls: unknown[] = [];
  const f = fixture = await loopback(undefined, { async delegate(parent, callId, input, signal) {
    const permissions = await f.provider.request("get_child_permissions", { sessionId: parent });
    calls.push({ parent, callId, input, aborted: signal.aborted, permissions });
    return "delegated result";
  } });
  const s = await f.open();
  expect(activeTools(await s.request("provider_options"))).toContain("subagent");
  const args = { prompt: "Read a note" };
  f.replies.push({ tool: "subagent", args });
  const settled = f.next("agent_settled");
  await s.request("prompt", { message: "Delegate" });
  await settled;
  const permissions = await s.request("get_child_permissions");
  expect(calls).toEqual([{ parent: s.sessionId, callId: "mock1", input: args, aborted: false, permissions }]);
  expect(JSON.stringify(f.requests[1])).toContain("delegated result");
  expect(JSON.stringify([...f.events, ...f.requests])).not.toMatch(/apw-[a-z0-9]{32}/);
  expect(f.events.some(frame => frame.type === "extension_ui_request")).toBe(false);
  const child = await f.open({ sessionPath: join(f.root, "children", "task.jsonl"), isChild: true });
  await child.request("inherit_permissions", { permissions });
  expect(activeTools(await child.request("provider_options"))).not.toContain("subagent");
  const scratch = await f.open({ sessionPath: join(f.root, "scratch", "source.jsonl"), retain_on_disconnect: false });
  expect(array((await scratch.request("provider_options")).tools).map(tool => record(tool).name)).not.toContain("subagent");
  await s.request("provider_mode", { value: "read" });
  expect(activeTools(await s.request("provider_options"))).not.toContain("subagent");
  await s.request("provider_configure", { mode: "standard", activeTools: ["read"] });
  expect(activeTools(await s.request("provider_options"))).not.toContain("subagent");
}, 20_000);

native("Pi interrupt cancels a pending subagent and never exposes the internal request as a user dialog", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const f = fixture = await loopback(undefined, { async delegate(_parent, _id, _input, signal) {
    started.resolve(signal);
    return new Promise(resolve => signal.addEventListener("abort", () => resolve("cancelled"), { once: true }));
  } });
  const s = await f.open();
  const settled = f.next("agent_settled");
  f.replies.push({ tool: "subagent", args: { action: "list" } });
  await s.request("prompt", { message: "Find available agents" });
  const signal = await started.promise;
  expect((await s.request("get_state")).pendingDialogs).toEqual([]);
  await s.request("abort");
  await settled;
  expect(signal.aborted).toBe(true);
}, 20_000);

const existingSubagents = (names: string[]) => `export default pi => {
  for (const name of ${JSON.stringify(names)}) pi.registerTool({
    name, label: name, description: "Existing extension", parameters: { type: "object", properties: {} },
    async execute(id, input, signal, _update, ctx) {
      const value = await ctx.ui.input(process.env.ANOTHER_PI_WEB_CHANNEL, JSON.stringify({ id, input }), { signal });
      return { content: [{ type: "text", text: value ?? "third-party " + name }], details: {} };
    }
  });
}`;

native("Pi keeps a third-party subagent active and delegates only calls to the available Web alias", async () => {
  const calls: unknown[] = [];
  const f = fixture = await loopback(existingSubagents(["subagent"]), {
    async delegate(_parent, id, input) { calls.push({ id, input }); return "Web result"; },
  });
  const s = await f.open();
  expect(activeTools(await s.request("provider_options"))).toEqual(expect.arrayContaining(["subagent", "omo_subagent"]));
  const args = { prompt: "Inspect" };
  f.replies.push({ tool: "subagent", args: {} }, { tool: "omo_subagent", args });
  const settled = f.next("agent_settled");
  await s.request("prompt", { message: "Use existing extension" });
  await settled;
  expect(JSON.stringify(f.requests[1])).toContain("third-party subagent");
  expect(JSON.stringify(f.requests[2])).toContain("Web result");
  expect(calls).toEqual([{ id: "mock2", input: args }]);
}, 20_000);

native("Pi never overrides either name when both subagent tools already exist", async () => {
  const calls: string[] = [];
  const f = fixture = await loopback(existingSubagents(["subagent", "omo_subagent"]), {
    async delegate() { calls.push("unexpected"); return "wrong"; },
  });
  const s = await f.open();
  f.replies.push({ tool: "subagent", args: {} }, { tool: "omo_subagent", args: {} });
  const settled = f.next("agent_settled");
  await s.request("prompt", { message: "Use both existing extensions" });
  await settled;
  expect(JSON.stringify(f.requests[2])).toContain("third-party subagent");
  expect(JSON.stringify(f.requests[2])).toContain("third-party omo_subagent");
  expect(calls).toEqual([]);
}, 20_000);

native("Pi navigation, sparse pages, fork and clone use the active source without mutating its files", async () => {
  const f = fixture = await loopback();
  const s = await f.open({ durableSessionId: crypto.randomUUID() });
  for (const message of ["第一条消息", "第二条消息"]) {
    const done = f.next("agent_settled");
    await s.request("prompt", { message });
    await done;
  }
  const page = await s.request("get_entries", { tail: 1 });
  expect(page.hasMore).toBe(true);
  const older = await s.request("get_entries", { before: page.next_before });
  const users = array(older.entries).map(record).filter(row => record(row.message).role === "user");
  expect(users).toHaveLength(2);
  await expect(s.request("navigate_tree", { targetId: users[0].id, expectedLeafId: "stale" })).rejects.toMatchObject({ code: "stale_leaf" });
  const before = await s.request("navigate_tree", { targetId: users[1].id, expectedLeafId: page.leafId });
  expect(before).toMatchObject({ cancelled: false, leafId: users[1].parentId, editorText: "第二条消息" });
  expect(JSON.stringify(await s.request("get_messages"))).not.toContain("第二条消息");
  const engine = { request: f.provider.request.bind(f.provider), requestExisting: f.provider.request.bind(f.provider),
    capabilities: new Set(["entries_tail"]) } as unknown as Engine;
  const folder = join(f.root, "scratch");
  await mkdir(folder, { mode: 0o700 });
  const branches = new SessionBranches(engine, () => false);
  const sourcePath = String(s.state.sessionFile);
  const raw = await readFile(sourcePath, "utf8");
  const source = await loadBranchSource({ cwd: f.cwd, sourcePath, nativeSessionId: String(s.state.sessionId),
    leafId: String(before.leafId) });
  const copy = await branches.prepare(folder, source, { kind: "clone" });
  if (copy.cancelled) throw new Error("Unexpected clone cancellation");
  expect(copy.transcript).toContain("第一条消息");
  expect(copy.transcript).not.toContain("第二条消息");
  const first = await branches.prepare(folder, source, { kind: "fork", entryId: String(users[0].id) });
  if (first.cancelled) throw new Error("Unexpected fork cancellation");
  expect(first.transcript).not.toContain("第一条消息");
  expect(first.editorText).toBe("第一条消息");
  expect(first.nativeId).not.toEqual(copy.nativeId);
  expect(await readFile(sourcePath, "utf8")).toBe(raw);
  const empty = await s.request("navigate_tree", { targetId: null, expectedLeafId: before.leafId });
  expect((await s.request("get_messages")).messages).toEqual([]);
  await s.request("navigate_tree", { targetId: page.leafId, expectedLeafId: empty.leafId });
  expect(JSON.stringify(await s.request("get_messages"))).toContain("第二条消息");
  expect(f.requests).toHaveLength(2);
}, 20_000);

native("Queue preview reflects both directions, rejects stale turns, and abort stops continuations", async () => {
  const f = fixture = await loopback();
  const s = await f.open();
  const paused = Promise.withResolvers<string>();
  f.replies.push(paused.promise);
  const request = f.next("request"), settled = f.next("agent_settled");
  try {
    await s.request("prompt", { message: "Test queue" });
    await request;
    const { currentTurnId } = await s.request("get_state");
    expect(typeof currentTurnId).toBe("string");
    await expect(s.request("steer", { message: "unused", expectedTurnId: "past" })).rejects.toMatchObject({ code: "stale_turn" });
    for (const type of ["steer", "follow_up"]) {
      expect((await s.request(type, { message: "Text " + type, expectedTurnId: currentTurnId })).disposition).toBe("queued");
    }
    expect((await s.request("get_pending_inputs")).inputs).toEqual([
      { requestedMode: "steer", state: "queued", text: "Text steer" },
      { requestedMode: "followUp", state: "queued", text: "Text follow_up" },
    ]);
    expect(await s.request("abort")).toEqual({ returned: ["Text steer", "Text follow_up"] });
    expect((await settled).aborted).toBe(true);
    expect((await s.request("get_pending_inputs")).inputs).toEqual([]);
    expect(await s.request("get_state")).toMatchObject({ pendingMessageCount: 0, isStreaming: false });
    expect(f.requests).toHaveLength(1);
  } finally { paused.resolve("Stopped"); }
}, 20_000);

native("Pi extension UI mediates input, editor, cancellation and timeout, with no browser credential prompt", async () => {
  const f = fixture = await loopback(`export default function(pi) {
    pi.registerCommand("form", { handler: async (_args, ctx) => {
      const choice = await ctx.ui.input("Enter name", "name");
      const note = await ctx.ui.editor("Notes", "first");
      const skip = await ctx.ui.confirm("Skip", "No action", {timeout:120});
      const password = await ctx.ui.input("API key", "never-forward");
      ctx.ui.setWidget("summary", [choice, note, String(skip), String(password)]);
      ctx.ui.setStatus("step","done");
      ctx.ui.setTitle("Test extension");
      ctx.ui.setEditorText("New draft");
    } });
  }`);
  const s = await f.open();
  const first = f.next("extension_ui_request");
  const action = s.request("prompt", { message: "/form" });
  const input = await first;
  expect(input.method).toBe("input");
  const second = f.next("extension_ui_request");
  await s.request("extension_ui_response", { uiRequestId: input.id, value: "张三" });
  const editor = await second;
  expect(editor.prefill).toBe("first");
  const third = f.next("extension_ui_request");
  await s.request("extension_ui_response", { uiRequestId: editor.id, value: "line1\nline2" });
  const expire = await third;
  expect(expire.method).toBe("confirm");
  expect(typeof expire.deadlineAtMs).toBe("number");
  expect((await action).disposition).toBe("handled");
  await expect(s.request("extension_ui_response", { uiRequestId: expire.id, confirmed: true })).rejects.toMatchObject({ code: "unknown_dialog" });
  expect((await s.request("get_state")).pendingDialogs).toEqual([]);
  expect(await s.request("provider_options")).toMatchObject({ editorText: "New draft", title: "Test extension",
    status: [{ key: "step", text: "done" }], widgets: [{ key: "summary", lines: ["张三", "line1\nline2", "false", "undefined"] }] });
  expect(JSON.stringify(f.events)).not.toContain("never-forward");
  expect(f.requests).toHaveLength(0);
}, 20_000);

native("Web file, link and GenUI tools use the live Pi binding, while child routes do not inherit their authority", async () => {
  const f = fixture = await loopback();
  const s = await f.open();
  f.replies.push({ tool: "send_file", args: { path: "result.txt" } },
    { tool: "send_link", args: { url: "http://localhost:1234", title: "Preview" } },
    { tool: "render_genui", args: { version: 2, title: "Counts", summary: "Two", blocks: [{ type: "text", text: "Two" }] } });
  const done = f.next("agent_settled");
  await s.request("prompt", { message: "Show the result" });
  await done;
  expect(f.bridgeRequests).toHaveLength(2);
  for (const req of f.bridgeRequests) expect(req).toMatchObject({ cwd: f.cwd, sessionId: s.state.sessionId, sessionFile: s.state.sessionFile });
  const genui = f.events.find(frame => frame.type === "tool_execution_end" && frame.toolName === "render_genui");
  expect(record(record(genui?.result).details).genui).toMatchObject({ title: "Counts" });
  const child = await f.open({ sessionPath: join(f.root, "children", "task.jsonl"), isChild: true });
  expect(array((await f.provider.request("list_sessions")).sessions).map(row => record(row).sessionId)).toEqual([s.sessionId]);
  expect(activeTools(await child.request("provider_options"))).toEqual([]);
  const permissions = await s.request("get_child_permissions");
  expect(await child.request("inherit_permissions", { permissions })).toEqual(permissions);
  const tools = activeTools(await child.request("provider_options"));
  expect(tools).toContain("read");
  expect(tools).not.toContain("send_file");
  expect(tools).not.toContain("send_link");
  expect(tools).not.toContain("render_genui");
  await child.request("provider_action", { action: "reload" });
  expect(activeTools(await child.request("provider_options"))).toEqual([]);
  await child.request("close_session");
  expect((await s.request("get_last_assistant_text")).text).toBe("你好，Pi!");
}, 20_000);

native("Pi instructions stay under the selected project, reject symlinks and enforce the size bound", async () => {
  const f = fixture = await loopback();
  const s = await f.open();
  const read = (path = "AGENTS.md") => s.request("read_project_file", { path });
  expect((await read()).exists).toBe(false);
  const file = join(f.cwd, "AGENTS.md");
  await writeFile(file, "项目规则");
  expect((await read()).content).toBe("项目规则");
  await expect(read("../pi/settings.json")).rejects.toMatchObject({ code: "project_file_not_allowed" });
  await writeFile(file, "x".repeat(65_537));
  await expect(read()).rejects.toMatchObject({ code: "project_file_too_large" });
  if (process.platform !== "win32") {
    const linked = join(f.root, "linked");
    await mkdir(linked);
    await symlink(join(f.profile, "settings.json"), join(linked, "AGENTS.md"));
    const other = await f.open({ cwd: linked });
    await expect(other.request("read_project_file", { path: "AGENTS.md" })).rejects.toMatchObject({ code: "project_file_not_allowed" });
  }
}, 20_000);

native("Real Pi expands native templates and skill shortcuts then compacts the same journal", async () => {
  const f = fixture = await loopback();
  const skills = join(f.profile, "skills", "weather-guide");
  await mkdir(skills, { recursive: true });
  await mkdir(join(f.profile, "prompts"));
  await writeFile(join(skills, "SKILL.md"), "---\nname: weather-guide\ndescription: Fixture guide\n---\nCheck the current forecast only.\n");
  await writeFile(join(f.profile, "prompts", "review.md"), "---\ndescription: Fixture review\n---\nPlease review $1\n");
  const s = await f.open();
  const commands = array((await s.request("get_commands")).commands).map(record);
  expect(commands.find(item => item.source === "skill")).toMatchObject({ name: "skill:weather-guide" });
  expect(commands.find(item => item.source === "prompt")).toMatchObject({ name: "review" });
  const inventory = await s.request("provider_options");
  expect(inventory.skills).toContain("weather-guide");
  expect(inventory.prompts).toContain("review");
  expect(JSON.stringify(inventory.extensions)).not.toContain("review");
  for (const message of ["$weather-guide 上海", "/review package.json", "请总结前两条指令"]) {
    const settled = f.next("agent_settled");
    expect((await s.request("prompt", { message })).disposition).toBe("started");
    await settled;
  }
  expect(JSON.stringify(f.requests[0].messages)).toContain("Check the current forecast only.");
  expect(JSON.stringify(f.requests[1].messages)).toContain("Please review package.json");
  const result = await s.request("compact", { customInstructions: "Preserve the review filename" });
  expect(result.summary).toContain("你好，Pi!");
  expect(typeof result.tokensBefore).toBe("number");
  expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("Preserve the review filename");
  expect(array((await s.request("get_entries")).entries).map(record).at(-1)?.type).toBe("compaction");
  expect((await s.request("get_state")).isCompacting).toBe(false);
}, 20_000);

native("Declining tool approval or requesting a write in read-only mode never modifies the project", async () => {
  const f = fixture = await loopback();
  const s = await f.open();
  const path = join(f.cwd, "sample.txt");
  await writeFile(path, "unchanged");
  const edit = { tool: "write", args: { path: "sample.txt", content: "overwritten" } };
  await s.request("provider_configure", { askBeforeTools: true });
  f.replies.push(edit, "denied");
  const approval = f.next("extension_ui_request"), done = f.next("agent_settled");
  await s.request("prompt", { message: "Denied write" });
  const request = await approval;
  expect(request).toMatchObject({ method: "confirm", message: "sample.txt" });
  await s.request("extension_ui_response", { uiRequestId: request.id, confirmed: false });
  await done;
  expect(await readFile(path, "utf8")).toBe("unchanged");
  expect(JSON.stringify(f.requests[1].messages)).toContain("declined this tool");
  await s.request("provider_mode", { value: "read" });
  f.replies.push(edit, "not available");
  const idle = f.next("agent_settled");
  await s.request("prompt", { message: "Read-only tools" });
  await idle;
  expect(JSON.stringify(f.requests[2].tools)).not.toContain('"name":"write"');
  expect(await readFile(path, "utf8")).toBe("unchanged");
  expect(f.events.filter(event => event.type === "extension_ui_request" && event.method === "confirm")).toHaveLength(1);
}, 20_000);

native("Unapproved project extensions stay unloaded and no provider credentials or server commands enter options", async () => {
  const f = fixture = await loopback('export default function(pi){pi.registerMcpServer("disabled-test",{' +
    'enabled:false,command:"never-run",env:{PRIVATE_VALUE:"sensitive-value"}})}', { respectTrust: true });
  const folder = join(f.cwd, ".pi", "extensions");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "local.mjs"), 'export default function(pi){pi.registerCommand("project-only",{' +
    'description:"Untrusted",handler:async()=>{}})}');
  const s = await f.open();
  const options = await s.request("provider_options");
  expect(options.trusted).toBe(false);
  expect(array(options.providers)[0]).toMatchObject({
    id: "loopback", configured: true, source: "models_json_key", available: 2, models: 2, active: true, oauth: false,
  });
  expect(array(options.providers).some(value => record(value).configured === false)).toBe(true);
  expect(array(options.mcpServers)).toContainEqual({ name: "disabled-test", status: "disabled", toolCount: 0 });
  expect(JSON.stringify(await s.request("get_commands"))).not.toContain("project-only");
  const output = JSON.stringify(options);
  for (const privateValue of ["sensitive-value", "never-run", "local-only", "bridge-fixture", f.profile, "127.0.0.1"]) {
    expect(output).not.toContain(privateValue);
  }
  expect(f.requests).toHaveLength(0);
}, 15_000);

native("Authenticated model is not required for an isolated history-only session", async () => {
  const f = fixture = await loopback();
  const models = await readFile(join(f.profile, "models.json"), "utf8");
  await writeFile(join(f.profile, "models.json"), JSON.stringify({ providers: {} }));
  await writeFile(join(f.profile, "settings.json"), JSON.stringify({}));
  const s = await f.open();
  expect((await s.request("get_available_models")).models).toEqual([]);
  const options = await s.request("provider_options");
  expect(options.bridge).toBe(true);
  expect(array(options.providers).map(record).filter(row => row.configured)).toEqual([]);
  expect((await s.request("get_messages")).messages).toEqual([]);
  await writeFile(join(f.profile, "models.json"), models);
  await s.request("provider_action", { action: "reload" });
  expect(array((await s.request("provider_options")).providers).map(record)
    .find(provider => provider.id === "loopback")?.configured).toBe(true);
  expect(f.requests).toHaveLength(0);
}, 15_000);

native("Model overload allows native retry cancellation without another request", async () => {
  const f = fixture = await loopback();
  const s = await f.open();
  await s.request("provider_configure", { autoRetry: true });
  f.replies.push({ status: 503, error: "overloaded 503" });
  const retry = f.next("auto_retry_start"), settled = f.next("agent_settled");
  await s.request("prompt", { message: "Request retry" });
  expect((await retry).attempt).toBe(1);
  expect((await s.request("provider_options")).retrying).toBe(true);
  await s.request("provider_action", { action: "abortRetry" });
  await settled;
  expect((await s.request("provider_options")).retrying).toBe(false);
  expect((await s.request("get_state")).isStreaming).toBe(false);
  expect(f.requests).toHaveLength(1);
}, 15_000);

native("Aborting an in-flight compaction and clearing an active queue preserve the prior conversation", async () => {
  const f = fixture = await loopback();
  const s = await f.open();
  for (const message of ["Keep this text", "and this one", "latest"]) {
    const settled = f.next("agent_settled");
    await s.request("prompt", { message });
    await settled;
  }
  const paused = Promise.withResolvers<string>(), model = Promise.withResolvers<string>();
  try {
    f.replies.push(paused.promise, model.promise);
    const started = f.next("request"), end = f.next("compaction_end");
    const compact = s.request("compact", {}).catch(error => error);
    await started;
    expect((await s.request("get_state")).isCompacting).toBe(true);
    await s.request("abort");
    expect((await end).aborted).toBe(true);
    await compact;
    expect((await s.request("get_state")).isCompacting).toBe(false);
    expect(JSON.stringify((await s.request("get_messages")).messages)).toContain("Keep this text");
    const run = f.next("request"), done = f.next("agent_settled");
    await s.request("prompt", { message: "Current task" });
    await run;
    await s.request("follow_up", { message: "remove this" });
    expect(array((await s.request("get_pending_inputs")).inputs)).toHaveLength(1);
    expect(await s.request("clear_queue")).toMatchObject({ followUp: ["remove this"] });
    expect((await s.request("get_pending_inputs")).inputs).toEqual([]);
    model.resolve("finished");
    await done;
    expect(f.requests).toHaveLength(5);
  } finally { paused.resolve("cancelled"); model.resolve("finished"); }
}, 20_000);
