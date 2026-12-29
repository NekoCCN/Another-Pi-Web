import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { subagentTool } from "./web-subagent.mjs";

const readOnly = new Set(["read", "grep", "find", "ls"]);
const subagentNames = [subagentTool.name, "omo_subagent"];
const settingsTag = "another-pi-web.settings";
const text = { type: "string", minLength: 1, maxLength: 240 };

// Only inspect the registry's synchronous snapshots. Never resolve credentials,
// execute key commands, read auth.json or send an authenticated request here.
function providerInventory(ctx) {
  const registry = ctx.modelRegistry;
  if (!registry.getProviderAuthStatus) return [];
  const providers = new Map();
  for (const model of registry.getAll()) {
    if (!providers.has(model.provider)) providers.set(model.provider, { model, models: 0, available: 0 });
    providers.get(model.provider).models++;
  }
  for (const model of registry.getAvailable()) {
    const row = providers.get(model.provider);
    if (row) row.available++;
  }
  return Array.from(providers, ([id, { model, models, available }]) => {
    const { configured, source } = registry.getProviderAuthStatus(id);
    return { id, name: registry.getProviderDisplayName?.(id) || id, models, available,
      active: id === ctx.model?.provider, configured, source, oauth: registry.isUsingOAuth(model) };
  }).sort((a, b) => Number(b.active) - Number(a.active) || Number(b.configured) - Number(a.configured) ||
    a.id.localeCompare(b.id));
}

/** Workbench additions use Pi's normal tools so history and forks retain the same behavior. */
function addTools(pi, channel) {
  const names = new Set(pi.getAllTools().map(tool => tool.name));
  const local = new Set();
  function registerTool(definition) {
    pi.registerTool(definition);
    local.add(definition.name);
  }
  const subagent = subagentNames.find(name => !names.has(name));
  if (process.env.ANOTHER_PI_WEB_SUBAGENT === "1" && subagent) registerTool({
    ...subagentTool,
    name: subagent,
    async execute(id, input, signal, _update, ctx) {
      // The Web peer consumes this private request before it can become a dialog.
      const value = await ctx.ui.input(channel, JSON.stringify({ id, input }), { signal });
      if (typeof value !== "string") throw new Error("Subagent unavailable or cancelled.");
      return { content: [{ type: "text", text: value }], details: {} };
    },
  });
  if (!names.has("ask_user_question")) registerTool({
    name: "ask_user_question", label: "Ask the user",
    description: "Ask one non-secret question in the workbench. Omit options for free text.",
    parameters: { type: "object", required: ["question"], additionalProperties: false, properties: {
      question: { type: "string", minLength: 1, maxLength: 2000 },
      options: { type: "array", items: text, minItems: 1, maxItems: 40, uniqueItems: true },
    } },
    async execute(_id, { question, options }, signal, _update, ctx) {
      const value = options ? await ctx.ui.select(question, options, { signal }) : await ctx.ui.input(question, "", { signal });
      return { content: [{ type: "text", text: value ?? "The user dismissed the question." }], details: { cancelled: value === undefined } };
    },
  });
  if (!names.has("todo") && !names.has("todowrite")) registerTool({
    name: "todo", label: "Tasks",
    description: "Track work for a multi-step task. init or append with items, start/done/drop/rm with the exact task text, or view the list.",
    parameters: { type: "object", required: ["op"], additionalProperties: false, properties: {
      op: { type: "string", enum: ["init", "append", "start", "done", "drop", "rm", "view"] },
      items: { type: "array", items: text, minItems: 1, maxItems: 24, uniqueItems: true },
      phase: { type: "string", minLength: 1, maxLength: 96 }, task: text,
    } },
    async execute(_id, { op, items, task, phase = "Tasks" }, _signal, _update, ctx) {
      const prior = ctx.sessionManager.getBranch().findLast(row => row.type === "message" &&
        row.message.role === "toolResult" && row.message.toolName === "todo" && !row.message.isError &&
        Array.isArray(row.message.details?.phases));
      const phases = op === "init" ? [] : structuredClone(prior?.message.details.phases ?? []);
      const all = phases.flatMap(row => row.tasks);
      if (op === "init" || op === "append") {
        if (!items?.length || items.some(label => !label.trim() || all.some(row => row.content === label)) ||
            all.length + items.length > 300) throw new Error("Provide a unique non-empty task list with at most 300 items.");
        let section = phases.find(row => row.name === phase);
        if (!section) {
          section = { name: phase, tasks: [] };
          phases.push(section);
        }
        section.tasks.push(...items.map(content => ({ content, status: "pending" })));
      } else if (op !== "view") {
        const current = all.find(row => row.content === task);
        if (!current) throw new Error("Unknown task. Use view and provide its exact text.");
        if (op === "rm") {
          for (const section of phases) section.tasks = section.tasks.filter(item => item !== current);
        } else current.status = { start: "in_progress", done: "completed", drop: "abandoned" }[op];
      }
      return { content: [{ type: "text", text: JSON.stringify(phases) }], details: { op, phases } };
    },
  });
  return local;
}

