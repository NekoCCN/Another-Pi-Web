import { createHash } from "node:crypto";
import { join } from "node:path";
import { readPiWorkflowJournal } from "../cli-history-profile.ts";
import { projectChildMessage } from "../native-runtime-child-journal.ts";
import { piSubagentDetails } from "../pi-subagent-progress.ts";
import { array, record, type WireObject } from "../protocol.ts";

type Source = { path: string; id: string; cwd: string };
type Child = {
  agent: string; task: string; launch?: string; approved?: boolean; run?: string; key?: string;
  pending?: Promise<WireObject>;
};
type Call = { children: Child[]; started: number; closed?: boolean };
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const taskDigest = (value: unknown) => typeof value === "string" && value && value.length <= 64_000
  ? digest("Task: " + value) : undefined;
const name = (s: unknown) => typeof s === "string" && /^[\w.-]{1,80}$/u.test(s) &&
  !/^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/iu.test(s) ? s : "";
const empty = () => ({ entries: [] });

function project(data: NonNullable<Awaited<ReturnType<typeof readPiWorkflowJournal>>>, child: Child) {
  if (child.key && child.key !== data.key) return empty();
  // pi-subagents 0.91 begins a fresh run with exactly one "Task: ..." prompt.
  // Don't display injected contexts, inherited conversations or private roles.
  const lines = (s: string) => s.split("\n").slice(1, -1);
  const message = (line: string) => {
    const row = record(JSON.parse(line));
    return row.type === "message" ? record(row.message) : {};
  };
  const first = lines(data.head).map(message).find(m => m.role !== undefined && m.role !== "system");
  const prompt = array(first?.content), block = record(prompt[0]);
  if (first?.role !== "user" || prompt.length !== 1 || block.type !== "text" ||
      typeof block.text !== "string" || digest(block.text) !== child.task) return empty();
  child.key = data.key;
  const entries: WireObject[] = [];
  let truncated = data.truncated;
  function add(role: string, text: string, tool?: string, failed?: boolean) {
    if (!text && !tool) return;
    if (text.length > 2048) { text = text.slice(0, 2048) + "…"; truncated = true; }
    entries.push({ role, text, ...(tool && { tool }), ...(failed && { failed }) });
    if (entries.length > 32) { entries.shift(); truncated = true; }
  }
  for (const line of lines(data.tail)) {
    const raw = message(line);
    if (raw.role === "user") {
      const content = array(raw.content), item = record(content[0]);
      if (content.length !== 1 || item.type !== "text" || item.text !== block.text) continue;
    } else if (raw.role !== "assistant" && raw.role !== "toolResult") continue;
    const { row } = projectChildMessage(raw);
    if (!row) continue;
    if (row.truncated) truncated = true;
    const parts = typeof row.content === "string" ? [{ type: "text", text: row.content }] : array(row.content).map(record);
    for (const part of parts) {
      if (part.type === "text" && typeof part.text === "string") {
        add(raw.role, part.text, raw.role === "toolResult" ? name(row.toolName) : undefined, row.isError === true);
      } else if (part.type === "toolCall" && raw.role === "assistant" && name(part.name)) {
        add("toolCall", part.arguments === undefined ? "" : JSON.stringify(part.arguments), name(part.name));
      }
    }
  }
  return { entries, truncated };
}

// A session-local capability table. History replay, message text and HTTP
// payloads can never register a path. Only foreground tasks[] plus their
// nested plugin launch approvals and matching workflow snapshots qualify.
export class PiWorkflow {
  readonly #calls = new Map<string, Call>();
  constructor(private readonly profile: string, private readonly source: Source) {}

  observe(event: WireObject) {
    if (event.type === "agent_settled") {
      for (const call of this.#calls.values()) call.closed = true;
      return;
    }
    const { toolCallId: id, toolName, type } = event;
    if (typeof id !== "string" || !id || id.length > 256) return;
    if (toolName === "subagent_launch" && typeof event.parentToolCallId === "string") {
      const call = this.#calls.get(event.parentToolCallId);
      if (!call || call.closed) return;
      const args = record(event.args);
      if (type === "tool_execution_start" && args.workflowRunId === event.parentToolCallId && args.cwd === this.source.cwd) {
        const child = call.children.find((_, i) => args.key === "task-" + (i + 1));
        if (child && !child.launch && child.agent === args.agent && child.task === taskDigest(args.task)) child.launch = id;
      } else if (type === "tool_execution_end" && event.isError === false) {
        const child = call.children.find(c => c.launch === id);
        const details = record(record(event.result).details);
        if (child && child.agent === details.agent && child.task === taskDigest(details.task)) child.approved = true;
      }
      return;
    }
    if (toolName !== "subagent" || event.parentToolCallId) return;
    if (type === "tool_execution_start") {
      if (this.#calls.delete(id)) return;
      const args = record(event.args), tasks = array(args.tasks);
      if (!tasks.length || tasks.length > 32 || args.async === true || args.background) return;
      const children: Child[] = [];
      for (const raw of tasks) {
        const row = record(raw), task = taskDigest(row.task), agent = name(row.agent);
        if (!agent || !task) return;
        children.push({ agent, task });
      }
      if (this.#calls.size >= 16) this.#calls.delete(this.#calls.keys().next().value!);
      this.#calls.set(id, { children, started: Date.now() });
      return;
    }
    const call = this.#calls.get(id);
    if (!call || call.closed || (type !== "tool_execution_update" && type !== "tool_execution_end")) return;
    if (type === "tool_execution_end") call.closed = true;
    const result = record(event.partialResult ?? event.result), details = record(result.details);
    if (details.mode !== "workflow" || details.runId !== id || !piSubagentDetails(event, result)) return;
    for (const row of array(record(details.workflowChildren).children)) {
      const item = record(row), run = item.runId;
      if (typeof run !== "string" || !/^[0-9a-f-]{36}$/u.test(run)) continue;
      const child = call.children.find((_, i) => item.childId === "task-" + (i + 1));
      if (!child?.approved || child.agent !== item.agent || item.detached ||
          item.sessionFile !== join(this.source.path.slice(0, -6), run, "run-0", "session.jsonl")) continue;
      if (child.run && child.run !== run || call.children.some(c => c !== child && c.run === run)) {
        this.#calls.delete(id);
        return;
      }
      child.run = run;
    }
  }

  async read(callId: string, index: number): Promise<WireObject> {
    const call = this.#calls.get(callId), child = call?.children[index];
    if (!call || !child?.run) return empty();
    return child.pending ??= readPiWorkflowJournal(this.profile, this.source, child.run, call.started)
      .then(data => data && this.#calls.get(callId) === call ? project(data, child) : empty())
      .catch(empty).finally(() => { child.pending = undefined; });
  }
}
