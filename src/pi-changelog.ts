import { realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { record, WebError } from "./protocol.ts";
import { downloadWorkspaceFile } from "./workspace-download.ts";

const unavailable = () => new WebError(409, "changelog_unavailable", "无法核对本机 Pi 包的更新日志。");

export async function piChangelog(command: readonly string[], env: NodeJS.ProcessEnv, query: URLSearchParams) {
  const version = query.get("version");
  if (query.size && (query.size !== 1 || !version || !/^\d+\.\d+\.\d+[-.\w]{0,32}$/u.test(version))) {
    throw new WebError(400, "invalid_request", "版本编号无效。");
  }
  const mode = command.indexOf("--mode");
  const script = mode === 1 ? command[0] : mode === 2 && /^node(?:\.exe)?$/iu.test(command[0]) ? command[1] : "";
  const search = (env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  const binary = isAbsolute(script) ? script : search && script === "pi" && Bun.which(script, { PATH: search });
  const path = binary && await realpath(binary).catch(() => "");
  if (!path) throw unavailable();
  const root = dirname(dirname(dirname(path)));
  if (join(root, "dist", "bundle", "cli.js") !== path) throw unavailable();
  async function read(file: string, max: number) {
    const response = await downloadWorkspaceFile(root, file, new Headers()).catch(() => undefined);
    if (!response || Number(response.headers.get("Content-Length")) > max) {
      await response?.body?.cancel();
      throw unavailable();
    }
    return response.text();
  }
  const info = await read("package.json", 128_000);
  let pkg;
  try { pkg = record(JSON.parse(info)); } catch { throw unavailable(); }
  if (pkg.name !== "@earendil-works/pi-coding-agent" || typeof pkg.version !== "string") throw unavailable();
  const log = await read("CHANGELOG.md", 4 * 1024 * 1024);
  const entries = [...log.matchAll(/^## \[?(\d+\.\d+\.\d+[-.\w]{0,32})\]?(?: - (\d{4}-\d\d-\d\d))?[ \t]*\r?$/gmu)];
  const index = entries.findIndex(entry => entry[1] === (version ?? pkg.version));
  if (index < 0 || entries.length > 2500) throw unavailable();
  const body = log.slice(entries[index].index, entries[index + 1]?.index).trim();
  if (Buffer.byteLength(JSON.stringify(body)) > 256 * 1024) throw unavailable();
  return { installed: pkg.version, version: entries[index][1], body,
    versions: entries.map(([, id, date]) => ({ id, date })) };
}
