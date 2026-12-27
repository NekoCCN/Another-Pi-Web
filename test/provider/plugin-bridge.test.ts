import { expect, test } from "bun:test";
import { link, mkdir, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { array, record } from "../../src/protocol.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";
import { file, install, prefix } from "./peer-fixture.ts";

const native = test.skipIf(!Bun.which("pi"));

native("peer catalog is local, bounded, read-only and content-checked at selection time", async () => {
  const f = await loopback();
  try {
    const { root, base, skill } = await install(f.root);
    const dir = join(root, "prompts");
    await mkdir(dir);
    const other = join(f.root, "outside.md");
    await file(other, "PRIVATE_MARKDOWN");
    await symlink(other, join(dir, "outside.md"));
    await link(other, join(dir, "hard.md"));
    await file(join(dir, "long.md"), "x".repeat(100_000));
    await symlink(dir, join(base, "skills", "linked"));
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const list = { action: "list", sessionId };
      const page = await app.api("plugin-bridge", list);
      const rows = array(page.items).map(record);
      expect(page.incomplete).toBe(true);
      expect(JSON.stringify(page)).not.toMatch(/SECRET_|PRIVATE_|outside|PEER_|"hard"|"long"/u);
      expect(JSON.stringify(page)).not.toContain(f.root);
      expect(rows.find(row => row.name === "lookup")?.alias).toStartWith(prefix + "_lookup_");
      expect(rows.find(row => row.name === "shell")?.reason).toBe("native");
      expect(rows.find(row => row.name === "login")?.reason).toBe("credentials");
      expect(rows.find(row => row.name === "blocked")?.reason).toBe("policy");
      expect(rows.find(row => row.name === "pathSecret")?.reason).toBe("credentials");
      expect(rows.filter(row => row.alias)).toHaveLength(3);
      expect((await app.api("plugin-bridge", { ...list, kind: "skill", search: "STUDIO" })).total).toBe(1);
      const id = rows.find(row => row.kind === "skill")!.id;
      const preview = { action: "preview", id, sessionId };
      expect(record((await app.api("plugin-bridge", preview)).item).body).toBe("PEER_SKILL_TEXT");
      const start = { action: "start", ids: [id], sessionId, confirmed: true };
      for (const input of [{ ...list, cwd: f.cwd }, { ...preview, id: skill }, { ...start, ids: [id, id] },
        { ...start, confirmed: false }, { ...start, headers: {} }, { ...start, url: "http://localhost" }]) {
        await app.api("plugin-bridge", input, 400);
      }
      await app.api("plugin-bridge", { ...start, ids: [rows.find(row => row.name === "shell")?.id] }, 409);
      const headers = { Origin: app.url.origin, "Content-Type": "application/json", "X-OmO-Token": String(app.bootstrap.token),
        "X-Forwarded-For": "127.0.0.1" };
      expect((await fetch(new URL("/api/plugin-bridge", app.url), { method: "POST", headers, body: JSON.stringify(list) })).status).toBe(403);
      await file(skill, "---\nname: visitor\ndescription: Changed\n---\nREPLACED");
      await app.api("plugin-bridge", preview, 409);
      await app.api("plugin-bridge", start, 409);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("confirmed skills and templates work in one fresh native session only", async () => {
  const f = await loopback();
  try {
    const { skill } = await install(f.root);
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const page = await app.api("plugin-bridge", { action: "list", sessionId });
      const ids = array(page.items).map(record).filter(row => row.alias && row.kind !== "mcp").map(row => row.id);
      expect(ids).toHaveLength(2);
      const start = { action: "start", ids, sessionId, confirmed: true };
      const created = record((await app.api("plugin-bridge", start, 201)).session);
      const path = "sessions/" + created.id;
      const invoke = (invocation: string) => ({ action: "command", invocation, arguments: '"two words" done' });
      const skillName = "$" + prefix + "-visitor", template = "/" + prefix + "-inspect";
      expect(JSON.stringify(await app.api(path + "/options"))).toContain(skillName);
      expect(JSON.stringify(await app.api(path + "/options"))).toContain(template);
      expect(JSON.stringify(await app.api(path + "/provider"))).toContain(prefix + "-visitor");
      await file(skill, "REPLACEMENT");
      for (const id of [sessionId, record((await app.api("sessions", { cwd: f.cwd })).session).id]) {
        for (const token of [skillName, template]) await app.api("sessions/" + id + "/actions", invoke(token), 400);
      }
      expect(f.requests).toHaveLength(0);
      for (const [token, expected] of [[skillName, "PEER_SKILL_TEXT"], [template, "PEER_TEMPLATE_TEXT: two words and done"]]) {
        const received = f.next("request");
        await app.api(path + "/actions", invoke(token));
        const data = JSON.stringify(await received);
        expect(data).toContain(expected);
        expect(data).not.toContain("REPLACEMENT");
        for (let i = 0; i < 50 && record((await app.api(path)).session).running; i++) await Bun.sleep(50);
      }
      await app.api(path + "/actions", { action: "close" });
      expect(f.requests).toHaveLength(2);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("manual-only skills are absent from model discovery until explicitly requested", async () => {
  const f = await loopback();
  try {
    const { base } = await install(f.root);
    const dir = join(base, "skills", "manual");
    await file(join(dir, "SKILL.md"), "---\nname: manual\ndescription: MANUAL_LABEL\n---\nMANUAL_TEXT");
    await file(join(dir, "agents", "openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const page = await app.api("plugin-bridge", { action: "list", sessionId, kind: "skill" });
      const row = array(page.items).map(record).find(item => item.name === "manual")!;
      expect(row.explicitOnly).toBe(true);
      const start = { action: "start", ids: [row.id], sessionId, confirmed: true };
      const created = record((await app.api("plugin-bridge", start, 201)).session);
      const path = "sessions/" + created.id;
      const command = { action: "command", invocation: "$" + prefix + "-manual", arguments: "test" };
      expect(JSON.stringify(await app.api(path + "/options"))).toContain(command.invocation);
      const received = f.next("request");
      await app.api(path + "/actions", { action: "prompt", message: "test" });
      expect(JSON.stringify(await received)).not.toMatch(/MANUAL_LABEL|MANUAL_TEXT|(?:pi|codex)-manual/u);
      for (let i = 0; i < 80 && record((await app.api(path)).session).running; i++) await Bun.sleep(50);
      const explicit = f.next("request");
      await app.api(path + "/actions", command);
      expect(JSON.stringify(await explicit)).toContain("MANUAL_TEXT");
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("portable MCP registration connects only after confirmation and carries no source credentials", async () => {
  const f = await loopback();
  const methods: string[] = [], auth: string[] = [];
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.headers.has("authorization")) auth.push("unexpected");
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = await request.json() as { id?: string; method: string; params?: { protocolVersion: string } };
    methods.push(method);
    if (id === undefined) return new Response(null, { status: 202 });
    const result = method === "initialize" ? { protocolVersion: params?.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "demo", version: "1" } } : method === "tools/list"
      ? { tools: [{ name: "peer_lookup", description: "Look up test data", inputSchema: { type: "object" } }] } : {};
    return Response.json({ jsonrpc: "2.0", id, result });
  } });
  try {
    const { base } = await install(f.root);
    const schemas = "https://agent-plugins.org/schemas/1.0.0/";
    await file(join(base, "plugin.json"), JSON.stringify({ $schema: schemas + "plugin.schema.json", name: "studio" }));
    await file(join(base, "mcp.json"), JSON.stringify({ $schema: schemas + "mcp.schema.json",
      mcpServers: { lookup: { type: "streamable-http", url: mock.url.href + "mcp" } } }));
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const page = await app.api("plugin-bridge", { action: "list", sessionId, kind: "mcp" });
      const { id, alias } = array(page.items).map(record).find(row => row.name === "lookup")!;
      expect(methods).toHaveLength(0);
      const created = record((await app.api("plugin-bridge", { action: "start", sessionId, confirmed: true, ids: [id] }, 201)).session);
      const path = "sessions/" + created.id;
      const status = async (path: string) => JSON.stringify(await app.api(path + "/provider"));
      for (let i = 0; i < 30 && !methods.includes("tools/list"); i++) {
        await status(path);
        await Bun.sleep(100);
      }
      expect(methods).toContain("initialize");
      expect(methods).toContain("tools/list");
      expect(await status(path)).toContain(String(alias));
      expect(await status("sessions/" + sessionId)).not.toContain(String(alias));
      expect(auth).toHaveLength(0);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { mock.stop(true); await f.close(); }
}, 30_000);

native("Pi rejects a shadowed peer command on open, reload and send and recovers once the collision is gone", async () => {
  const f = await loopback();
  try {
    await install(f.root);
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const page = await app.api("plugin-bridge", { action: "list", sessionId });
      const ids = array(page.items).map(record).filter(row => row.alias && row.kind !== "mcp").map(row => row.id);
      const start = { action: "start", ids, sessionId, confirmed: true };
      const local = join(f.profile, "prompts", "codex-inspect.md");
      const parked = join(f.root, "disabled.md");
      await file(local, "SHADOWED_TEXT");
      expect((await app.api("plugin-bridge", start, 409)).code).toBe("plugin_conflict");
      await rename(local, parked);
      const path = "sessions/" + record((await app.api("plugin-bridge", start, 201)).session).id;
      const reload = (status: number) => app.api(path + "/provider-actions", { action: "reload" }, status);
      await rename(parked, local);
      expect((await reload(409)).code).toBe("plugin_conflict");
      const command = { action: "command", invocation: "/codex-inspect", arguments: "test" };
      for (const action of [command, { action: "prompt", message: "/codex-inspect" }]) {
        expect((await app.api(path + "/actions", action, 409)).code).toBe("plugin_conflict");
      }
      expect(f.requests).toHaveLength(0);
      await rename(local, parked);
      expect((await reload(200)).reloaded).toBe(true);
      const incoming = f.next("request");
      await app.api(path + "/actions", command);
      const text = JSON.stringify(await incoming);
      expect(text).toContain("PEER_TEMPLATE_TEXT");
      expect(text).not.toContain("SHADOWED_TEXT");
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);
