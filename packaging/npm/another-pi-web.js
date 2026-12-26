#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cliTr } from "./locale.js";
import { nativeLaunchEnv } from "./native-launcher.js";
import { startTui, stopWindowsServer } from "./tui.js";
import { createWindowsPasswordFile } from "./windows-password.js";
import { serviceCommand } from "./service.js";

const args = process.argv.slice(2);
const source = new URL(".", import.meta.url).pathname.endsWith("/packaging/npm/");
const root = new URL(source ? "../../" : "../", import.meta.url);
const version = () => JSON.parse(readFileSync(new URL("package.json", root), "utf8")).version;
const entry = fileURLToPath(new URL(source ? "src/main.ts" : "dist/server.js", root));
const terminal = process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== "dumb";

if (args.length === 1 && args[0] === "--version") {
  console.log(version());
} else if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
  console.log(`${cliTr("用法：", "Usage:")} another-pi-web [tui | serve | service | password-file <path>]

  another-pi-web                       ${cliTr("在交互终端打开启动器，否则直接启动服务。", "Open the launcher in a terminal; start directly otherwise.")}
  another-pi-web tui                   ${cliTr("打开交互式启动器。", "Open the interactive launcher.")}
  another-pi-web serve                 ${cliTr("直接启动 Web 服务。", "Start the Web service directly.")}
  another-pi-web service --help        ${cliTr("注册或控制用户后台服务。", "Register or control a background user service.")}
  another-pi-web password-file <path>  ${cliTr("创建私密随机密码文件，不覆盖。", "Create a private random password file without overwriting.")}

${cliTr("需要 Bun 和 Pi CLI (pi)。默认使用当前目录，监听 http://127.0.0.1:4319。",
    "Requires Bun and Pi CLI (pi). Defaults to the current directory and http://127.0.0.1:4319.")}
${cliTr("用 ANOTHER_PI_WEB_WORKSPACES 和 ANOTHER_PI_WEB_PORT 设置目录和端口。",
    "Set directories and port with ANOTHER_PI_WEB_WORKSPACES and ANOTHER_PI_WEB_PORT.")}
${cliTr("用 ANOTHER_PI_WEB_BIN 指定 Pi 启动文件，用 ANOTHER_PI_WEB_CLI_AGENT_DIR 覆盖 PI_CODING_AGENT_DIR。",
    "Set ANOTHER_PI_WEB_BIN for the Pi entry point and ANOTHER_PI_WEB_CLI_AGENT_DIR to override PI_CODING_AGENT_DIR.")}
${cliTr("用 ANOTHER_PI_WEB_ACP_MANIFEST 指定受信任的本机 ACP 清单。",
    "Set ANOTHER_PI_WEB_ACP_MANIFEST to a trusted local ACP manifest.")}
${cliTr("仅本机手动启动时可显式设置 ANOTHER_PI_WEB_ALLOW_SHELL=1，后台服务始终关闭此选项。",
    "For manual loopback launches, ANOTHER_PI_WEB_ALLOW_SHELL=1 enables shell access. Managed services always disable it.")}
${cliTr("在「访问设置」中选择网卡、设置密码和生成 SSL 自签证书。",
    "Use Access settings in the launcher to choose an interface, set a password, or generate an SSL certificate.")}
${cliTr("内网穿透或反代可设置 ANOTHER_PI_WEB_PROXY_ORIGIN；代理需保留浏览器的 Host。",
    "Set ANOTHER_PI_WEB_PROXY_ORIGIN for a tunnel or reverse proxy. Preserve the browser's Host.")}
${cliTr("HTTPS 可关闭；远程使用明文 HTTP 时会提示。",
    "HTTPS is optional. Remote plaintext HTTP shows a warning.")}
${cliTr("仅在受限私网或 VPN 使用无密码模式；脚本需显式设置 ANOTHER_PI_WEB_ALLOW_UNAUTHENTICATED=1。",
    "Use password-free access only on a restricted private network or VPN. Scripts must set ANOTHER_PI_WEB_ALLOW_UNAUTHENTICATED=1.")}
https://github.com/NekoCCN/Another-Pi-Web#readme`);
} else if (args.length === 2 && args[0] === "password-file" && args[1]) {
  process.exitCode = await createPasswordFile(args[1]);
} else if (args[0] === "service") {
  process.exitCode = await serviceCommand(args.slice(1), { cli: fileURLToPath(import.meta.url), entry });
} else if (args.length > 1 || (args.length === 1 && args[0] !== "tui" && args[0] !== "serve")) {
  console.error(cliTr("another-pi-web: 参数不受支持。请查看 another-pi-web --help。",
    "another-pi-web: unsupported arguments. See another-pi-web --help."));
  process.exitCode = 2;
} else if (args[0] === "tui" && !terminal) {
  console.error(cliTr("another-pi-web: 启动器需要交互终端。请改用 another-pi-web serve。",
    "another-pi-web: the launcher needs an interactive terminal. Use another-pi-web serve instead."));
  process.exitCode = 2;
} else if (args[0] !== "serve" && terminal) {
  process.exitCode = await startTui({ entry, version: version() });
} else {
  const child = spawn("bun", ["--no-env-file", entry], { env: nativeLaunchEnv(process.env), stdio: "inherit" });
  let stopping = false;
  const stop = signal => {
    if (stopping) return;
    stopping = true;
    if (process.platform === "win32") stopWindowsServer(child);
    else child.kill(signal);
  };
  const onInterrupt = () => stop("SIGINT");
  const onTerminate = () => stop("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  child.once("error", error => {
    console.error(error.code === "ENOENT"
      ? cliTr("another-pi-web: PATH 中找不到 Bun。请从 https://bun.sh 安装。",
        "another-pi-web: Bun was not found on PATH. Install Bun from https://bun.sh.")
      : cliTr(`another-pi-web: 无法运行 Bun (${error.code ?? "?"})。`, `another-pi-web: Could not run Bun (${error.code ?? "?"}).`));
    process.exitCode = 1;
  });
  child.once("close", (code, signal) => {
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onTerminate);
    process.exitCode ??= code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
  });
}

async function createPasswordFile(path) {
  try {
    const password = randomBytes(32).toString("base64url");
    if (process.platform === "win32") {
      await createWindowsPasswordFile(path, password);
    } else {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, `${password}\n`);
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.error(error.code === "EEXIST"
      ? cliTr("another-pi-web: 目标已存在，未覆盖。", "another-pi-web: destination already exists; not overwritten.")
      : cliTr("another-pi-web: 无法创建私密密码文件。请检查目标路径和权限。",
        "another-pi-web: could not create a private password file. Check the destination and permissions."));
    return 1;
  }
  console.log(cliTr("密码文件已创建。请将 ANOTHER_PI_WEB_PASSWORD_FILE 设为该路径。",
    "Password file created. Set ANOTHER_PI_WEB_PASSWORD_FILE to its path."));
  return 0;
}
