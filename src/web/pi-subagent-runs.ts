import { button, el, fold, list, notice, num, object, str } from "./dom.ts";
import { tr } from "./locale.ts";
import { timeText } from "./native-activity.ts";
import { piSubagentRecap } from "./tool-semantics.ts";
import type { ToolTrace, TranscriptEntry } from "./transcript.ts";

type View = {
  readonly messages: readonly TranscriptEntry[];
  readonly history?: { readonly entries: readonly TranscriptEntry[] };
  readonly tools: ReadonlyMap<string, ToolTrace>;
};

type Run = { name: string; label: string; time?: number; state?: string; children?: unknown };
const rendered = new WeakMap<HTMLElement, { view: View; list: HTMLElement; warning: HTMLElement; items: Map<string, HTMLLIElement> }>();
const states = new Map([
  ["running", tr("运行中", "Running")], ["pending", tr("等待中", "Pending")],
  ["failed", tr("失败", "Failed")], ["completed", tr("已完成", "Completed")],
  ["stopped", tr("已停止", "Stopped")], ["paused", tr("已暂停", "Paused")],
  ["detached", tr("已分离", "Detached")], ["rejected", tr("未通过", "Rejected")],
]);

function updateChildren(item: HTMLElement, value: unknown) {
  const remaining = new Map([...item.querySelectorAll("details")].map(card => [card.dataset.index, card]));
  for (const entry of list(value)) {
    const child = object(entry), progress = object(child.progress);
    const index = num(child.index);
    if (index === undefined) continue;
    const key = String(index);
    const card = remaining.get(key) ?? fold("");
    remaining.delete(key);
    const count = num(progress.toolCount);
    const title = [`#${index + 1}`, str(child.agent), states.get(str(progress.status)) ?? tr("状态未知", "Unknown status"),
      str(progress.currentTool) || (count && tr(`调用 ${count} 次`, `${count} tools`))].filter(Boolean).join(" · ");
    const summary = card.querySelector("summary")!;
    if (summary.textContent !== title) summary.textContent = title;
    const tools = list(child.toolCalls).map(tool => str(object(tool).text)).filter(Boolean);
    const recent = list(progress.recentOutput).map(str).join("\n");
    const final = str(child.finalOutput);
    const text = [
      tools.length && [tr("最近工具调用", "Recent tool calls"), ...tools].join("\n"),
      recent && recent !== final && [tr("近期输出", "Recent output"), recent].join("\n"),
      final && [tr("最终答复", "Final answer"), final].join("\n"),
    ].filter(Boolean).join("\n\n") || tr("插件尚未提供可显示的输出。", "No output from the plugin yet.");
    const body = card.querySelector(".fold-body")!;
    if (body.textContent !== text) body.replaceChildren(el("div", "small plain", text));
    if (!card.parentNode) {
      card.dataset.index = key;
      item.append(card);
    }
  }
  for (const card of remaining.values()) card.remove();
}

export function syncPiSubagentRuns(host: HTMLElement, view?: View, reveal?: (id: string) => boolean) {
  const calls = new Map<string, Run>();
  function add(id: string, name: string, args: unknown, time?: number) {
    const recap = piSubagentRecap(name, args);
    if (id && recap && !calls.has(id)) calls.set(id, { name, label: [recap.operation, recap.preview].filter(Boolean).join(" · "), time });
  }
  const failed = tr("调用失败", "Call failed"), returned = tr("工具已返回", "Tool returned");
  if (view) {
    for (const entries of [view.history?.entries ?? [], view.messages]) for (const { message } of entries) {
      if (message.role === "assistant") for (const part of list(message.content)) {
        const call = object(part);
        if (call.type === "toolCall") add(str(call.id), str(call.name), call.arguments, num(message.timestamp));
      }
      if (message.role !== "toolResult") continue;
      const row = calls.get(str(message.toolCallId));
      if (!row || row.name !== message.toolName) continue;
      row.children = message.piSubagents;
      const missing = typeof message.content !== "string" && !Array.isArray(message.content);
      row.state = message.isError === true || str(message.errorMessage) ? failed
        : message.partial || message.truncated || missing ? tr("结果不完整", "Incomplete result")
        : message.isError === false ? returned : tr("状态未知", "Unknown status");
    }
    for (const trace of view.tools.values()) {
      add(trace.id, trace.name, trace.args);
      const row = calls.get(trace.id);
      if (row?.name !== trace.name) continue;
      row.children ??= trace.piSubagents;
      if (trace.stage === "error") row.state = failed;
      else row.state ??= trace.stage === "running" ? tr("调用中", "Calling") : returned;
    }
  }
  if (!view || !calls.size) {
    if (rendered.delete(host)) host.replaceChildren();
    host.hidden = true;
    return;
  }
  let prior = rendered.get(host);
  if (prior?.view !== view) {
    const warning = el("p", "small muted");
    warning.setAttribute("role", "status");
    notice(warning);
    prior = { view, list: el("ol", "inline-list"), warning, items: new Map() };
    host.replaceChildren(el("h3", "", tr("Pi 插件调用", "Pi plugin calls")), prior.list, warning);
    rendered.set(host, prior);
  }
  const { items, warning, list: listNode } = prior;
  for (const [id, item] of items) if (!calls.has(id)) { item.remove(); items.delete(id); }
  let position = 0;
  for (const [id, run] of [...calls].reverse()) {
    const item = items.get(id) ?? el("li");
    if (!items.has(id)) {
      const line = el("div", "row row--between");
      line.append(el("span", "small muted"));
      if (reveal) line.append(button(tr("查看消息", "View message"), () => {
        if (host.contains(item)) notice(warning, reveal(id) ? "" : tr("请先加载更早的会话消息。", "Load older messages in the conversation first."));
      }, "button--quiet small"));
      item.append(el("strong", "break", run.label), line);
      items.set(id, item);
    }
    const next = listNode.children.item(position++);
    if (next !== item) listNode.insertBefore(item, next);
    const info = [run.state ?? tr("未见结果", "No result"), typeof run.time === "number" && timeText(run.time)].filter(Boolean);
    const state = item.querySelector("span")!;
    if (state.textContent !== info.join(" · ")) state.textContent = info.join(" · ");
    updateChildren(item, run.children);
  }
  host.hidden = false;
}
