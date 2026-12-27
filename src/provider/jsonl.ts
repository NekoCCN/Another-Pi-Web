import { lstat } from "node:fs/promises";
import { z } from "zod";
import { CLI_HISTORY_LIMITS } from "../cli-history.ts";
import { entryId, record, WebError, type WireObject } from "../protocol.ts";
import { loadBranchSource } from "../session-branches.ts";
import { header } from "./journal.ts";

export const MAX_JOURNAL_BYTES = CLI_HISTORY_LIMITS.maxFileBytes;
export const tooLarge = () => new WebError(413, "journal_too_large", "Pi 日志超过 8 MiB，或记录超过 65,536 条。");
const invalid = () => new WebError(400, "journal_invalid", "需要完整的 Pi v3 JSONL，请检查记录、消息格式和父节点。");
const mismatch = () => new WebError(409, "journal_mismatch", "Pi 内存与磁盘记录不一致，请等待写入完成后重新检查。");
const rowsLimit = 65_536;
const text = z.string();
const name = text.min(1).max(512).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const timestamp = text.max(64).refine(value => /^\d{4}-\d{2}-\d{2}T/u.test(value) && Number.isFinite(Date.parse(value)));
const session = z.object({ type: z.literal("session"), version: z.literal(3), timestamp,
  id: text.max(200).regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u), cwd: text.min(1).max(4096) });
const base = z.object({ type: name, id: entryId, parentId: entryId.nullable(), timestamp });
const usage = z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number(),
  totalTokens: z.number(), cost: z.object({ total: z.number() }) });
const paragraph = z.object({ type: z.literal("text"), text });
const image = z.object({ type: z.literal("image"), mimeType: name, data: text });
const resultBlocks = z.array(z.discriminatedUnion("type", [paragraph, image])).max(16_384);
const assistantBlocks = z.array(z.discriminatedUnion("type", [
  paragraph,
  z.object({ type: z.literal("thinking"), thinking: text }),
  z.object({ type: z.literal("toolCall"), id: name, name, arguments: z.object({}) }),
])).max(16_384);
const content = z.union([text, resultBlocks]);
const system = z.object({ role: z.literal("system"), content: z.union([text, z.array(paragraph)]),
  sections: z.record(text, text.nullable()).optional(),
  toolsAdded: z.array(z.object({ name })).optional(), toolsRemoved: z.array(z.object({ name })).optional() });
