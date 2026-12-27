// Only the verified Pi 1.8.0 trust store runs here. Never start Pi, import
// project extensions, or consult a project-provided configuration file.
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const invalid = () => { throw new Error("Invalid project trust store"); };
const contains = (parent, child) => {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
};

export function trustIdentity({ cwd, profile, projectHome }, checkOwned) {
  if (!isAbsolute(cwd) || dirname(cwd) === cwd || realpathSync(cwd) !== cwd ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(cwd) || contains(cwd, profile) || contains(profile, cwd) ||
      (projectHome && contains(cwd, projectHome))) invalid();
  checkOwned(cwd, true);
  const stamp = lstatSync(cwd, { bigint: true });
  if (!stamp.isDirectory()) invalid();
  return JSON.stringify([cwd, stamp.dev.toString(), stamp.ino.toString(), stamp.ctimeNs.toString()]);
}

export function trustSettings({ cwd, action, trusted, confirmed }, config, source, { ProjectTrustStore, getProjectTrustOptions }) {
  // The native file is a flat map of canonical paths to boolean/null. Do
  // not let a malformed or duplicate key disappear in the native rewrite.
  const entries = Object.entries(config);
  if (entries.length > 8192 || entries.some(([key, value]) => !isAbsolute(key) || resolve(key) !== key ||
      (value !== null && typeof value !== "boolean")) ||
      [...source.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length !== entries.length) invalid();
  const dir = mkdtempSync(join(tmpdir(), "another-pi-trust-"));
  try {
    const path = join(dir, "trust.json");
    writeFileSync(path, source, { flag: "wx", mode: 0o600 });
    const store = new ProjectTrustStore(dir);
    const view = () => {
      const entry = store.getEntry(cwd);
      return { saved: entry?.decision ?? null, inherited: Boolean(entry && entry.path !== cwd) };
    };
    if (action === "trustRead") return { view: view() };
    if (action !== "trustSet" || confirmed !== true || typeof trusted !== "boolean") invalid();
    const decision = getProjectTrustOptions(cwd).find(item => item.savedPath === cwd && item.trusted === trusted);
    if (decision?.updates.length !== 1 || decision.updates[0].path !== cwd || decision.updates[0].decision !== trusted) invalid();
    if (config[cwd] === trusted) return { view: view() };
    store.setMany(decision.updates);
    const output = readFileSync(path, "utf8");
    const after = JSON.parse(output);
    if (after[cwd] !== trusted || Object.keys(after).length !== entries.length + Number(!Object.hasOwn(config, cwd)) ||
        entries.some(([key, value]) => key !== cwd && after[key] !== value)) invalid();
    const saved = view();
    if (saved.saved !== trusted || saved.inherited) invalid();
    return { view: saved, output };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
