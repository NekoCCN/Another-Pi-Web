import { mcp } from "./capabilities.ts";
import { parseBuiltinInput } from "./builtin-commands.ts";
import { commandToken } from "./command-completion.ts";
import { button, codeBlock, el, field, list, object, str, type Wire } from "./dom.ts";
import { markdownPreview } from "./provider-markdown.ts";
import { reportControls } from "./provider-report.ts";
import { choice, section, type PanelActions } from "./provider-panel.ts";
import { llamaControls } from "./provider-llama.ts";
import { journalControls } from "./provider-journal.ts";
import { mcpControls } from "./provider-mcp.ts";
import { packageControls } from "./provider-packages.ts";
import { trustControl } from "./provider-trust.ts";
import { tr } from "./locale.ts";

function shellControl(state: Wire, { cwd, run }: PanelActions) {
  const current = object(state.current);
  const busy = current.running === true;
  const panel = section("shell", tr("本机命令", "Local shell"));
  const area = panel.querySelector(".fold-body")!;
  area.append(el("p", "path small", cwd));
  if (current.id) {
    area.append(codeBlock(str(current.command)), el("p", "small muted",
      busy ? tr("命令执行中…", "Running…") : current.cancelled ? tr("已停止", "Stopped")
      : str(current.error) || tr("退出码 ", "Exit code ") + (current.exitCode ?? "—")));
    if (current.truncated) area.append(el("p", "muted small", tr("仅显示末尾输出。", "Only the tail of the output is shown.")));
    if (current.output) area.append(codeBlock(str(current.output)));
    if (busy) area.append(button(tr("停止命令", "Stop command"), () => run("abortBash", { cwd, id: current.id }), "button--danger"));
  }
  if (!busy) {
    const form = el("form", "stack stack--tight");
    const command = el("textarea");
    command.name = "command";
    command.rows = 3;
    command.required = true;
    command.maxLength = 8192;
    command.spellcheck = false;
    command.disabled = !state.available;
    const exclude = el("input");
    exclude.type = "checkbox";
    exclude.checked = true;
    const option = el("label", "row small");
    option.append(exclude, tr("不发送到下一轮模型上下文", "Exclude from the next model request"));
    const execute = el("button", "button", tr("检查并运行", "Review and run"));
    execute.disabled = command.disabled;
    form.append(field(tr("命令", "Command"), command), option,
      el("p", "small muted", tr("命令和输出会写入会话日志。最长运行 120 秒。", "The command and output are logged in this session. Time limit 120 s.")), execute);
    if (!state.available) form.append(el("p", "small muted", tr("等待空闲，在标准模式下启用 bash 工具。", "Wait until idle and enable bash in Standard mode.")));
    form.addEventListener("submit", event => {
      event.preventDefault();
      const text = command.value;
      if (!text.trim() || command.disabled) return;
      if (window.confirm(tr("以本机用户身份执行以下命令？", "Run as the local user?") + "\n" + cwd + "\n\n" + text)) {
        run("bash", { cwd, command: text, excludeFromContext: exclude.checked, confirm: true, clientMessageId: crypto.randomUUID() });
      }
    });
    area.append(form);
  }
  return panel;
}

