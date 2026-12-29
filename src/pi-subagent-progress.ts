import { clean, redactInline } from "./native-runtime-task-output.ts";
import type { WireObject } from "./protocol.ts";

const object = (value: unknown): WireObject => value && typeof value === "object" && !Array.isArray(value) ? value as WireObject : {};
const preview = (value: unknown, limit: number) => {
  if (typeof value !== "string" || !value || value.length > 64_000) return;
  const text = redactInline(clean(value)).text.trim();
  return text.length <= limit ? text : text.slice(0, limit) + "…";
};
const label = (value: unknown) => typeof value === "string" && /^[\w.-]{1,80}$/u.test(value) &&
  !/^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/iu.test(value) ? value : undefined;

function toolTitle(text: unknown) {
  if (typeof text !== "string") return;
  if (text.startsWith("$ ")) return "bash";
  const tool = label(text.split(" ", 1)[0]);
  return tool && ["read", "edit", "write"].includes(tool) ? preview(text, 120) : tool;
}

// Pi 0.91 implements a tasks[] batch as a workflow. Every result.index can be
// zero, and results arrive in completion order. Only the workflow key joins them.
function workflowRows(details: WireObject, call: string, rows: unknown[]) {
  const group = object(details.workflowChildren);
  if (group.version !== 1 || group.parentToolCallId !== call || !Array.isArray(group.children) ||
      group.children.length > 32 || !group.workflowRunId || group.workflowRunId !== details.runId) return;
  const byKey = new Map(rows.map(object).map(row => [row.workflowKey, row]));
  if (byKey.size !== rows.length) return;
  const keys = new Set<string>(), children = [];
  for (const raw of group.children) {
    const child = object(raw), key = child.childId;
    if (typeof key !== "string" || key.length > 128 || !key || keys.has(key)) return;
    keys.add(key);
    const result = byKey.get(key);
    if (result && (result.runId !== child.runId || child.agent && child.agent !== result.agent)) return;
    const activity = object(child.activity);
    children.push({ ...result, index: /^task-[1-9]\d?$/u.test(key) ? Number(key.slice(5)) - 1 : children.length,
      agent: child.agent ?? result?.agent ?? "Pi",
      progress: { status: child.state, currentTool: activity.currentTool, toolCount: activity.toolCount } });
  }
  return children;
}

export function piSubagentDetails(envelope: WireObject, result = envelope) {
  const { toolName, toolCallId } = envelope;
  if ((toolName !== "subagent" && toolName !== "subagent_workflow") ||
      typeof toolCallId !== "string" || !toolCallId || toolCallId.length > 256 ||
      (result.toolName !== undefined && result.toolName !== toolName) ||
      (result.toolCallId !== undefined && result.toolCallId !== toolCallId) ||
      (result.role !== undefined && result.role !== "toolResult") ||
      result.partial || result.truncated || envelope.partial || envelope.truncated) return;
  const details = object(result.details);
  const { mode, results, progress, asyncId, background } = details;
  if (asyncId || background || (mode !== "single" && mode !== "parallel" && mode !== "chain" && mode !== "workflow")) return;
  const records = Array.isArray(results) ? results : [];
  const updates = Array.isArray(progress) ? progress : [];
  if (records.length > 32 || updates.length > 32) return;
  const rows = mode === "workflow" ? workflowRows(details, toolCallId, records) : records;
  if (!rows || mode === "workflow" && updates.length) return;
  const children = new Map<number, WireObject>();
  for (const raw of rows) {
    const child = object(raw);
    const index = child.index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= 32 || children.has(index)) return;
    children.set(index, child);
  }
  const seen = new Set<number>();
  for (const raw of updates) {
    const update = object(raw);
    const index = update.index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= 32 || seen.has(index)) return;
    seen.add(index);
    const child = children.get(index);
    if (child?.agent && update.agent !== child.agent) return;
    children.set(index, { ...child, progress: update });
  }
  const projected = [];
  for (const [index, child] of children) {
    const p = object(child.progress);
    if (p.index !== undefined && p.index !== index || p.agent && child.agent && p.agent !== child.agent) return;
    const agent = label(child.agent ?? p.agent);
    if (!agent || child.detached) continue;
    const status = typeof p.status === "string" && ["running", "completed", "failed", "pending", "rejected", "stopped", "paused", "detached"].includes(p.status)
      ? p.status : envelope.type === "tool_execution_update" || !Number.isSafeInteger(child.exitCode)
      ? undefined : child.exitCode === 0 ? "completed" : "failed";
    const currentTool = status === "running" ? label(p.currentTool) : undefined;
    const count = p.toolCount ?? object(child.progressSummary).toolCount;
    const toolCount = typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
    const tools = Array.isArray(child.toolCalls) && child.toolCalls.length
      ? child.toolCalls.slice(-8).map(call => toolTitle(object(call).text))
      : Array.isArray(p.recentTools) ? p.recentTools.slice(-8).map(call => label(object(call).tool)) : [];
    const output = Array.isArray(p.recentOutput) ? p.recentOutput.slice(-8).filter(line => typeof line === "string" && line.length < 4096) : [];
    const recent = preview(output.join("\n"), 1024);
    const finalOutput = child.outputMode !== "file-only" && status === "completed" ? preview(child.finalOutput, 2048) : undefined;
    projected.push({ index, agent, progress: { status, currentTool, toolCount, recentOutput: recent ? [recent] : [] },
      toolCalls: tools.filter(Boolean).map(text => ({ text })), finalOutput });
  }
  if (projected.length) return { mode: mode === "workflow" ? "parallel" : mode, results: projected.sort((a, b) => a.index - b.index) };
}
