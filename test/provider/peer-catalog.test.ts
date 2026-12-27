import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PeerPlugins, pluginBridge } from "../../src/plugin-bridge.ts";
import { peerCatalog } from "../../src/peer-catalog.ts";
import { expandTemplate } from "../../src/plugin-template.ts";
import { sessionKey } from "../../src/protocol.ts";
import { file, install } from "./peer-fixture.ts";

test("templates expand arguments once, preserve quoted text and bound expansion", () => {
  expect(expandTemplate("$1 / $2 / $@ / $ARGUMENTS", '"api v1" "$1"')).toBe("api v1 / $1 / api v1 $1 / api v1 $1");
  expect(expandTemplate("$" + "{3:-fallback} $" + "{@:2:2}", "one two three four")).toBe("three two three");
  expect(expandTemplate("$" + "{1:-default}", "")).toBe("default");
  expect(expandTemplate("$2 $FOCUS $1", "isn't FOCUS=\"new files\"")).toBe("FOCUS=new files new files isn't");
  expect(expandTemplate("$1", '"incomplete data')).toBe('"incomplete data');
  expect(() => expandTemplate("$1", "a".repeat(20_000))).toThrow();
  expect(() => expandTemplate("$@".repeat(200), "a".repeat(1000))).toThrow();
});