async function saveReport(pi, ctx, request) {
  const cli = await realpath(process.argv[1]);
  const dist = dirname(dirname(cli));
  const module = join(dist, "core", "bug-report.js");
  const dir = dirname(request.path);
  const file = await lstat(dir);
  if (cli !== join(dist, "bundle", "cli.js") || basename(dirname(dist)) !== "pi-coding-agent" ||
      basename(dirname(dirname(dist))) !== "@earendil-works" || await realpath(module) !== module ||
      basename(request.path) !== "feedback.zip" || !/^web-report-[A-Za-z0-9]+$/.test(basename(dir)) ||
      await realpath(dir) !== dir || !file.isDirectory() ||
      (process.platform !== "win32" && (file.uid !== process.getuid() || (file.mode & 0o077)))) throw new Error("report_path");
  const report = await import(pathToFileURL(module).href);
  const manager = ctx.sessionManager;
  const branch = manager.getBranch();
  const metadata = report.collectBugReportMetadata({
    hint: request.reason, sessionId: manager.getSessionId(), cwd: ctx.cwd,
    includeSession: request.includeDetails, includeSummary: false,
    messageCount: branch.filter(row => row.type === "message").length, thinkingLevel: pi.getThinkingLevel(),
    extensions: [], extensionErrors: [], globalSettings: {}, projectSettings: {},
  });
  if (ctx.model) metadata.model = { provider: ctx.model.provider, id: ctx.model.id };
  // Native failures can contain raw provider responses. Keep only their metadata.
  const diagnostics = report.collectBugReportDiagnostics(manager);
  diagnostics.assistant = diagnostics.assistant.map(({ entryId, timestamp, provider, model, api, stopReason }) =>
    ({ entryId, timestamp, provider, model, api, stopReason, diagnostics: [] }));
  let sessionJsonl;
  if (request.includeDetails) {
    let size = 0;
    sessionJsonl = [manager.getHeader(), ...branch].map(row => {
      const text = JSON.stringify(row) + "\n";
      size += Buffer.byteLength(text);
      if (size > 8 * 1024 * 1024) throw new Error("report_too_large");
      return text;
    }).join("");
  }
  await (await open(request.path, "wx", 0o600)).close();
  await report.writeBugReportArchive({ metadata, diagnostics, sessionJsonl }, request.path);
  return { saved: true };
}