const message = z.discriminatedUnion("role", [
  system,
  z.object({ role: z.literal("user"), content }),
  z.object({ role: z.literal("assistant"), content: assistantBlocks, api: name, model: name, provider: name, usage,
    stopReason: z.enum(["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]) }),
  z.object({ role: z.literal("toolResult"), toolCallId: name, toolName: name, content: resultBlocks, isError: z.boolean(), usage: usage.optional() }),
  z.object({ role: z.literal("bashExecution"), command: text, output: text }),
  z.object({ role: z.literal("custom"), customType: name, content, display: z.boolean() }),
  z.object({ role: z.literal("branchSummary"), summary: text }),
  z.object({ role: z.literal("compactionSummary"), summary: text }),
]);
const entry = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message"), message }),
  z.object({ type: z.literal("model_change"), provider: name, modelId: name }),
  z.object({ type: z.literal("thinking_level_change"), thinkingLevel: name }),
  z.object({ type: z.literal("usage"), kind: name, provider: name, model: name, usage }),
  z.object({ type: z.literal("compaction"), firstKeptEntryId: entryId, summary: text, tokensBefore: z.number(),
    systemMessage: system.optional(), usage: usage.optional() }),
  z.object({ type: z.literal("context_edit"), targetId: entryId, replacement: z.object({ content: content.or(assistantBlocks) }).nullable() }),
  z.object({ type: z.literal("branch_summary"), fromId: entryId.nullable(), summary: text, usage: usage.optional() }),
  z.object({ type: z.literal("custom"), customType: name }),
  z.object({ type: z.literal("custom_message"), customType: name, content, display: z.boolean() }),
  z.object({ type: z.literal("label"), targetId: entryId, label: text.optional() }),
  z.object({ type: z.literal("session_info"), name: text.optional() }),
]);

function inspect(entries: unknown[]) {
  if (entries.length > rowsLimit) throw tooLarge();
  const byId = new Map<string, { id: string; parentId: string | null; raw: unknown }>();
  const leaves = new Set<string>();
  let last: string | null = null, messages = 0, tools = 0, compactions = 0, extensions = 0, title = "";
  for (const raw of entries) {
    const shape = base.safeParse(raw), parsed = entry.safeParse(raw);
    if (!shape.success || !parsed.success) throw invalid();
    const { id, parentId } = shape.data, row = parsed.data;
    if (byId.has(id) || (parentId !== null && !byId.has(parentId))) throw invalid();
    if (row.type === "context_edit") {
      const source = record(byId.get(row.targetId)?.raw);
      const role = record(source.message).role;
      if (source.type !== "custom_message" && (source.type !== "message" || !["user", "assistant", "toolResult"].includes(String(role)))) throw invalid();
    }
    if (row.type === "compaction") {
      if (row.firstKeptEntryId !== id && !byId.has(row.firstKeptEntryId)) throw invalid();
      compactions++;
    }
    if (row.type === "session_info") title = (row.name ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, 86);
    if (row.type === "custom" || row.type === "custom_message") extensions++;
    if (row.type === "message") {
      if (!Number.isSafeInteger(record(record(raw).message).timestamp)) throw invalid();
      if (row.message.role === "user" || row.message.role === "assistant") messages++;
      if (row.message.role === "toolResult" || row.message.role === "bashExecution") tools++;
    }
    if (parentId) leaves.delete(parentId);
    leaves.add(id);
    byId.set(id, { id, parentId, raw });
    last = id;
  }
  return { byId, last, summary: { title, entries: byId.size, branches: leaves.size, messages, tools, compactions, extensions } };
}

function json(value: unknown) {
  try { return JSON.stringify(value); } catch { throw invalid(); }
}

export function branchText(entries: unknown[]) {
  const paragraphs: string[] = [];
  const edits = new Map<unknown, unknown>();
  for (const raw of entries) {
    const entry = record(raw);
    if (entry.type === "context_edit") edits.set(entry.targetId, record(entry.replacement).content);
  }
  let size = 0;
  for (const raw of entries) {
    const entry = record(raw);
    if (entry.type !== "message") continue;
    const { role, content: original } = record(entry.message);
    const content = edits.has(entry.id) ? edits.get(entry.id) : original;
    if (role !== "assistant" && role !== "user") continue;
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.map(record).filter(part => part.type === "text" && typeof part.text === "string").map(part => part.text).join("\n") : "";
    if (!text.trim()) continue;
    const paragraph = (role === "assistant" ? "## Pi\n\n" : "## User\n\n") + text + "\n\n";
    if ((size += Buffer.byteLength(paragraph)) > MAX_JOURNAL_BYTES) throw tooLarge();
    paragraphs.push(paragraph);
  }
  if (!paragraphs.length) throw new WebError(409, "empty_export", "当前分支还没有可分享的正文。");
  return { markdown: paragraphs.join("") };
}

/** Pi 1.8 exportSessionToJsonl writes the active path with a fresh v3
 * header. get_entries also allows exporting the complete append order. */
export async function inspectJsonl(source: { id: string; cwd: string; path: string },
  read: () => Promise<WireObject>, scope?: "branch" | "all" | "text"): Promise<WireObject> {
  const stat = await lstat(source.path).catch(() => undefined);
  if (!stat) throw mismatch();
  if (stat.size > MAX_JOURNAL_BYTES) throw tooLarge();
  const { transcript } = await loadBranchSource({ cwd: source.cwd, sourcePath: source.path, nativeSessionId: source.id });
  const { entries, leafId } = await read();
  if (!Array.isArray(entries) || entries.length !== transcript.entries.size) throw mismatch();
  const { byId, last, summary } = inspect(entries);
  const disk = transcript.body.split("\n").filter(line => line.trim());
  if (entries.some((row, i) => json(row) !== json(JSON.parse(disk[i])))) throw mismatch();
  const branch: unknown[] = [];
  for (let id = leafId; id !== null;) {
    const node = typeof id === "string" && byId.get(id);
    if (!node) throw mismatch();
    branch.push(node.raw);
    id = node.parentId;
  }
  const stats = { ...summary, bytes: stat.size, branchEntries: branch.length, latest: last === leafId };
  if (!scope) return stats;
  if (scope === "text") return branchText(branch.reverse());
  const selected = scope === "branch" ? branch.reverse() : entries;
  const data = [header(source.id, source.cwd), ...selected].map(json).join("\n") + "\n";
  if (Buffer.byteLength(data) > MAX_JOURNAL_BYTES) throw tooLarge();
  return { ...stats, data };
}

/** The upload never supplies a path or session ID for publication. Keep
 * historical entries but override any imported Web tool permissions. */
export function prepareJsonl(bytes: Uint8Array, cwd: string) {
  if (bytes.length > MAX_JOURNAL_BYTES) throw tooLarge();
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd();
    const lines = source.split("\n", rowsLimit + 2);
    if (lines.length > rowsLimit + 1) throw tooLarge();
    const original = session.parse(JSON.parse(lines[0]));
    if (original.cwd !== cwd) throw new WebError(409, "journal_wrong_workspace", "日志的原工作目录与当前会话不一致。");
    const entries = lines.slice(1).map(line => JSON.parse(line, (key, value) => {
      if (key === "__proto__" || (typeof value === "number" && !Number.isFinite(value))) throw invalid();
      return value;
    }));
    const { last, summary } = inspect(entries);
    if (summary.entries + 2 > rowsLimit) throw tooLarge();
    const id = crypto.randomUUID();
    const first = header(id, cwd);
    const access = { type: "custom", id: crypto.randomUUID(), parentId: last, timestamp: first.timestamp,
      customType: "another-pi-web.settings", data: { mode: "read", askBeforeTools: true } };
    const info = { type: "session_info", id: crypto.randomUUID(), parentId: access.id, timestamp: first.timestamp,
      name: "导入副本 · " + (summary.title || original.id.slice(0, 24)) + " · " + id.slice(0, 8) };
    const output = Buffer.from([json(first), ...lines.slice(1), json(access), json(info)].join("\n") + "\n");
    if (output.length > MAX_JOURNAL_BYTES) throw tooLarge();
    return { id, output, name: info.name, summary: { ...summary, sourceId: original.id, bytes: bytes.length } };
  } catch (error) {
    if (error instanceof WebError) throw error;
    throw invalid();
  }
}
