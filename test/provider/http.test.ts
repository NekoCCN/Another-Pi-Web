import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { array, record } from "../../src/protocol.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";

test.skipIf(!Bun.which("pi"))("HTTP exposes real Pi sessions, settings, messages, model selection, history and handoff", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const { api, bootstrap } = app;
  try {
    expect(bootstrap).toMatchObject({ provider: "pi", engine: { online: true }, workspaces: [f.cwd] });
    const { session } = await api("sessions", { cwd: f.cwd, name: "交互回归" });
    const path = "sessions/" + String(record(session).id);
    expect(record(session).name).toBe("交互回归");
    expect(await api(path + "/provider")).toMatchObject({ bridge: true, mode: "standard" });
    expect(await api(path + "/provider-settings", { mode: "plan", autoRetry: false }))
      .toMatchObject({ mode: "plan", autoRetry: false });
    expect(await api(path + "/provider-actions", { action: "reload" })).toMatchObject({ reloaded: true });
    expect(await api(path + "/provider-actions", { action: "shell" }, 400)).toHaveProperty("code");
    const options = await api(path + "/options");
    expect(JSON.stringify(options)).toContain("reasoner");
    await api(path + "/actions", { action: "model", provider: "loopback", modelId: "simple" });
    const incoming = f.next("request");
    const response = await api(path + "/actions", { action: "prompt", message: "请给计划", clientMessageId: crypto.randomUUID() });
    expect(response.result).toMatchObject({ disposition: "started" });
    expect((await incoming).model).toBe("simple");
    expect(JSON.stringify(f.requests[0].messages)).toContain("Planning mode");
    const assistant = async () => {
      for (let i = 0; i < 40; i++) {
        const last = JSON.stringify(await api(path + "/last-assistant"));
        if (last.includes("你好，Pi!")) return true;
        await Bun.sleep(25);
      }
      return false;
    };
    expect(await assistant()).toBe(true);
    const transcript = await api(path);
    expect(JSON.stringify(transcript)).toContain("请给计划");
    expect(JSON.stringify(transcript)).not.toContain("bridge-fixture");
    expect(array((await api("sessions")).sessions)).toHaveLength(1);
    const release = await api(path + "/handoff", {});
    expect(String(release.command)).toContain("pi");
    const history = await api("cli-history");
    expect(array(history.sessions)).toHaveLength(1);
    const historyID = record(array(history.sessions)[0]).id;
    const resume = await api("cli-history/" + String(historyID) + "/resume", {});
    expect(record(resume.session).name).toBe("交互回归");
    expect(f.requests).toHaveLength(1);
  } finally { await app.stop(); await f.close(); }
}, 25_000);

test.skipIf(!Bun.which("pi"))("Real Pi through browser events answers questions, confirms tools and scopes file receipts", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const { api, url } = app;
  try {
    const file = "private payload 中文";
    await writeFile(join(f.cwd, "report.txt"), file);
    const { session } = await api("sessions", { cwd: f.cwd });
    const path = "sessions/" + String(record(session).id);
    await api(path + "/provider-settings", { askBeforeTools: true });
    const surface = { version: 2, title: "Counts", summary: "Two", blocks: [{ type: "text", text: "Two" }] };
    f.replies.push(
      { tool: "ask_user_question", args: { question: "Send the report?", options: ["Yes", "No"] } },
      { tool: "send_file", args: { path: "report.txt" } }, { tool: "render_genui", args: surface }, "Delivered"
    );
    const stream = await fetch(new URL("/api/events", url), { signal: AbortSignal.timeout(12_000) });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    const frames: Record<string, unknown>[] = [];
    try {
      await api(path + "/actions", { action: "prompt", message: "Show the report" });
      let partial = "";
      while (!frames.some(event => event.type === "agent_settled")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Event stream ended too early");
        const events = (partial + chunk.value).split("\n\n");
        partial = events.pop()!;
        for (const frame of events) {
          const data = frame.split("\n").find(line => line.startsWith("data: "));
          if (!data) continue;
          const event = record(JSON.parse(data.slice(6)));
          frames.push(event);
          if (event.type !== "extension_ui_request" || event.method === "notify") continue;
          expect(event.sessionId).toBe(record(session).id);
          const pending = array(record((await api(path)).state).pendingDialogs);
          expect(pending.map(dialog => record(dialog).id)).toContain(event.id);
          await api(path + "/actions", { action: "answer", requestId: event.id,
            ...(event.method === "select" ? { value: "Yes" } : { confirmed: true }) });
        }
      }
    } finally { await reader.cancel(); }
    expect(frames.filter(event => event.type === "extension_ui_request").map(event => event.method))
      .toEqual(["select", "confirm", "confirm"]);
    const visible = array((await api(path)).messages).map(record);
    const result = visible.find(row => row.role === "toolResult" && row.toolName === "send_file");
    expect(result?.isError).toBe(false);
    const receipt = record(JSON.parse(String(record(array(result?.content)[0]).text)));
    expect(receipt).toMatchObject({ name: "report.txt", size: Buffer.byteLength(file) });
    expect(visible.some(row => record(row.genui).title === surface.title)).toBe(true);
    expect(frames.some(event => record(record(event.result).genui).title === surface.title)).toBe(true);
    expect(JSON.stringify([visible, frames, f.requests])).not.toContain(file);
    expect(f.bridgeRequests).toHaveLength(0);
    const download = "/api/" + path + "/attachments/" + String(receipt.id);
    const attachment = await fetch(new URL(download, url));
    expect(attachment.status).toBe(200);
    expect(await attachment.text()).toBe(file);
    const other = record((await api("sessions", { cwd: f.cwd })).session);
    expect((await fetch(new URL("/api/sessions/" + String(other.id) + "/attachments/" + String(receipt.id), url))).status).toBe(404);
    expect(f.requests).toHaveLength(4);
  } finally { await app.stop(); await f.close(); }
}, 25_000);
