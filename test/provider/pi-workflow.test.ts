import { expect, test } from "bun:test";
import { appendFile, chmod, link, mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sessionDirName } from "../../src/cli-history-identity.ts";
import { providerControl } from "../../src/provider/controls.ts";
import { PiWorkflow } from "../../src/provider/pi-workflow.ts";

const onLinux = test.skipIf(process.platform !== "linux");
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const text = (text: string) => ({ type: "text", text });
const message = (role: string, ...content: unknown[]) => ({ type: "message", message: { role, content } });

async function fixture() {
  const profile = await mkdtemp(join(tmpdir(), "pi-child-"));
  const cwd = join(profile, "workspace");
  const path = join(profile, "sessions", sessionDirName(cwd), "parent.jsonl");
  const parent = { type: "session", id: crypto.randomUUID(), cwd, version: 3, timestamp: new Date().toISOString() };
  const source = { path, id: parent.id, cwd };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, jsonl([parent]));
  const tasks = ["a", "b"].map(task => ({ task, agent: "delegate" }));
  const runs = await Promise.all(tasks.map(async ({ task, agent }, i) => {
    const runId = crypto.randomUUID();
    const sessionFile = join(path.slice(0, -6), runId, "run-0", "session.jsonl");
    const child = { childId: "task-" + (i + 1), agent, state: "running", runId, sessionFile };
    const header = { ...parent, id: Bun.randomUUIDv7(), parentSession: path };
    const lines = [message("system", text("private-system")), message("user", text("Task: " + task)),
      message("assistant", { type: "thinking", thinking: "private-thought" },
        { type: "toolCall", id: task, name: "bash", arguments: { command: "echo " + task, auth: "private-auth" } })];
    await mkdir(dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, jsonl([header, ...lines]));
    return { child, header, lines, file: sessionFile };
  }));
  const call = { toolName: "subagent", toolCallId: "batch" };
  const start = { ...call, type: "tool_execution_start", args: { tasks, async: false } };
  function approve(reader: PiWorkflow, i: number) {
    const launch = { toolCallId: "batch/" + (i + 1), toolName: "subagent_launch", parentToolCallId: "batch" };
    reader.observe({ ...launch, type: "tool_execution_start",
      args: { workflowRunId: "batch", key: runs[i].child.childId, cwd, ...tasks[i] } });
    reader.observe({ ...launch, type: "tool_execution_end", result: { details: tasks[i] }, isError: false });
  }
  const snapshot = (children: unknown[] = runs.map(r => r.child).reverse()) =>
    ({ ...call, type: "tool_execution_update", partialResult: { details: { mode: "workflow", runId: "batch",
      workflowChildren: { version: 1, parentToolCallId: "batch", workflowRunId: "batch", children } } } });
  const reader = new PiWorkflow(profile, source);
  reader.observe(start);
  approve(reader, 0);
  approve(reader, 1);
  reader.observe(snapshot());
  return { profile, source, reader, path, parent, start, approve, snapshot, runs,
    [Symbol.asyncDispose]: async () => { await rm(profile, { recursive: true, force: true }); } };
}

onLinux("Pi workflow live journal separates sibling calls, redacts private fields and follows completed appends", async () => {
  await using f = await fixture();
  const read = (index: number) => f.reader.read("batch", index);
  expect(await read(0)).toMatchObject({ entries: [{ role: "user", text: "Task: a" }, { role: "toolCall", tool: "bash" }] });
  expect(JSON.stringify(await read(0))).not.toContain("private");
  const reply = { type: "message", message: { role: "toolResult", toolName: "bash", toolCallId: "b",
    content: [text("Bravo password=private-key")], details: { secret: "private-details" } } };
  await appendFile(f.runs[1].file, jsonl([reply, message("assistant", text("Bravo done"))]) + '{"type":');
  expect(await read(1)).toMatchObject({ entries: [{ role: "user", text: "Task: b" }, { role: "toolCall", tool: "bash" },
    { role: "toolResult", tool: "bash" }, { role: "assistant", text: "Bravo done" }] });
  expect(JSON.stringify(await read(1))).not.toContain("private");
  expect(JSON.stringify(await read(0))).not.toContain("Bravo");
  await appendFile(f.runs[0].file, jsonl(Array.from({ length: 40 }, () => message("assistant", text("a".repeat(3000))))));
  const page = await read(0);
  expect(page.truncated).toBe(true);
  expect(page.entries).toHaveLength(32);
});

onLinux("Pi workflow reads need a live matched approval, not browser paths, detached events or session history", async () => {
  await using f = await fixture();
  const reader = new PiWorkflow(f.profile, f.source);
  const check = async () => expect(await reader.read("batch", 0)).toEqual({ entries: [] });
  reader.observe(f.snapshot());
  await check();
  reader.observe(f.start);
  reader.observe(f.snapshot());
  await check();
  f.approve(reader, 0);
  const row = f.runs[0].child;
  for (const patch of [{ sessionFile: f.runs[1].file }, { agent: "other" }, { runId: "../" }, { detached: true }]) {
    reader.observe(f.snapshot([{ ...row, ...patch }]));
    await check();
  }
  reader.observe({ type: "agent_settled" });
  reader.observe(f.snapshot());
  await check();
  expect(await f.reader.read("other", 0)).toEqual({ entries: [] });
  expect(await f.reader.read("batch", 2)).toEqual({ entries: [] });
  const input = { action: "piChildTranscript", callId: "batch", index: 0 };
  expect(providerControl.safeParse(input).success).toBe(true);
  for (const patch of [{ path: row.sessionFile }, { runId: row.runId }, { index: 32 }, { index: -1 }]) {
    expect(providerControl.safeParse({ ...input, ...patch }).success).toBe(false);
  }
});

onLinux("Pi workflow rejects mismatched owner headers, task substitution, links and replaced journals", async () => {
  await using f = await fixture();
  const { file, header, lines } = f.runs[0];
  const read = () => f.reader.read("batch", 0);
  const denied = async () => expect(await read()).toEqual({ entries: [] });
  for (const patch of [{ parentSession: f.path + ".other" }, { cwd: f.source.cwd + "-other" }, { version: 2 }, { id: f.parent.id }]) {
    await writeFile(file, jsonl([{ ...header, ...patch }, ...lines]));
    await denied();
  }
  await writeFile(file, jsonl([header, ...f.runs[1].lines]));
  await denied();
  await writeFile(file, jsonl([header, ...lines]));
  await writeFile(f.path, jsonl([{ ...f.parent, id: crypto.randomUUID() }]));
  await denied();
  await writeFile(f.path, jsonl([f.parent]));
  await chmod(file, 0o666);
  await denied();
  await chmod(file, 0o644);
  const other = join(f.profile, "elsewhere");
  await link(file, other);
  await denied();
  await unlink(file);
  await symlink(other, file);
  await denied();
  await unlink(file);
  await rename(other, file);
  const dir = dirname(file);
  await rename(dir, other);
  await symlink(other, dir);
  await denied();
  await unlink(dir);
  await rename(other, dir);
  expect((await read()).entries).toHaveLength(2);
  await rename(file, other);
  await writeFile(file, jsonl([header, ...lines]));
  await denied();
});
