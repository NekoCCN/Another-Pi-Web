import { statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function regularFile(path) {
  try { return statSync(path).isFile(); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

// The npm launcher and standalone Bun bundle share this resolution logic.
// A Windows .cmd shim is never passed through a shell.
export function nativeLaunchEnv(env, platform = process.platform) {
  if (platform !== "win32") return env;
  const command = env.ANOTHER_PI_WEB_BIN || "pi";
  if (/\.(?:m?js|cjs)$/iu.test(command)) return { ...env, ANOTHER_PI_WEB_NATIVE_SCRIPT: resolve(command) };
  const search = /^pi(?:\.cmd)?$/iu.test(command);
  if (!search && basename(command).toLowerCase() !== "pi.cmd") {
    if (!env.ANOTHER_PI_WEB_NATIVE_SCRIPT) return env;
    const { ANOTHER_PI_WEB_NATIVE_SCRIPT, ...explicit } = env;
    return explicit;
  }
  if (env.ANOTHER_PI_WEB_NATIVE_SCRIPT) return env;
  // A spread copy of process.env may spell PATH as Path on Windows.
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH");
  const candidates = search ? (env[pathKey] ?? "").split(";") : [dirname(resolve(command))];
  for (const candidate of candidates) {
    const dir = candidate.replace(/^"(.*)"$/u, "$1");
    if (!dir) continue;
    if (/^pi$/iu.test(command) && regularFile(join(dir, "pi.exe"))) return env;
    const modules = basename(dir).toLowerCase() === ".bin" ? dirname(dir) : join(dir, "node_modules");
    const npmEntry = resolve(modules, "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
    if (regularFile(npmEntry)) return { ...env, ANOTHER_PI_WEB_NATIVE_SCRIPT: npmEntry };
  }
  return env;
}
