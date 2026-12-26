import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { inventory, providerControl } from "../../src/provider/controls.ts";
import { Provider } from "../../src/provider/index.ts";
import { PartialMessage } from "../../src/provider/stream.ts";

test("Probe uses the configured script and isolated home, rejects a missing or unrelated executable", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-launch-")));
  const script = join(root, "fixture.mjs");
  const env = { HOME: root, PATH: process.env.PATH, TMPDIR: root };
  const runner = (file: string, ...args: string[]) =>
    new Provider([file, ...args, "--mode", "rpc"], root, () => {}, () => {}, env);
  try {
    const missing = runner(join(root, "missing"));
    await expect(missing.request("get_protocol_info")).rejects.toMatchObject({ code: "engine_unavailable" });
    await missing.stop();
    const active = runner(process.execPath, script);
    expect(active.env.PI_CODING_AGENT_DIR).toBe(join(root, ".pi", "agent"));
    await writeFile(script, 'console.log("Unrelated 1.2.3")');
    await expect(active.request("get_protocol_info")).rejects.toMatchObject({ code: "engine_unavailable" });
    await writeFile(script, 'if(process.argv.at(-1)==="--version" && process.env.PI_OFFLINE==="1") console.log("1.8.0")');
    expect(await active.request("get_protocol_info")).toMatchObject({ protocolVersion: 1, serverVersion: "1.8.0" });
    await active.stop();
    await expect(active.request("list_sessions")).rejects.toMatchObject({ code: "engine_unavailable" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Delta-only streams retain independent text, thinking and tool blocks until authoritative end", () => {
  const stream = new PartialMessage();
  const update = (type: string, contentIndex: number, extra: WireObject = {}) =>
    stream.receive({ type: "message_update", assistantMessageEvent: { type, contentIndex, ...extra } });
  expect(update("text_delta", 0, { delta: "unbound" })).toBeUndefined();
  expect(stream.receive({ type: "message_start", message: { role: "assistant", content: [] } })?.streaming).toBe(true);
  update("thinking_start", 0);
  update("thinking_delta", 0, { delta: "partial" });
  update("thinking_end", 0, { content: "complete" });
  update("text_start", 1);
  const immutable = update("text_delta", 1, { delta: "你好" });
  update("text_delta", 1, { delta: "，Pi" });
  expect(array(record(immutable?.message).content)[1]).toEqual({ type: "text", text: "你好" });
  update("toolcall_start", 2, { id: "read-1", toolName: "read" });
  expect(update("toolcall_delta", 2, { delta: '{"path":' })).toBeUndefined();
  const partial = update("toolcall_delta", 2, { delta: '"a.txt"}' });
  expect(record(partial?.message).content).toEqual([
    { type: "thinking", thinking: "complete" }, { type: "text", text: "你好，Pi" },
    { type: "toolCall", id: "read-1", name: "read", arguments: { path: "a.txt" } },
  ]);
  const toolCall = { type: "toolCall", id: "read-1", name: "read", arguments: { path: "final.txt" } };
  expect(array(record(update("toolcall_end", 2, { toolCall })?.message).content)[2]).toEqual(toolCall);
  expect(update("text_delta", 500_000, { delta: "outside" })).toBeUndefined();
  const final = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final" }] } };
  expect(stream.receive(final)).toEqual(final);
  expect(update("text_delta", 1, { delta: "late" })).toBeUndefined();
});

test("Provider inventory accepts only bounded public labels, flags and counts", () => {
  const row = { id: "test", name: "Profile", models: 2, available: 1, active: true,
    configured: true, source: "environment", oauth: false } as const;
  const privateFields = { label: "secret", url: "private", apiKey: "secret", headers: { Authorization: "secret" } };
  const projected = inventory.parse({
    ...privateFields, providers: [{ ...row, ...privateFields }, { ...row, id: "bad\nid" }],
    tools: [{ ...privateFields, name: "read", active: true, builtin: true, exposure: "direct" }],
    extensions: [{ ...privateFields, name: "example", enabled: true }], skills: ["weather", "bad\nvalue"],
  });
  expect(projected.providers).toEqual([row]);
  expect(projected.skills).toEqual(["weather"]);
  expect(JSON.stringify(projected)).not.toContain("secret");
  expect(JSON.stringify(projected)).not.toContain("private");
  expect(providerControl.safeParse({ action: "bash", command: "printf hello", confirm: true }).success).toBe(false);
  expect(providerControl.safeParse({ action: "login", apiKey: "secret" }).success).toBe(false);
});
