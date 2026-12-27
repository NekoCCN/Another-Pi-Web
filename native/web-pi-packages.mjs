// Called only in the pinned, offline Node settings helper. Feed Pi's package
// resolver a private tree of names, empty files and vetted manifest fields.
// No extension imports, project config, legacy npm commands, downloads or install hooks.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync,
  readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { peerPalette } from "./web-pi-palette.mjs";

const kinds = ["extensions", "skills", "prompts", "themes"];
const builtins = ["mcp", "llama.cpp", "codemode", "tool-search"];
const denied = () => { throw new Error("Unsupported Pi resource"); };
const valid = value => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(value);
const inside = (root, path) => {
  const part = relative(root, path);
  return part && !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
};
const digest = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode, stat.nlink].join("/");
const patterns = values => Array.isArray(values) && values.length <= 512 && values.every(valid);
const safeManifestPath = value => !isAbsolute(value) && !value.startsWith("~") &&
  !value.split(/[\\/]/u).includes("..") && !/[{}]/u.test(value);

function readMetadata(path, identity, limit = 256n * 1024n) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd, { bigint: true });
    if (!current.isFile() || current.nlink !== 1n || current.size > limit || stamp(current) !== identity ||
        process.platform === "linux" && realpathSync("/proc/self/fd/" + fd) !== path) denied();
    const data = Buffer.alloc(Number(current.size));
    if (readSync(fd, data, 0, data.length, 0) !== data.length || stamp(fstatSync(fd, { bigint: true })) !== identity) denied();
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } finally { closeSync(fd); }
}

// Only the resource manifest and ignore rules have meaningful content for
// discovery. In particular package.json scripts never enter the mirror.
function manifest(text) {
  const value = JSON.parse(text);
  const pi = {};
  for (const key of kinds) {
    const entries = value.pi?.[key];
    if (entries === undefined) continue;
    if (!patterns(entries) || !entries.every(safeManifestPath)) denied();
    pi[key] = entries;
  }
  const version = typeof value.version === "string" && /^[0-9][\w.+-]{0,63}$/u.test(value.version) ? value.version : undefined;
  return JSON.stringify({ pi, version });
}

function mirror(profile, root) {
  const files = new Map();
  let budget = 8192, bytes = 4 * 1024 * 1024;
  function copy(path, depth = 0) {
    const part = relative(profile, path);
    if (!inside(profile, path) || depth > 18 || !valid(part) ||
        /^(?:sessions|auth\.json|settings\.json|models\.json|mcp\.json|\.git)(?:[\\/]|$)/iu.test(part)) denied();
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return false;
    if (realpathSync(path) !== path || (process.platform !== "win32" &&
        (stat.mode & 0o022n || stat.uid !== BigInt(process.getuid()) && stat.uid !== 0n))) denied();
    if (files.has(part)) return true;
    const target = join(root, part);
    if (stat.isDirectory()) {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      const dir = opendirSync(path);
      try {
        for (let item; (item = dir.readSync());) {
          if (--budget < 0) denied();
          if (item.name === ".git" || item.name === "node_modules" || item.name === ".cache") continue;
          copy(join(path, item.name), depth + 1);
        }
      } finally { dir.closeSync(); }
    } else {
      if (!stat.isFile() || stat.nlink !== 1n) denied();
      const name = basename(path);
      let content = "";
      if (["package.json", ".gitignore", ".ignore", ".fdignore"].includes(name)) {
        bytes -= Number(stat.size);
        if (bytes < 0) denied();
        const raw = readMetadata(path, stamp(stat));
        content = name === "package.json" ? manifest(raw) : raw;
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, content, { flag: "wx", mode: 0o600 });
    }
    files.set(part, stamp(stat));
    return true;
  }
  const unchanged = () => [...files].every(([part, before]) => {
    const path = join(profile, part);
    return realpathSync(path) === path && before === stamp(lstatSync(path, { bigint: true }));
  });
  return { copy, files, unchanged };
}

