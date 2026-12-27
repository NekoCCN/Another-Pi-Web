// Pure configuration edits. Only the validated built-in MCP schema is loaded.
// Never evaluate command/env/header values or call a transport or OAuth flow.
const invalid = () => { throw new Error("Invalid MCP settings"); };
const object = value => value && typeof value === "object" && !Array.isArray(value);
const exposure = new Set(["codemode", "direct", "deferred", "hidden"]);

// Preserve all bytes outside the edited member, including credentials, order
// of tool filters, extension-specific keys and numbers beyond JS precision.
export function edit(source, key, update) {
  const fields = [];
  let depth = 0, start = 0, end = 0;
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"|[\[\]{},]/gu)) {
    const value = token[0];
    if (depth === 1 && (value === "," || value === "}")) {
      const raw = source.slice(start, token.index);
      const name = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*/u.exec(raw);
      if (name) fields.push({ name: JSON.parse(name[1]), start, value: start + name[0].length,
        end: token.index - raw.length + raw.trimEnd().length, next: token.index });
      end = token.index;
      start = token.index + 1;
    }
    if (value === "{" || value === "[") {
      if (!depth) start = token.index + 1;
      depth++;
    } else if (value === "}" || value === "]") depth--;
  }
  if (new Set(fields.map(item => item.name)).size !== fields.length || !end) invalid();
  const index = fields.findIndex(item => item.name === key);
  const found = fields[index];
  const replacement = typeof update === "function" ? update(source.slice(found.value, found.end)) : JSON.stringify(update);
  if (!found) return replacement === undefined ? source : source.slice(0, end) + (fields.length ? "," : "") +
    JSON.stringify(key) + ":" + replacement + source.slice(end);
  if (replacement !== undefined) return source.slice(0, found.value) + replacement + source.slice(found.end);
  if (index > 0) return source.slice(0, fields[index - 1].next) + source.slice(found.next);
  return source.slice(0, found.start) + source.slice(fields[1]?.start ?? found.next);
}

function inspect(config, validate) {
  if (config.mcpServers !== undefined && !object(config.mcpServers)) invalid();
  if (config.autoEnableCodemode !== undefined && typeof config.autoEnableCodemode !== "boolean") invalid();
  const names = new Set();
  const servers = [];
  let skipped = 0;
  for (const [name, raw] of Object.entries(config.mcpServers ?? {})) {
    const key = name.replaceAll("-", "_");
    const server = validate(name, raw);
    if (typeof server === "string" || !/^[\w-]{1,128}$/u.test(name) ||
        Object.hasOwn(Object.prototype, name) || names.has(key)) { skipped++; continue; }
    names.add(key);
    servers.push({ name, transport: "url" in server ? "http" : "stdio", enabled: server.enabled !== false,
      exposure: server.exposure ?? "codemode", overrides: Object.keys(server.toolExposure ?? {}).length });
    if (servers.length > 512) invalid();
  }
  return { servers, skipped };
}

export function mcpSettings(input, config, source, validate) {
  const view = inspect(config, validate);
  if (input.action === "mcpRead") return { view };
  const item = view.servers.find(row => row.name === input.name);
  if (!item || input.action !== "mcpSet" || input.confirmed !== true || view.skipped) return { view: { type: "conflict" } };
  const key = input.enabled === undefined ? "exposure" : "enabled";
  const value = input[key];
  if (key === "enabled" ? typeof value !== "boolean" : !exposure.has(value)) invalid();
  if (item[key] === value) return { view };
  // Pi omits the default values on global entries.
  const next = value === true || value === "codemode" ? undefined : value;
  const output = edit(source, "mcpServers", entries => edit(entries, item.name, server => edit(server, key, next)));
  const parsed = JSON.parse(output.replace(/^\uFEFF/u, ""));
  if (next === undefined) delete config.mcpServers[item.name][key];
  else config.mcpServers[item.name][key] = next;
  if (JSON.stringify(parsed) !== JSON.stringify(config)) invalid();
  const after = inspect(parsed, validate);
  if (after.skipped || after.servers.find(row => row.name === item.name)?.[key] !== value) invalid();
  return { view: after, output };
}
