# Another Pi Web

本地浏览器工作台，连接这台电脑上的 Pi CLI。需要 [Bun](https://bun.com/docs/installation) 1.3+ 和 Node.js 18+。先安装 [Pi CLI](https://github.com/earendil-works/pi/tree/main/packages/coding-agent)，运行 `pi --version` 确认版本。使用官方 npm 版 Pi 时，请满足其 [Node.js 版本要求](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/package.json)。

## 安装与启动

```sh
npm install -g another-pi-web
another-pi-web --version
another-pi-web --help
```

在你的项目目录运行 `another-pi-web`，用方向键和 Enter 选择“启动 Web”。默认地址为 `http://127.0.0.1:4319`。按 Q 退出时会停止前台实例。选择“Language / 中文”可切换中英文。

- `another-pi-web tui` 打开交互启动器。设置保存在 `~/.another-pi-web/launcher` 下，可通过 `ANOTHER_PI_WEB_DATA` 更改工作台数据目录。
- `another-pi-web serve` 直接在前台运行，只读启动环境。没有交互终端时，裸命令也使用这一模式。
- `another-pi-web service --help` 查看后台服务命令。Linux 使用用户级 systemd，Windows 使用当前用户的计划任务。先停止同端口的前台实例，再运行 `another-pi-web service register` 注册并启动。可以用 `status`、`start`、`stop`、`restart` 和 `unregister` 管理。后台服务在启动时重新读取已保存的设置。更新后若安装路径不变，重启服务即可。
- 卸载前先注销已注册的服务，然后执行 `npm uninstall --global another-pi-web`。用户数据独立保留。

## 离线安装

在已安装依赖的源码目录运行 `bun run npm:pack`。将 `dist/npm` 中的安装包和校验文件复制到目标机器。在该目录下执行以下 Linux 命令。

```sh
sha256sum -c another-pi-web-0.1.2.tgz.sha256 &&
  npm install --global --offline --ignore-scripts ./another-pi-web-0.1.2.tgz
```

## 运行设置

| 环境变量 | 用途 |
| --- | --- |
| `ANOTHER_PI_WEB_BIN` | 指定 Pi 程序或 JavaScript 入口。默认从 PATH 查找 `pi` |
| `ANOTHER_PI_WEB_CLI_AGENT_DIR` | 优先使用的 CLI 配置目录，否则用 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent` |
| `ANOTHER_PI_WEB_WORKSPACES` | 工作目录，默认当前目录。Linux/macOS 用冒号分隔，Windows 用分号分隔 |
| `ANOTHER_PI_WEB_ACP_MANIFEST` | 可执行本机程序的受信任 ACP 清单，默认不开启外部代理 |
| `ANOTHER_PI_WEB_LANG` | 启动器及服务消息语言，支持 `zh-CN` 和 `en`，默认跟随系统 |
| `ANOTHER_PI_WEB_HOST` / `ANOTHER_PI_WEB_PORT` | 监听地址与端口。HTTP 可用 `0` 自动分配，HTTPS 需要固定端口 |

工作台以 `pi --mode rpc` 启动 Pi。仅在明确需要本机直接执行终端命令时，手动使用 `ANOTHER_PI_WEB_ALLOW_SHELL=1 another-pi-web serve`。这个开关只适用于直连本机的前台服务，代理和持久后台服务均禁用。

## Pi 账号

本机手动启动后点击“账号”，支持已核验的官方 npm 版 Pi 1.8.0（Node.js 22.19.0+）。GitHub Copilot、OpenAI Codex、Kimi Code、Meta 和 xAI 支持设备码，OpenRouter 支持浏览器回调。请在 Pi CLI 内通过 `/login` 或 `/logout` 管理其他版本、企业实例和需要手工输入的凭据。托管服务及远程和代理入口禁用账号管理。登录或退出会影响共用 Pi 配置目录的会话。

## 子代理

用 `/tasks` 查看本会话的子任务，包括主模型发起的任务。展开一项可查看模型、输出和子对话。任务运行期间可以发消息或取消。用 `/agents` 打开「单次派发」，直接选本机子代理或 ACP 后端，无需配置角色。

同时运行多项任务时，点「悬浮阅读」，用顶部菜单切换子代理。每项都有独立的对话、工具调用和结果。窗口可见时，工作台约每 750 毫秒读取一次进行中的记录。后端提供增量输出时，命令结束前就能看到预览。

在标准模式下，[Pi 扩展](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) 注册 `subagent`。如果已有同名工具，Web 工具改用 `omo_subagent`。两个名称都被占用时保留已有工具。「Pi 插件调用」列出当前对话中可识别的 `pi-subagents` 调用，点「查看消息」可跳回原文。后台任务的工具回执只表示已返回，完成情况以任务结果为准。

在「Pi 插件调用」中可同时展开多个子任务。Linux 上使用原生 Pi 会话目录时，工作台会核验当前进程启动的 `pi-subagents` 前台 `tasks[]` 任务。核验通过后，每张展开的卡片约每 800 毫秒刷新一次，最多显示最近 32 条记录，每条最多 2,048 个字符。旧会话、后台任务或无法核验归属时，只显示插件提供的进度和摘要。

模型发起 Web 子任务时，请先核对目标和任务内容再确认。

## 接入 Extra ACP

已使用 Extra 的用户可以在启动器的「Pi 运行设置 → 选择 ACP 清单」中选取 `~/.omo/acp-manifest.json`。直接运行 `serve` 时需指定清单路径。

```sh
ANOTHER_PI_WEB_ACP_MANIFEST="$HOME/.omo/acp-manifest.json" another-pi-web serve
```

用 `/extensions` 打开「扩展 → ACP 后端」查看模型和登录状态。用 `/agents` 打开「子代理」，在「角色与分类」中调整绑定，或在「单次派发」中运行任务。工作台单独保存覆盖项，不改写 Extra 清单。各后端需要单独登录，验证和派发可能消耗额度。

每个角色或分类都可以选择「跟随后端默认」，在每次派发时自动获取模型，也可以从实时列表中选定固定模型。Thinking 档位可以单独保存。如果新模型不支持该档位，任务会在发送提示词前停止。单次派发临时选用其他模型不会改写绑定。

## 访问保护

远程使用前先打开“访问设置”，选择网卡并设置密码。命令行可运行 `another-pi-web password-file <path>` 创建私有随机密码文件，再将 `ANOTHER_PI_WEB_PASSWORD_FILE` 设为文件路径。浏览器只需输入密码，HTTP Basic 客户端使用用户名 `pi`。工作台登录密码与 Pi 的模型账号分开管理。

可通过启动器生成自签名证书（需要 OpenSSL 1.1.1+），或同时配置 `ANOTHER_PI_WEB_ORIGIN`、`ANOTHER_PI_WEB_TLS_CERT`、`ANOTHER_PI_WEB_TLS_KEY`。反向代理终止 HTTPS 时设置 `ANOTHER_PI_WEB_PROXY_ORIGIN` 为完整公网来源，例如 `https://web.example.com`，并保留浏览器发送的 Host。明文 HTTP 无法保护密码或会话内容。能访问未设密码实例的人可以读取会话、访问工作目录并使用本机工具。

[项目主页](https://github.com/NekoCCN/Another-Pi-Web) · [English](https://github.com/NekoCCN/Another-Pi-Web#installation) · MIT 许可