// Patch only the selected array member. Unknown settings (including numeric
// values beyond JS precision), whitespace and unrelated filters survive intact.
function editPackage(raw, index, change) {
  let depth = 0, current = 0, start = 1;
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"|[\[\]{},]/gu)) {
    const value = token[0];
    if (depth === 1 && (value === "," || value === "]")) {
      if (current++ === index) {
        const part = raw.slice(start, token.index);
        const next = change(part.trim());
        if (next === undefined) return value === "," ? raw.slice(0, start) + raw.slice(token.index + 1)
          : raw.slice(0, index ? start - 1 : start) + raw.slice(token.index);
        return raw.slice(0, start) + part.replace(part.trim(), () => next) + raw.slice(token.index);
      }
      start = token.index + 1;
    }
    if (value === "{" || value === "[") depth++;
    else if (value === "}" || value === "]") depth--;
  }
  return denied();
}

function patch(source, config, { index, kind, path }, enabled, editArray) {
  const pkg = config.packages?.[index];
  const settings = index < 0 ? config : pkg;
  const before = settings[kind] ?? [];
  if (!patterns(before)) denied();
  // A package's explicit [] means none. Adding +path alone would enable all
  // siblings as well. Start with a plain allowlist in this special case.
  const items = before.filter(value => value !== "+" + path && value !== "-" + path);
  items.push(enabled && index >= 0 && settings[kind]?.length === 0 ? path : (enabled ? "+" : "-") + path);
  if (index < 0) return editArray(source, config, kind, items);
  return editArray(source, config, "packages", raw => editPackage(raw, index, part => typeof pkg === "string"
    ? JSON.stringify({ source: pkg, [kind]: items }) : editArray(part, pkg, kind, items)));
}

// Local registrations are limited to direct children of the personal packages
// directory. Preview candidates through the same offline resolver, all types off.
function localPackages(profile) {
  const path = join(profile, "packages");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory() || realpathSync(path) !== path || process.platform !== "win32" &&
      (stat.mode & 0o022 || stat.uid !== process.getuid() && stat.uid !== 0)) denied();
  const dir = opendirSync(path), entries = [];
  try {
    let count = 0;
    for (let item; (item = dir.readSync());) {
      if (++count > 256 || entries.length >= 64) denied();
      if (item.isDirectory() && /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,79}$/u.test(item.name)) {
        entries.push("./packages/" + item.name);
      }
    }
  } finally { dir.closeSync(); }
  return entries.sort();
}

function registration(source, config, { pkg, index }, editArray) {
  if (index >= 0) return editArray(source, config, "packages", raw => editPackage(raw, index, () => undefined));
  if (!config.packages) return editArray(source, config, "packages", [pkg]);
  return editArray(source, config, "packages", raw =>
    raw.slice(0, -1) + (config.packages.length ? "," : "") + JSON.stringify(pkg) + "]");
}

