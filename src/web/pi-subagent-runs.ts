import { button, el, list, notice, num, object, str } from "./dom.ts";
import { tr } from "./locale.ts";
import { timeText } from "./native-activity.ts";
import { piSubagentRecap } from "./tool-semantics.ts";
import type { ToolTrace, TranscriptEntry } from "./transcript.ts";

type View = {
  readonly messages: readonly TranscriptEntry[];
  readonly history?: { readonly entries: readonly TranscriptEntry[] };
  readonly tools: ReadonlyMap<string, ToolTrace>;
};

const rendered = new WeakMap<HTMLElement, { view: View; key: string }>();

export function syncPiSubagentRuns(host: HTMLElement, view?: View, reveal?: (id: string) => boolean) {
  const calls = new Map<string, { name: string; label: string; time?: number; state?: string }>();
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
      const missing = typeof message.content !== "string" && !Array.isArray(message.content);
      row.state = message.isError === true || str(message.errorMessage) ? failed
        : message.partial || message.truncated || missing ? tr("结果不完整", "Incomplete result")
        : message.isError === false ? returned : tr("状态未知", "Unknown status");
    }
    for (const trace of view.tools.values()) {
      add(trace.id, trace.name, trace.args);
      const row = calls.get(trace.id);
      if (row?.name !== trace.name) continue;
      if (trace.stage === "error") row.state = failed;
      else row.state ??= trace.stage === "running" ? tr("调用中", "Calling") : returned;
    }
  }
  if (!view || !calls.size) {
    if (rendered.delete(host)) host.replaceChildren();
    host.hidden = true;
    return;
  }
  const rows = [...calls].reverse();
  const key = JSON.stringify(rows);
  const prior = rendered.get(host);
  if (prior?.view === view && prior.key === key) return;
  const listNode = el("ol", "inline-list");
  const warning = el("p", "small muted");
  warning.setAttribute("role", "status");
  notice(warning);
  for (const [id, run] of rows) {
    const item = el("li"), line = el("div", "row row--between");
    const info = [run.state ?? tr("未见结果", "No result"), typeof run.time === "number" && timeText(run.time)].filter(Boolean);
    line.append(el("span", "small muted", info.join(" · ")));
    if (reveal) line.append(button(tr("查看消息", "View message"), () => {
      if (host.contains(item)) notice(warning, reveal(id) ? "" : tr("请先加载更早的会话消息。", "Load older messages in the conversation first."));
    }, "button--quiet small"));
    item.append(el("strong", "break", run.label), line);
    listNode.append(item);
  }
  host.replaceChildren(el("h3", "", tr("Pi 插件调用", "Pi plugin calls")), listNode, warning);
  host.hidden = false;
  rendered.set(host, { view, key });
}
