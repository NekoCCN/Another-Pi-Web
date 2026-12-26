import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { cliTr } from "./locale.js";
import { createWindowsPasswordFile } from "./windows-password.js";

const envKeys = [
  "ANOTHER_PI_WEB_HOST", "ANOTHER_PI_WEB_PASSWORD_FILE", "ANOTHER_PI_WEB_ALLOW_UNAUTHENTICATED",
  "ANOTHER_PI_WEB_ORIGIN", "ANOTHER_PI_WEB_TLS_CERT", "ANOTHER_PI_WEB_TLS_KEY", "ANOTHER_PI_WEB_PROXY_ORIGIN",
  "ANOTHER_PI_WEB_BIN", "ANOTHER_PI_WEB_ACP_MANIFEST", "ANOTHER_PI_WEB_CLI_AGENT_DIR",
  "ANOTHER_PI_WEB_PORT", "ANOTHER_PI_WEB_LANG",
];
const keys = new Set([...envKeys, "savedPassword", "httpsEnabled"]);

function validSetting([key, value]) {
  if (!keys.has(key)) return false;
  if (key === "httpsEnabled") return value === "0" || value === "1";
  if (value === null) return true;
  if (typeof value !== "string" || value.includes("\0")) return false;
  if (key === "ANOTHER_PI_WEB_LANG") return value === "en" || value === "zh-CN";
  if (key === "ANOTHER_PI_WEB_PORT") return /^\d{1,5}$/u.test(value) && Number(value) <= 65535 && String(Number(value)) === value;
  return true;
}

function validate(object) {
  if (!object || typeof object !== "object" || Array.isArray(object) || !Object.entries(object).every(validSetting)) {
    throw new Error(cliTr("启动器设置无效。", "Invalid launcher settings."));
  }
}

async function atomicFile(path, create) {
  const staged = `${path}.${randomUUID()}.tmp`;
  try {
    await create(staged);
    await rename(staged, path);
  } finally {
    await rm(staged, { force: true });
  }
}

export async function loadLauncherSettings(base) {
  const dataDir = resolve(base.ANOTHER_PI_WEB_DATA || join(homedir(), ".another-pi-web"));
  const directory = join(dataDir, "launcher");
  const config = join(directory, "settings.json");
  let overrides = {};
  let warning = "";
  let readable = true;
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || (process.platform !== "win32" &&
        (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
      throw new Error(cliTr("启动器需要私有目录。", "Expected a private launcher directory."));
    }
    const object = JSON.parse(await readFile(config, "utf8"));
    validate(object);
    overrides = object;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      readable = false;
      warning = cliTr("无法读取私密启动器设置。请检查设置目录后重试。",
        "Could not load private launcher settings. Check the settings directory and retry.");
    }
  }

  async function prepare() {
    if (!readable) throw new Error(warning);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || (process.platform !== "win32" &&
        (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
      throw new Error(cliTr("启动器需要私有目录。", "Expected a private launcher directory."));
    }
    return directory;
  }

  async function save(patch) {
    await prepare();
    const next = { ...overrides, ...patch };
    validate(next);
    await atomicFile(config, path => writeFile(path, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600 }));
    overrides = next;
  }

  function effectiveEnv() {
    const env = { ...base };
    for (const key of envKeys) {
      const value = overrides[key];
      if (value === null) delete env[key];
      else if (value !== undefined) env[key] = value;
    }
    if (env.ANOTHER_PI_WEB_BIN !== base.ANOTHER_PI_WEB_BIN) delete env.ANOTHER_PI_WEB_NATIVE_SCRIPT;
    if (overrides.httpsEnabled === "0") {
      delete env.ANOTHER_PI_WEB_ORIGIN;
      delete env.ANOTHER_PI_WEB_TLS_CERT;
      delete env.ANOTHER_PI_WEB_TLS_KEY;
    }
    return env;
  }

  return {
    directory, warning, prepare, save, effectiveEnv,
    async changePassword(password) {
      await prepare();
      const path = join(directory, "password.txt");
      await atomicFile(path, staged => process.platform === "win32" ? createWindowsPasswordFile(staged, password)
        : writeFile(staged, `${password}\n`, { flag: "wx", mode: 0o600 }));
      await save({ ANOTHER_PI_WEB_PASSWORD_FILE: path, savedPassword: path, ANOTHER_PI_WEB_ALLOW_UNAUTHENTICATED: null });
    },
    async setPasswordEnabled(enabled) {
      const current = effectiveEnv().ANOTHER_PI_WEB_PASSWORD_FILE;
      const path = current ? resolve(current) : overrides.savedPassword ?? base.ANOTHER_PI_WEB_PASSWORD_FILE;
      if (enabled && !path) return false;
      await save({
        ANOTHER_PI_WEB_PASSWORD_FILE: enabled ? resolve(path) : null,
        savedPassword: path === undefined ? null : resolve(path),
        ANOTHER_PI_WEB_ALLOW_UNAUTHENTICATED: null,
      });
      return true;
    },
    async setPort(port) {
      const origin = overrides.ANOTHER_PI_WEB_ORIGIN === undefined ? base.ANOTHER_PI_WEB_ORIGIN : overrides.ANOTHER_PI_WEB_ORIGIN;
      const patch = { ANOTHER_PI_WEB_PORT: port };
      if (port === "0" && effectiveEnv().ANOTHER_PI_WEB_ORIGIN) {
        throw new Error(cliTr("HTTPS 需要固定端口。", "HTTPS requires a fixed port."));
      }
      if (origin && port !== "0") {
        const url = new URL(origin);
        url.port = port;
        patch.ANOTHER_PI_WEB_ORIGIN = url.origin;
      }
      await save(patch);
    },
    async setHttpsEnabled(enabled) {
      if (enabled && effectiveEnv().ANOTHER_PI_WEB_PORT === "0") {
        throw new Error(cliTr("HTTPS 需要固定端口。", "HTTPS requires a fixed port."));
      }
      if (enabled && !["ANOTHER_PI_WEB_ORIGIN", "ANOTHER_PI_WEB_TLS_CERT", "ANOTHER_PI_WEB_TLS_KEY"].every(key =>
        overrides[key] === undefined ? base[key] : overrides[key])) return false;
      await save({ httpsEnabled: enabled ? "1" : "0" });
      return true;
    },
    async enableGeneratedTls({ origin, certFile, keyFile }) {
      await save({ httpsEnabled: "1", ANOTHER_PI_WEB_ORIGIN: origin, ANOTHER_PI_WEB_TLS_CERT: certFile, ANOTHER_PI_WEB_TLS_KEY: keyFile });
    },
  };
}