async function inventory(config, profile, root, PackageManager, snapshot) {
  const profileGroup = { source: "profile", kind: "profile", status: "ready", resources: [], filtered: false };
  const builtinGroup = { source: "builtin", version: "1.8.0", kind: "builtin", status: "ready", resources: [], filtered: false };
  const groups = [builtinGroup, profileGroup], targets = new Map(), installed = new Map();
  let partial = false;
  const settings = { packages: [] };
  const manager = new PackageManager({ cwd: root, agentDir: root, builtinExtensions: builtins, settingsManager: {
    getGlobalSettings: () => settings, getProjectSettings: () => ({}), isProjectTrusted: () => false,
  } });
  for (const kind of kinds) {
    const values = config[kind] ?? [];
    if (!patterns(values)) denied();
    settings[kind] = [];
    for (const entry of [kind, ...values]) {
      if (/^[+!-]|[?*]/u.test(entry)) {
        settings[kind].push(entry);
        continue;
      }
      const path = resolve(profile, entry);
      try {
        if (entry.startsWith("~") || !inside(profile, path)) denied();
        if (snapshot.copy(path) && entry !== kind) settings[kind].push(relative(profile, path));
      } catch { partial = true; profileGroup.status = "blocked"; }
    }
  }
  const packages = config.packages ?? [];
  if (!Array.isArray(packages) || packages.length > 128) denied();
  for (const [index, pkg] of packages.entries()) {
    const source = typeof pkg === "string" ? pkg : pkg?.source;
    const group = { source: "package " + (index + 1), kind: "local", status: "blocked", resources: [], filtered: typeof pkg !== "string" };
    groups.push(group);
    try {
      if (!valid(source) || source.startsWith("~")) denied();
      const parsed = manager.parseSource(source);
      let dir;
      group.kind = parsed.type;
      if (parsed.type === "npm") {
        if (!/^(?:@[\w.-]+\/)?[\w.-]+$/u.test(parsed.name) || parsed.name.split("/").some(part => part === "." || part === "..")) denied();
        group.source = "npm:" + parsed.name;
        dir = join(profile, "npm", "node_modules", parsed.name);
      } else if (parsed.type === "git") {
        if (!/^[\w.-]+$/u.test(parsed.host) || !/^[\w./-]+$/u.test(parsed.path)) denied();
        group.source = "git:" + parsed.host + "/" + parsed.path;
        dir = join(profile, "git", parsed.host, parsed.path);
      } else {
        if (/[:?#@]/u.test(source) && !isAbsolute(source)) denied();
        dir = resolve(profile, source);
        if (!inside(profile, dir)) denied();
        group.source = relative(profile, dir);
      }
      const part = relative(profile, dir);
      const local = "./" + part.split(sep).join("/");
      if (!valid(group.source) || installed.has(local) || !inside(profile, dir)) denied();
      if (!snapshot.copy(dir)) { group.status = "missing"; continue; }
      const target = join(root, part);
      if (!lstatSync(target).isDirectory()) { group.status = "unsupported"; continue; }
      const meta = join(target, "package.json");
      if (lstatSync(meta, { throwIfNoEntry: false })) group.version = JSON.parse(readFileSync(meta, "utf8")).version;
      if (parsed.type === "npm" && !await manager.installedNpmMatchesConfiguredVersion(parsed, target)) {
        group.status = "version";
        continue;
      }
      if (typeof pkg !== "string" && kinds.some(kind => pkg[kind] !== undefined && !patterns(pkg[kind]))) denied();
      installed.set(local, { group, index });
      settings.packages.push(typeof pkg === "string" ? local : { ...pkg, source: local });
      group.status = "ready";
    } catch { partial = true; }
  }
  const registrations = new Map();
  let candidates = [];
  try { candidates = localPackages(profile); } catch { partial = true; }
  for (const local of candidates) {
    const current = installed.get(local);
    const part = local.slice(2).split("/").join(sep);
    const index = current?.index ?? -1;
    const pkg = current ? packages[index] : { source: local, extensions: [], prompts: [], skills: [], themes: [] };
    if (current && (current.group.kind !== "local" || typeof pkg !== "string" &&
        Object.keys(pkg).some(key => key !== "source" && !kinds.includes(key)))) continue;
    if (!current && (packages.length >= 128 || groups.some(group => group.source === part))) continue;
    try {
      const meta = join(root, part, "package.json");
      if (!snapshot.copy(join(profile, part)) || !lstatSync(meta, { throwIfNoEntry: false })?.isFile()) continue;
      const files = [...snapshot.files].filter(([path]) => path === part || path.startsWith(part + sep));
      const id = digest(["package", local, index, files.sort(([a], [b]) => a.localeCompare(b))]);
      const group = current?.group ?? { source: part, version: JSON.parse(readFileSync(meta, "utf8")).version,
        kind: "local", status: "ready", resources: [], filtered: false };
      group.registration = { id, registered: !!current };
      registrations.set(id, { pkg, index, group });
      if (!current) {
        groups.push(group);
        installed.set(local, { group, index });
        settings.packages.push(pkg);
      }
    } catch { partial = true; }
  }
  const resolved = await manager.resolve(async () => "skip");
  for (const kind of kinds) {
    for (const row of resolved[kind]) {
      const builtin = row.metadata.source === "builtin";
      const pkg = row.metadata.origin === "package" ? installed.get(row.metadata.source) : undefined;
      if (row.metadata.origin === "package" && !pkg) denied();
      const group = pkg?.group ?? (builtin ? builtinGroup : profileGroup);
      const part = builtin ? row.path : relative(root, row.path);
      const path = pkg ? relative(row.metadata.baseDir, row.path) : part;
      if (!valid(path) || !builtin && !snapshot.files.has(part)) { partial = true; continue; }
      if (targets.size >= 1024) denied();
      const id = digest([group.kind, group.source, group.version, kind, part, snapshot.files.get(part)]);
      const editable = group.registration?.registered !== false && group.status === "ready" && !/^[!+-]|[?*]/u.test(path) && (!pkg || !path.startsWith(".."));
      const item = { id, kind, path, enabled: row.enabled, editable };
      group.resources.push(item);
      targets.set(id, { ...item, index: pkg?.index ?? -1, part: builtin ? undefined : part });
    }
  }
  const view = { groups, partial };
  if (Buffer.byteLength(JSON.stringify(view)) > 242 * 1024) denied();
  return { view, targets, registrations };
}

export async function packageSettings(input, config, source, PackageManager, editArray) {
  if (process.env.PI_OFFLINE !== "1") denied();
  const root = mkdtempSync(join(tmpdir(), "pi-web-resources-"));
  const beforeHome = process.env.HOME;
  try {
    process.env.HOME = root;
    const snapshot = mirror(input.profile, root);
    const scan = config => inventory(config, input.profile, root, PackageManager, snapshot);
    const before = await scan(config);
    const conflict = { view: { type: "conflict" } };
    if (input.action === "packagesRead" && input.themeId !== undefined) {
      // Only a registered, enabled file from this freshly resolved snapshot is eligible.
      const item = before.targets.get(input.themeId);
      if (!item?.editable || !item.enabled || item.kind !== "themes" || !item.part || !/\.json$/iu.test(item.part)) return conflict;
      const path = join(input.profile, item.part);
      const identity = snapshot.files.get(item.part);
      let palette = null;
      try {
        if (!identity || !inside(input.profile, path) || realpathSync(path) !== path) return conflict;
        const text = readMetadata(path, identity, 96n * 1024n);
        palette = peerPalette(JSON.parse(text)) ?? null;
      } catch { /* Return no parser error, configuration or raw theme content. */ }
      if (!snapshot.unchanged()) return conflict;
      return { view: { groups: [], partial: false, preview: { id: item.id, palette } } };
    }
    if (input.action === "packagesRead") return { view: before.view };
    if (input.action !== "packageSet" || input.confirmed !== true || typeof input.enabled !== "boolean") return conflict;
    if (input.registration === true) {
      const link = before.registrations.get(input.id);
      if (!link || input.enabled === (link.index >= 0)) return conflict;
      const output = registration(source, config, link, editArray);
      const after = await scan(JSON.parse(output.replace(/^\uFEFF/u, "")));
      const group = after.view.groups.find(item => item.source === link.group.source && item.kind === "local");
      if (group?.registration?.registered !== input.enabled || group.resources.some(item => item.enabled) ||
          before.targets.size !== after.targets.size || !snapshot.unchanged()) return conflict;
      const affected = new Set(link.group.resources.map(item => item.id));
      for (const [id, old] of before.targets) {
        if (after.targets.get(id)?.enabled !== (affected.has(id) ? false : old.enabled)) return conflict;
      }
      return { view: after.view, output };
    }
    const item = before.targets.get(input.id);
    if (!item?.editable || input.enabled === item.enabled) return conflict;
    const output = patch(source, config, item, input.enabled, editArray);
    const after = await scan(JSON.parse(output.replace(/^\uFEFF/u, "")));
    if (before.targets.size !== after.targets.size || !snapshot.unchanged()) return conflict;
    for (const [id, old] of before.targets) {
      if (after.targets.get(id)?.enabled !== (id === item.id ? input.enabled : old.enabled)) return conflict;
    }
    return { view: after.view, output };
  } finally {
    process.env.HOME = beforeHome;
    rmSync(root, { recursive: true, force: true });
  }
}
