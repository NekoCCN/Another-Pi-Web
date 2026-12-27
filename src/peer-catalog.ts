import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { array, object, record, type WireObject } from "./protocol.ts";
import { inside, PeerFiles } from "./peer-files.ts";

function asset(base: string, path: unknown) {
  if (typeof path !== "string" || !path || path.length > 320 || isAbsolute(path) || /[\\:\p{Cc}\p{Cf}]/u.test(path)) return;
  const resolved = resolve(base, path);
  if (inside(base, resolved)) return resolved;
}

async function plugin(files: PeerFiles, base: string, key: string, version: string, disabled: boolean, mcpPolicy?: unknown) {
  const from = key + " · " + version;
  const root = await files.json(join(base, "plugin.json"));
  if (root === undefined) return;
  // Codex reserves root manifests bearing an Agent Plugins schema, even an
  // unsupported one. A colocated legacy manifest must not override it.
  if (typeof root?.$schema === "string" && root.$schema.startsWith("https://agent-plugins.org/schemas/")) {
    if (root.$schema !== "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json" ||
        typeof root.name !== "string" || root.name.length > 64 || !/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(root.name)) {
      files.incomplete = true;
      return;
    }
    for (const child of await files.entries(join(base, "skills"))) {
      if (child.directory && !child.name.startsWith(".") && child.name !== "node_modules") {
        await files.markdown("skill", from, join(child.path, "SKILL.md"), disabled);
      }
    }
    const mcp = await files.json(join(base, "mcp.json"));
    if (mcp) {
      if (mcp.$schema === "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json" && object.safeParse(mcp.mcpServers).success) {
        files.servers(from, mcp.mcpServers, disabled, record(mcpPolicy));
      } else files.incomplete = true;
    }
    const extensions = record(record(root.extensions)["com.openai"]);
    if (extensions.hooks) files.native("hook", from, root.name);
    if (extensions.apps) files.native("app", from, root.name);
    return;
  }
  let manifest;
  for (const folder of [".codex-plugin", ".claude-plugin", ".cursor-plugin"]) {
    manifest = await files.json(join(base, folder, "plugin.json"));
    if (manifest !== null) break;
  }
  if (!manifest || typeof manifest.name !== "string") return;
  for (const [kind, sources] of [["skill", manifest.skills ?? "skills"], ["prompt", manifest.commands ?? "commands"]] as const) {
    for (const source of (Array.isArray(sources) ? sources : [sources]).slice(0, 64)) {
      const path = asset(base, source);
      if (!path) { files.incomplete = true; continue; }
      await files.documents(kind, from, path, 7, undefined, disabled);
    }
  }
  const sources = manifest.mcpServers ?? ".mcp.json";
  for (const source of (Array.isArray(sources) ? sources : [sources]).slice(0, 32)) {
    const path = asset(base, source);
    const config = path ? await files.json(path) : record(source);
    if (config) files.servers(from, config.mcpServers ?? config, disabled, record(mcpPolicy));
  }
  if (manifest.hooks || await files.text(join(base, "hooks", "hooks.json"))) files.native("hook", from, manifest.name);
  if (manifest.apps || await files.text(join(base, ".app.json"))) files.native("app", from, manifest.name);
}

export async function peerCatalog(env: NodeJS.ProcessEnv, signal: AbortSignal, profile?: string) {
  const home = env.HOME || env.USERPROFILE;
  const configured = env.CODEX_WEB_CLI_AGENT_DIR || env.CODEX_HOME || (home && join(home, ".codex"));
  const root = configured && isAbsolute(configured) ? resolve(configured) : "";
  const files = new PeerFiles(root, "codex", signal);
  if (!root || await realpath(root).catch(() => "") !== root) return files;
  if (profile && isAbsolute(profile) && await realpath(profile).catch(() => "") === profile) {
    const local = new PeerFiles(profile, "", signal);
    files.localServers = record((await local.json(join(profile, "mcp.json")))?.mcpServers);
  }
  const text = await files.text(join(root, "config.toml"));
  let config: WireObject = {};
  if (text) try { config = record(Bun.TOML.parse(text)); } catch { files.incomplete = true; }
  for (const value of [config.skills, config.plugins, config.features]) {
    if (value !== undefined && !object.safeParse(value).success) files.incomplete = true;
  }
  const blocks = record(config.skills).config;
  if (blocks !== undefined && !Array.isArray(blocks)) files.incomplete = true;
  for (const block of array(blocks).map(record)) {
    if (block.enabled === true) continue;
    if (block.enabled !== false) files.incomplete = true;
    if (typeof block.path === "string") files.disabledSkills.add(resolve(root, block.path));
    else if (typeof block.name === "string") files.disabledSkills.add(block.name);
    else files.incomplete = true;
  }
  const policyUnknown = files.incomplete;
  await files.documents("skill", "Codex", join(root, "skills"), 7, undefined, policyUnknown);
  await files.documents("prompt", "Codex", join(root, "prompts"), 0, undefined, policyUnknown);
  files.servers("Codex", config.mcp_servers, policyUnknown);
  const settings = record(config.plugins);
  const feature = record(config.features).plugins;
  const defaults = record(settings._default);
  const pluginsDisabled = policyUnknown || feature !== undefined && feature !== true ||
    settings._default !== undefined && !object.safeParse(settings._default).success;
  for (const market of await files.entries(join(root, "plugins", "cache"))) {
    if (!market.directory || market.name.startsWith(".")) continue;
    for (const entry of await files.entries(market.path)) {
      if (!entry.directory || entry.name.startsWith(".")) continue;
      const key = entry.name + "@" + market.name;
      const config = record(settings[key]);
      const enabled = config.enabled ?? defaults.enabled;
      const disabled = pluginsDisabled || enabled !== undefined && enabled !== true ||
        settings[key] !== undefined && !object.safeParse(settings[key]).success ||
        config.mcp_servers !== undefined && !object.safeParse(config.mcp_servers).success;
      for (const version of await files.entries(entry.path)) {
        if (!version.directory || version.name.startsWith(".")) continue;
        await plugin(files, version.path, key, version.name, disabled, config.mcp_servers);
      }
    }
  }
  return files;
}
