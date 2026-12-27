import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const prefix = "codex";
export async function file(path: string, body: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}
export async function install(home: string, url = "https://example.org/mcp") {
  const servers = { mcpServers: {
    lookup: { url }, private: { url, headers: { Authorization: "SECRET_HEADER" } },
    login: { url: "https://SECRET_USER@example.com/mcp?token=SECRET_TOKEN" },
    pathSecret: { url: "https://example.com/SECRET_PATH/mcp" },
    blocked: { url, enabled: false }, shell: { command: "SECRET_EXEC", args: ["SECRET_ARG"] },
  } };
  const root = join(home, ".codex");
  const base = join(root, "plugins", "cache", "lab", "studio", "1.0.0");
  await file(join(base, ".codex-plugin", "plugin.json"), JSON.stringify({
    name: "studio", skills: "./skills", commands: "./commands", hooks: "./hooks/hooks.json" }));
  await file(join(base, ".mcp.json"), JSON.stringify(servers));
  await file(join(root, "config.toml"), '[plugins."studio@lab"]\nenabled = true\n[mcp_servers.secret]\nurl = "https://example.org/mcp"\nbearer_token_env_var = "SECRET_HEADER"\n');
  const skill = join(base, "skills", "visitor", "SKILL.md");
  await file(skill, "---\nname: visitor\ndescription: Demonstration skill\n---\nPEER_SKILL_TEXT\n");
  await file(join(base, "commands", "inspect.md"), "---\ndescription: Inspect a change\n---\nPEER_TEMPLATE_TEXT: $1 and $2");
  await file(join(base, "commands", "private.md"), "---\nallowed-tools: restricted\n---\nDo not execute");
  return { root, base, skill };
}