// Credentials stay in Pi. The browser never supplies an address, auth header, URL path or launch flags.
async function llamaRouter(ctx, request) {
  let submitted = false;
  try {
    const auth = await ctx.modelRegistry.getProviderAuth("llama.cpp");
    const address = auth?.env?.LLAMA_BASE_URL || auth?.auth?.baseUrl;
    if (!address) return { status: "unconfigured" };
    const url = new URL(address);
    if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
        !/^\/(?:v1\/?)?$/u.test(url.pathname) || url.username || url.password || url.search || url.hash) return { status: "local" };
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    const signal = AbortSignal.timeout(18_000);
    async function send(path, model) {
      const headers = new Headers({ Accept: "application/json" });
      if (auth.auth.apiKey) headers.set("Authorization", "Bearer " + auth.auth.apiKey);
      const options = { signal, headers, redirect: "error" };
      if (model) {
        headers.set("Content-Type", "application/json");
        Object.assign(options, { method: "POST", body: JSON.stringify({ model }) });
        submitted = true;
      }
      const response = await fetch(url.origin + path, options);
      if (!response.ok || model) {
        await response.body?.cancel();
        if (!response.ok) throw new Error();
        return;
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        if ((bytes += chunk.byteLength) > 2 * 1024 * 1024) throw new Error();
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    async function read() {
      const { data } = await send("/models");
      if (!Array.isArray(data) || data.length > 512) throw new Error();
      const ids = new Set();
      const models = data.map(({ id, status, context_length, meta }) => {
        if (typeof id !== "string" || !id.length || id.length > 200 || ids.has(id) || /[\p{Cc}\p{Cf}]/u.test(id) ||
            !["unloaded", "loading", "loaded", "downloading", "sleeping", "incomplete", "unloading"].includes(status.value)) throw new Error();
        ids.add(id);
        const context = meta?.n_ctx ?? context_length;
        return { id, state: status.value, failed: status.failed === true,
          ...(Number.isSafeInteger(context) && context > 0 && { context }),
          ...(Number.isSafeInteger(meta?.size) && meta.size > 0 && { bytes: meta.size }) };
      });
      const revision = createHash("sha256").update(JSON.stringify([url.origin, models])).digest("hex");
      return { status: "ready", origin: url.origin, revision, models };
    }
    const view = await read();
    if (request.operation === "list") return view;
    if (view.revision !== request.revision || request.confirmed !== true) return { status: "changed" };
    if (request.operation === "sync") {
      const result = await ctx.modelRegistry.refresh({ providers: ["llama.cpp"], allowNetwork: true, signal });
      if (result.aborted || result.errors.has("llama.cpp")) return { status: "unconfirmed" };
      return { ...view, synced: true };
    }
    const row = view.models.find(item => item.id === request.model);
    if (request.operation === "download" && (!row || row.state === "incomplete") &&
        /^[a-z0-9][a-z0-9_-]{0,95}\/[a-z0-9][\w.-]{0,95}(?::[a-z0-9][\w.-]{0,31})?$/iu.test(request.model) &&
        !request.model.includes("..")) await send("/models", request.model);
    else if (request.operation === "load" && row?.state === "unloaded") await send("/models/load", row.id);
    else if (request.operation === "unload" && ["loaded", "sleeping", "loading", "downloading"].includes(row?.state)) {
      await send("/models/unload", row.id);
    } else return { status: "changed" };
    return { ...await read(), submitted: true };
  } catch { return { status: submitted ? "unconfirmed" : "unavailable" }; }
}

export default function webPi(pi) {
  const channel = process.env.ANOTHER_PI_WEB_CHANNEL;
  if (!/^apw-[a-f0-9]{32}$/u.test(channel ?? "")) return;
  const post = (ctx, value) => ctx.ui.setStatus(channel, JSON.stringify(value));
  let mode = "standard";
  let askBeforeTools = false;
  let standard;
  let customTools;
  const child = process.env.ANOTHER_PI_WEB_CHILD === "1";
  if (!child && process.env.ANOTHER_PI_WEB_PEER_MCP) {
    for (const [name, config] of Object.entries(JSON.parse(process.env.ANOTHER_PI_WEB_PEER_MCP))) {
      if (/^codex_[a-z0-9_]+$/u.test(name)) pi.registerMcpServer(name, { url: config.url });
    }
  }
  let inherited;
  let localTools = new Set();
  const toolSource = tool => tool?.sourceInfo?.path && JSON.stringify([tool.sourceInfo.path, tool.exposure]);
  function childPermissions(ctx) {
    const trusted = ctx.isProjectTrusted();
    const all = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
    const tools = pi.getActiveTools().filter(name => !localTools.has(name) &&
      !["send_file", "send_link", "render_genui"].includes(name)).sort().map(name => [name, toolSource(all.get(name))]);
    if (typeof trusted !== "boolean" || tools.length > 2048 || tools.some(([, source]) => !source)) throw new Error("Unverified tools");
    return { mode, askBeforeTools, trusted, tools };
  }
  const builtinRead = name => readOnly.has(name) &&
    pi.getAllTools().some(tool => tool.name === name && tool.sourceInfo?.path === `builtin:${name}`);
  function applyMode(next, activeTools) {
    if (activeTools) {
      const known = new Set(pi.getAllTools().filter(tool => tool.exposure !== "hidden").map(tool => tool.name));
      if (!activeTools.every(name => known.has(name))) throw new Error("Unknown tool");
      standard = customTools = [...new Set(activeTools)];
    } else if (mode === "standard" && next !== "standard") standard = pi.getActiveTools();
    if (next === "standard") {
      if (standard) pi.setActiveTools(standard);
    } else pi.setActiveTools(next === "chat" ? [] : [...readOnly].filter(builtinRead));
    mode = next;
  }
  function inspect(ctx, inventory = false) {
    const tools = pi.getAllTools().filter(tool => tool.exposure !== "hidden");
    const commands = pi.getCommands();
    const active = new Set(pi.getActiveTools());
    const servers = new Map();
    const extensions = new Set();
    for (const { name, config } of pi.getMcpServers?.() ?? []) {
      servers.set(name.replaceAll("-", "_"), { name, status: config.enabled === false ? "disabled" : "idle", toolCount: 0 });
    }
    for (const { name } of tools) {
      const key = /^mcp__(.+?)__/.exec(name)?.[1];
      if (!key) continue;
      const server = servers.get(key) ?? { name: key, toolCount: 0 };
      server.toolCount++;
      // Registered tools prove availability, not the current transport state.
      server.status = "enabled";
      servers.set(key, server);
    }
    for (const { sourceInfo } of [...tools, ...commands.filter(command => command.source === "extension")]) {
      if (sourceInfo?.path && !sourceInfo.path.startsWith("builtin:")) {
        extensions.add(basename(sourceInfo.path).replace(/\.[mc]?[tj]s$/u, ""));
      }
    }
    return { mode, askBeforeTools, autoRetry: pi.getSettings().retry?.enabled ?? true,
      trusted: ctx.isProjectTrusted(),
      tools: tools.map(({ name, exposure, sourceInfo }) => ({ name, active: active.has(name),
        builtin: sourceInfo?.path === "builtin:" + name, exposure })),
      extensions: [...extensions].map(name => ({ name, enabled: true })),
      mcpServers: [...servers.values()],
      ...(inventory && { providers: providerInventory(ctx), modelsError: Boolean(ctx.modelRegistry.getError?.()),
        scopedModels: ctx.scopedModels?.slice(0, 513).map(({ model: { provider, id }, thinkingLevel }) =>
          ({ provider, id, thinkingLevel })),
        skills: commands.filter(row => row.source === "skill").map(row => row.name.replace(/^skill:/u, "")),
        prompts: commands.filter(row => row.source === "prompt").map(row => row.name) }) };
  }
  pi.on("session_start", (_event, ctx) => {
    if (!child) localTools = addTools(pi, channel);
    const saved = ctx.sessionManager.getEntries().findLast(row => row.type === "custom" && row.customType === settingsTag)?.data;
    askBeforeTools = saved?.askBeforeTools === true;
    const names = new Set(pi.getAllTools().filter(tool => tool.exposure !== "hidden").map(tool => tool.name));
    if (Array.isArray(saved?.activeTools)) applyMode("standard", saved.activeTools.filter(name => names.has(name)));
    if (["read", "plan", "chat"].includes(saved?.mode)) applyMode(saved.mode);
    // A fresh or reloaded child has no tool authority until the parent snapshot is applied.
    if (child) pi.setActiveTools([]);
    post(ctx, { kind: "ready", mode, cwd: ctx.cwd, id: ctx.sessionManager.getSessionId(),
      subagent: subagentNames.find(name => localTools.has(name)) });
  });
  pi.on("session_tree", () => { if (mode !== "standard") applyMode(mode); });
  pi.on("before_agent_start", event => {
    if (child) pi.setActiveTools(inherited ? [...inherited.keys()] : []);
    else if (mode !== "standard") applyMode(mode);
    if (mode === "plan") return { systemPrompt: event.systemPrompt +
      "\nPlanning mode. Inspect available information and propose a concrete plan. Do not implement changes." };
  });
  pi.on("tool_call", async (event, ctx) => {
    const name = event.toolName;
    if (mode === "chat" || (mode !== "standard" && !builtinRead(name)) ||
        (child && (!inherited?.has(name) || inherited.get(name) !== toolSource(pi.getAllTools().find(tool => tool.name === name))))) {
      return { block: true, reason: "This tool is disabled in the selected workbench mode." };
    }
    if (askBeforeTools && !builtinRead(name) && !localTools.has(name)) {
      const detail = event.input?.command ?? event.input?.path ?? event.input?.url ?? "";
      let approved = false;
      try { approved = await ctx.ui.confirm(`允许运行 ${name}？`, String(detail).slice(0, 3000), { signal: ctx.signal }); }
      catch { /* A failed dialog never grants permission. */ }
      if (!approved) return { block: true, reason: "The user declined this tool call." };
    }
  });

  // Pi RPC has no native tree navigation or tool-set command. Only this process's private command
  // may use the corresponding ExtensionCommandContext methods; the adapter filters it from the menu.
  pi.registerCommand(channel, {
    description: "Private workbench controls",
    async handler(args, ctx) {
      const request = JSON.parse(args);
      const reply = data => post(ctx, { kind: "receipt", id: request.id, data });
      try {
        if (request.type === "inspect") return reply(inspect(ctx, request.inventory === true));
        if (request.type === "child_permissions") return reply(childPermissions(ctx));
        if (request.type === "profile") {
          const model = ctx.modelRegistry.find(request.provider, request.modelId);
          if (!model) return reply({ error: "model_not_found" });
          const settings = pi.getSettings();
          const selected = settings.modelThinkingLevels?.[`${model.provider}/${model.id}`];
          const desired = selected ?? settings.defaultThinkingLevel ?? pi.getThinkingLevel();
          const level = clampThinkingLevel(model, desired);
          return reply({ level, availableLevels: getSupportedThinkingLevels(model),
            source: level !== desired ? "clamped" : selected ? "model-default" : settings.defaultThinkingLevel ? "global" : "session" });
        }
        if (!ctx.isIdle() || ctx.hasPendingMessages()) return reply({ error: "streaming" });
        if (request.type === "report" && !child) return reply(await saveReport(pi, ctx, request));
        if (request.type === "llama" && !child) return reply(await llamaRouter(ctx, request));
        if (request.type === "inherit_permissions") {
          const access = request.permissions;
          if (!child || inherited || typeof access.trusted !== "boolean" || access.trusted !== ctx.isProjectTrusted() ||
              !["standard", "read", "chat", "plan"].includes(access.mode) || typeof access.askBeforeTools !== "boolean" ||
              !Array.isArray(access.tools) || access.tools.length > 2048) return reply({ error: "invalid_permissions" });
          inherited = new Map(access.tools);
          mode = access.mode;
          askBeforeTools = access.askBeforeTools;
          pi.setActiveTools([...inherited.keys()]);
          return reply(childPermissions(ctx));
        }
        if (request.type === "configure") {
          if (request.mode || request.activeTools) applyMode(request.mode ?? "standard", request.activeTools);
          if (typeof request.askBeforeTools === "boolean") askBeforeTools = request.askBeforeTools;
          pi.appendEntry(settingsTag, { mode, askBeforeTools, activeTools: customTools });
          return reply(inspect(ctx));
        }
        if (request.type === "reload") {
          // After reload the old ctx is stale. The next session_start confirms the rebind.
          return ctx.reload();
        }
        if (request.type === "bookmark" || request.type === "navigate") {
          const manager = ctx.sessionManager;
          if (manager.getLeafId() !== request.expectedLeafId) return reply({ error: "stale_leaf" });
          const target = request.targetId === null ? manager.getEntries()[0] : manager.getEntry(request.targetId);
          if (!target || (request.targetId === null && target.type === "message" && target.message.role !== "user" &&
              target.message.role !== "system")) return reply({ error: "not_found" });
          if (request.type === "bookmark") {
            const label = request.label;
            if (!request.targetId || target.type === "label" || (label !== null &&
                (typeof label !== "string" || !label.trim() || label.length > 96 || /[\p{Cc}\p{Cf}]/u.test(label)))) {
              return reply({ error: "invalid_label" });
            }
            if ((manager.getLabel(target.id) ?? null) !== label) pi.setLabel(target.id, label ?? undefined);
            if ((manager.getLabel(target.id) ?? null) !== label) return reply({ error: "operation_failed" });
            return reply({ targetId: target.id, label, leafId: manager.getLeafId() });
          }
          const summary = request.summary;
          if (summary !== undefined && (summary?.confirmCost !== true || (summary.instructions !== undefined &&
              (typeof summary.instructions !== "string" || summary.instructions.length > 2000)))) {
            return reply({ error: "invalid_summary" });
          }
          const { cancelled } = await ctx.navigateTree(target.id, summary
            ? { summarize: true, customInstructions: summary.instructions } : { summarize: false });
          const content = target.type === "message" && target.message.role === "user" ? target.message.content :
            target.type === "custom_message" ? target.content : undefined;
          const editorText = Array.isArray(content) ? content.filter(part => part.type === "text").map(part => part.text).join("") : content;
          return reply({ cancelled, leafId: manager.getLeafId(),
            ...(request.targetId !== null && !cancelled && typeof editorText === "string" && { editorText }) });
        }
        return reply({ error: "unsupported" });
      } catch { return reply({ error: "operation_failed" }); }
    },
  });
}