test("portable reference files are reviewed, pinned and cleaned up with the skill", async () => {
  const home = await mkdtemp(join(tmpdir(), "peer-test-"));
  try {
    const { base, skill } = await install(home);
    const dir = join(base, "skills", "visitor");
    const saved = join(dir, "references", "check.md");
    await file(saved, "ORIGINAL");
    await file(join(dir, "docs", "guide.txt"), "GUIDE");
    await file(join(dir, "references", "private.txt"), "NOT_REFERENCED");
    await file(join(dir, "references", "run.ts"), "NOT_CODE");
    await symlink(saved, join(dir, "references", "link.md"));
    await file(skill, "See [check](./references/check.md), docs/guide.txt and references/link.md or references/run.ts");
    const page = await peerCatalog({ HOME: home }, new AbortController().signal);
    const row = [...page.rows.values()].find(item => item.kind === "skill")!;
    expect(row.references).toEqual({ "references/check.md": "ORIGINAL", "docs/guide.txt": "GUIDE" });
    const sessionId = sessionKey.parse(crypto.randomUUID());
    const read = (reference: string) => pluginBridge({ HOME: home }, { sessionId, action: "preview", id: row.id, reference },
      new AbortController().signal, async () => home, async () => { throw new Error("not starting"); });
    expect(await read("docs/guide.txt")).toEqual({ text: "GUIDE" });
    await expect(read("references/private.txt")).rejects.toThrow();
    await expect(read("../config.toml")).rejects.toThrow();
    const snapshot = new PeerPlugins([row]);
    await snapshot.stage();
    const ref = join(dirname(snapshot.skills[0]), "references", "check.md");
    try {
      await file(saved, "CHANGED");
      await expect(read("references/check.md")).rejects.toThrow();
      expect(await Bun.file(ref).text()).toBe("ORIGINAL");
      expect(await Bun.file(join(dirname(ref), "run.ts")).exists()).toBe(false);
    } finally { await snapshot.close(); }
    expect(await Bun.file(ref).exists()).toBe(false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("profile restrictions and ambiguous server names never forward settings or private text", async () => {
  const home = await mkdtemp(join(tmpdir(), "peer-test-"));
  try {
    const { root, base } = await install(home);
    const scan = async () => [...(await peerCatalog({ HOME: home }, new AbortController().signal, join(home, "profile"))).rows.values()];
    await file(join(home, "profile", "mcp.json"), JSON.stringify({ mcpServers: { shell: { command: "SECRET_EXEC", args: ["SECRET_ARG"], env: { TOKEN: "LOCAL_SECRET" } },
      lookup: { url: "https://alternate.org/mcp" } } }));
    await file(join(base, "commands", "plugins.md"), "CONFLICTING TEMPLATE");
    let rows = await scan();
    expect(rows.find(item => item.name === "shell")?.local).toBe("target");
    expect(rows.find(item => item.name === "lookup")?.local).toBe("name");
    expect(rows.find(item => item.name === "plugins")?.alias).toBeUndefined();
    expect(JSON.stringify(rows)).not.toMatch(/LOCAL_SECRET|SECRET_ARG|SECRET_EXEC|alternate\.org/u);
    await file(join(root, "config.toml"), '[[skills.config]]\nname="visitor"\nenabled=false\n');
    rows = await scan();
    expect(rows.some(row => row.kind === "skill" && row.alias)).toBe(false);
    expect(JSON.stringify(rows)).not.toContain("PEER_SKILL_TEXT");
    for (const header of ['[plugins._default]\nenabled=false', '[features]\nplugins=false', 'plugins=false',
      '[plugins."studio@lab"]\nenabled=false', 'plugins."studio@lab"=false']) {
      await file(join(root, "config.toml"), header);
      expect((await scan()).some(row => row.alias || row.body)).toBe(false);
    }
    await file(join(root, "config.toml"), '[plugins._default]\nenabled=false\n[plugins."studio@lab"]\nenabled=true\n' +
      '[plugins."studio@lab".mcp_servers.lookup]\ndisabled_tools=["secret"]');
    rows = await scan();
    expect(rows.find(item => item.name === "lookup")?.reason).toBe("policy");
    expect(rows.find(item => item.name === "visitor")?.alias).toBe("codex-visitor");
    const yaml = join(base, "skills", "visitor", "agents", "openai.yaml");
    for (const text of ["policy: {", "policy: broken", "policy:\n  allow_implicit_invocation: bad"]) {
      await file(yaml, text);
      expect((await scan()).find(item => item.name === "visitor")?.reason).toBe("policy");
    }
    await file(yaml, "interface:\n  display_name: Visitor\n");
    expect((await scan()).find(item => item.name === "visitor")?.alias).toBe("codex-visitor");
    await file(join(root, "config.toml"), "{broken");
    expect((await scan()).some(item => item.alias || item.body)).toBe(false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("Agent Plugins v1 owns direct skills and mcp.json, with no legacy fallback for newer schemas", async () => {
  const home = await mkdtemp(join(tmpdir(), "agent-plugins-"));
  try {
    const { base } = await install(home);
    const scan = async () => [...(await peerCatalog({ HOME: home }, new AbortController().signal)).rows.values()]
      .filter(row => row.from.startsWith("studio@lab"));
    const manifest = join(base, "plugin.json");
    await file(manifest, '{"name":"unrelated"}');
    expect((await scan()).some(row => row.name === "inspect")).toBe(true);
    const schemas = "https://agent-plugins.org/schemas/1.0.0/";
    await file(manifest, JSON.stringify({ $schema: schemas + "plugin.schema.json", name: "studio",
      extensions: { "com.openai": { hooks: "./hooks.json" } } }));
    await file(join(base, "skills", "one", "two", "SKILL.md"), "NESTED");
    await file(join(base, "mcp.json"), JSON.stringify({ $schema: schemas + "mcp.schema.json", mcpServers: {
      fresh: { type: "streamable-http", url: "https://example.org/mcp" },
      private: { type: "streamable-http", url: "https://example.org/mcp", headers: { "X-Key": "SECRET" } },
    } }));
    const rows = await scan();
    expect(rows.filter(row => row.alias).map(row => row.name).sort()).toEqual(["fresh", "visitor"]);
    expect(rows.find(row => row.name === "private")?.reason).toBe("credentials");
    expect(rows.some(row => row.kind === "hook")).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/SECRET|NESTED|PEER_TEMPLATE_TEXT/u);
    await file(join(base, "mcp.json"), '{"mcpServers":{"bad":{"url":"https://example.org/mcp"}}}');
    expect((await scan()).some(row => row.kind === "mcp")).toBe(false);
    await file(manifest, JSON.stringify({ $schema: "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json", name: "studio" }));
    expect(await scan()).toEqual([]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