export function providerControls(state: Wire, actions: PanelActions) {
  const { save, run, draft } = actions;
  const quick = el("div", "row");
  quick.append(
    button(tr("下一模型 · Pi CLI", "Next model · Pi CLI"), () => run("cycleModel")),
    button(tr("下一思考档", "Next thinking level"), () => run("cycleThinking")),
  );
  if (state.bridge) quick.append(button(tr("重载资源", "Reload resources"), () => run("reload")));
  if (state.retrying) quick.append(button(tr("停止重试", "Stop retrying"), () => run("abortRetry"), "button--danger"));

  const modes = [["one-at-a-time", tr("每次一条", "One at a time")], ["all", tr("全部", "All")]] as const;
  const form = el("form", "stack stack--tight");
  const delivery = el("div", "provider-grid");
  delivery.append(choice(tr("转向消息", "Steering"), "steeringMode", str(state.steeringMode), modes),
    choice(tr("后续消息", "Follow-up"), "followUpMode", str(state.followUpMode), modes));
  const retry = el("input");
  retry.type = "checkbox";
  retry.checked = state.autoRetry === true;
  const label = el("label", "row small");
  label.append(retry, tr("模型请求失败时自动重试", "Retry failed model requests"));
  const apply = el("button", "button", tr("保存队列与重试设置", "Save queue and retry settings"));
  const note = el("p", "small muted", tr("队列投递、自动重试和自动压缩会修改本机 Pi 的默认设置。",
    "Queue delivery, automatic retry and compaction update local Pi defaults."));
  form.append(delivery, label, note, apply);
  form.addEventListener("submit", event => {
    event.preventDefault();
    const data = new FormData(form);
    save({ ...Object.fromEntries(data), autoRetry: retry.checked });
  });
  const parts: HTMLElement[] = [quick, section("queue", tr("投递与重试", "Queue and retries"), form), journalControls(state, actions),
    markdownPreview(state, actions), llamaControls(state, actions), reportControls(state, actions),
    packageControls(state, actions), trustControl(state, actions)];

  const trust = state.trusted === undefined ? "" : state.trusted
    ? tr("已信任此项目配置", "Project configuration trusted")
    : tr("当前会话未信任项目配置。可在「项目信任」中核对。", "This session does not trust the project. Review it under Project trust.");
  if (!state.bridge) {
    parts.push(section("mcp", tr("MCP 服务与工具 · 不可用", "MCP servers and tools · Unavailable"),
      el("p", "small muted", tr("Pi 扩展未加载，暂时不能读取 MCP 和更改工具权限。", "Load the Pi extension to inspect MCP servers and manage tools."))));
  } else {
    const tools = el("form", "stack stack--tight");
    const approve = el("input");
    approve.type = "checkbox";
    approve.checked = state.askBeforeTools === true;
    const prompt = el("label", "row");
    prompt.append(approve, tr("写入、执行命令和调用外部工具前询问", "Ask before edits, commands and external tools"));
    const grid = el("div", "provider-grid provider-list");
    const rows = list(state.tools).map(object);
    const servers = el("div", "provider-list stack stack--tight");
    for (const value of list(state.mcpServers)) {
      const row = mcp(object(value));
      if (row) servers.append(el("p", "small break", row.name + " · " + row.detail));
    }
    const mcpTools = el("div", "provider-grid provider-list");
    for (const tool of rows) {
      const control = el("input");
      control.type = "checkbox";
      control.checked = tool.active === true;
      control.name = "activeTools";
      control.value = str(tool.name);
      const item = el("label", "row small break");
      item.append(control, el("span", "", control.value + (tool.exposure && tool.exposure !== "direct" ? " · " + str(tool.exposure) : "")));
      control.disabled = state.mode !== "standard";
      (control.value.startsWith("mcp__") ? mcpTools : grid).append(item);
    }
    const apply = el("button", "button", tr("保存工具权限", "Save tool permissions"));
    tools.append(el("p", "small muted", trust), prompt,
      el("p", "small muted", tr("这里设置模型直接可见的工具。扩展或工具搜索仍可能提供间接调用。", "Controls tools directly visible to the model. Extensions or tool search can also expose tools.")), grid);
    const sessionTools = section("mcp-tools", tr("MCP 工具 · 仅此会话", "MCP tools · This session"), mcpTools);
    if (mcpTools.childElementCount) tools.append(sessionTools);
    if (state.mode !== "standard") {
      tools.append(el("p", "small muted", tr("切回 Standard 模式后可自选工具。", "Switch to Standard to customize tools.")));
    }
    tools.append(apply);
    tools.addEventListener("submit", event => {
      event.preventDefault();
      save({ askBeforeTools: approve.checked, ...(state.mode === "standard" ? { activeTools: new FormData(tools).getAll("activeTools") } : {}) });
    });
    const toolPanel = section("tools", tr("工具与审批", "Tools and approvals") + " · " + rows.filter(tool => tool.active).length + "/" + rows.length, tools);
    if (mcpTools.childElementCount) {
      servers.prepend(button(tr("调整会话工具权限", "Edit session tool permissions"), () => {
        toolPanel.open = sessionTools.open = true;
        sessionTools.querySelector("summary")?.focus();
        sessionTools.scrollIntoView({ block: "nearest" });
      }));
    }
    parts.push(toolPanel, mcpControls(state, actions, servers));
  }

  const shell = object(state.shell);
  if (shell.enabled) parts.push(shellControl(shell, actions));
  const info: HTMLElement[] = [];
  if (str(state.title)) info.push(el("p", "break", str(state.title)));
  for (const item of list(state.status).map(object)) info.push(el("p", "small break", str(item.key) + " · " + str(item.text)));
  for (const widget of list(state.widgets).map(object)) info.push(el("h4", "break", str(widget.key)), codeBlock(list(widget.lines).map(str).join("\n")));
  if (str(state.editorText)) info.push(codeBlock(str(state.editorText)),
    button(tr("追加到草稿", "Append to draft"), () => draft(str(state.editorText))));
  if (info.length) parts.push(section("extensions", tr("扩展消息", "Extension messages"), ...info));
  for (const [key, title] of [["skills", tr("技能", "Skills")], ["prompts", tr("提示模板", "Prompt templates")]]) {
    const names = list(state[key]).map(str).filter(Boolean);
    if (!names.length) {
      parts.push(section(key, title + " · 0", el("p", "small muted", tr("Pi 未返回条目。", "Pi returned no entries."))));
      continue;
    }
    const rows = el("div", "provider-list stack stack--tight");
    for (const name of names) {
      const invocation = (key === "skills" ? "/skill:" : "/") + name;
      if (commandToken.test(invocation) && parseBuiltinInput(invocation).kind === "plain") {
        rows.append(button(name, () => draft(invocation + " ", true), "button--quiet small break"));
      } else rows.append(el("p", "small muted break", name + tr(" · 请在 Pi 中使用", " · Use in Pi")));
    }
    parts.push(section(key, title + " · " + names.length,
      el("p", "small muted", tr("点选名称插入草稿开头，发送前可编辑。", "Choose a name to insert it at the start of the draft.")), rows));
  }
  return parts;
}
