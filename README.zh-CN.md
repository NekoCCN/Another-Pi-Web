<h1 align="center">Another Pi Web</h1>

<p align="center"><strong>Pi CLI 的自托管开发工作台</strong><br>在会话树上切换分支，轮换模型，管理本机扩展与工具。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/another-pi-web"><img alt="npm" src="https://img.shields.io/npm/v/another-pi-web?style=flat-square&amp;logo=npm&amp;color=cb3837"></a>
  <a href="#快速开始"><img alt="Bun 1.3 及以上" src="https://img.shields.io/badge/Bun-1.3%2B-f2ceab?style=flat-square&amp;logo=bun"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-137c70?style=flat-square"></a>
</p>

<p align="center"><a href="#快速开始"><strong>快速开始</strong></a> · <a href="#功能特色">功能特色</a> · <a href="#目录">目录</a> · <a href="#本地开发">本地开发</a> · <a href="README.md">English</a></p>

<table align="center" width="100%">
<tr>
<td width="33%" align="center"><a href="#会话与工作区"><strong>会话接续</strong></a><br>查看终端历史与运行状态</td>
<td width="34%" align="center"><a href="#会话树与模型轮换"><strong>会话树与模型轮换</strong></a><br>从书签继续另一条思路</td>
<td width="33%" align="center"><a href="#跨平台插件"><strong>使用 Codex 插件</strong></a><br>预览技能、模板与兼容 MCP</td>
</tr>
</table>

![Another Pi Web 桌面版，展示会话列表、代码对话与工具设置](docs/screenshots/workbench.png)

## 功能特色

在浏览器里使用本机 Pi CLI。工作台沿用 [OmO Web](https://github.com/NekoCCN/OmO-Web) 的会话栏、对话区和运行详情，通过 [Pi RPC](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/rpc-commands.md) 连接 Pi。可独立运行，无需安装 OmO。

从左下角的「Pi 账号」查看可用提供商。用 `/trust` 检查项目信任，打开 `/tools` 选择工具，再从 `/packages` 核对启用的扩展。原生会话树保留此前的分支，便于比较模型回复。

## 目录

| 用途 | 章节 |
| --- | --- |
| 入门 | [快速开始](#快速开始) · [离线安装](#离线安装) · [会话与工作区](#会话与工作区) |
| 日常开发 | [会话树与模型轮换](#会话树与模型轮换) · [功能入口](#功能入口) · [子代理](#子代理) · [跨平台插件](#跨平台插件) |
| 检查结果 | [文件与开发服务预览](#文件与开发服务预览) · [移动端与外观](#移动端与外观) |
| 运维 | [配置与限制](#配置与限制) · [部署](#部署) · [本地开发](#本地开发) · [常见问题](#常见问题) |

## 快速开始

准备 [Bun](https://bun.com/docs/installation) 1.3 以上和 [Pi CLI](https://github.com/earendil-works/pi/tree/v1.8.0/packages/coding-agent)。本项目在 Linux、Bun 1.4.5 和 Pi CLI 1.8.0 下验证。官方 npm 版 Pi 1.8.0 需要 Node.js 22.19.0 或更高版本。在要操作的项目目录中运行以下命令。

```sh
npm install -g another-pi-web
another-pi-web
```

### 从源码启动

```sh
pi --version
git clone https://github.com/NekoCCN/Another-Pi-Web.git
cd Another-Pi-Web
bun install --frozen-lockfile
bun run start
```

打开 [http://127.0.0.1:4319](http://127.0.0.1:4319)，点左下角的「Pi 账号」检查登录，再选目录、新建会话。首次启动会编译前端，之后可用 `bun run serve` 复用构建。修改前端代码后重新执行 `bun run build`。

默认工作目录是启动目录。要操作其他项目，可在启动时指定已有的绝对路径。Linux 和 macOS 的多个路径之间用 `:`，Windows 用 `;`。

```sh
ANOTHER_PI_WEB_WORKSPACES="$HOME/OpenProjects/my-project" bun run start
```

第一次使用可以先发送「只阅读项目文件，告诉我测试命令及其出处，不要修改文件」。在回复中展开工具调用，检查读取的文件与命令。模型请求可能消耗账号额度。

### 离线安装

要从其他项目目录启动，可先在已安装依赖的源码目录打包。以下命令在 Linux 上校验本地文件并安装启动器，需要 Node.js 18 及以上。Pi CLI 自身仍需满足上面的 Node.js 要求。

```sh
bun run npm:pack
(cd dist/npm && sha256sum -c another-pi-web-0.1.2.tgz.sha256) &&
  npm install --global --offline --ignore-scripts ./dist/npm/another-pi-web-0.1.2.tgz
another-pi-web --version
```

在目标项目目录运行 `another-pi-web tui`，选择「启动 Web」。只用启动环境时运行 `another-pi-web serve`。安装包包含构建结果，仍需本机的 Bun 和 Pi CLI。

## 会话与工作区

在侧栏选目录，打开「会话管理」预览历史。要从不同角度继续同一问题，可以复制会话。新会话有独立的对话记录，同一目录里的文件仍然共享。

只想观察进度时使用「跟随」。要从浏览器投递指令，按[终端连接说明](docs/pi-terminal.md)显式加载共享扩展。请避免两个进程同时写入同一份日志。

### 消息与命令

输入 `@` 引用文件，输入 `/` 搜索可用操作。任务进行时，可以转向当前任务或把后续要求放进队列。审批前请核对命令和工作目录。停止后若出现「退回的消息」，在刷新前取回需要的文字。

## 会话树与模型轮换

1. 打开「详情 → 概览 → 会话树」，给要比较的提问加书签。可按消息类型筛选节点，找不到较早的节点时先加载更多历史。
2. 从节点恢复草稿并修改提问，或切换到已有分支。勾选分支摘要会调用模型。若终端已改变当前位置，请重新读取会话树。
3. 在「详情 → 模型」中固定要对比的模型，按顺序轮换。`/scoped-models` 能对照本次会话与全局规则。仅在浏览器调整顺序无需改动 Pi 配置。

[书签与轮换说明](docs/pi-tree-models.md)列出了保存范围。书签写入原生日志，请勿包含密钥。保存全局规则后，用新会话检查效果。

## 功能入口

| 位置 | 可执行的操作 |
| --- | --- |
| 侧栏底部的 **Pi 账号** | 查看内建 OAuth 状态、在本机授权、取消和退出。见[提供商支持列表](docs/pi-account.md) |
| 详情 → **模型** | 筛选和切换模型，按本浏览器固定的顺序前后轮换。`/scoped-models` 可读取[Pi CLI 的轮换范围](docs/pi-tree-models.md#管理-pi-cli-的轮换范围)，复制到浏览器，或确认后保存全局规则供新会话使用 |
| 详情 → **工具** | 选择允许的工具、处理审批、设置投递和重试、重载资源、导出 HTML。更改全局设置前会提示其影响 |
| 工具 → **MCP 服务与工具** | `/mcp` 查看连接、工具数和[个人配置](docs/pi-mcp.md)，可启停服务、调整可见性和重连。支持符合要求的同源 HTTP 服务登录和本机退出。跨域与自定义认证请使用 Pi 终端 |
| 工具 → **Pi 扩展包与资源** | `/packages`、`/plugins`、`/config` [注册本地包、筛选和启停包内资源](docs/pi-packages.md)。`/trust` 查看和保存[当前目录的信任决定](docs/pi-trust.md) |
| 工具 → **历史检查与导入导出** | `/history-check`、`/import` 和 `/export` 可检查日志、导入独立副本、[导出分支或整棵会话树](docs/pi-history.md) |
| 工具 → **llama.cpp** | `/llama` 使用 Pi 配置的[本机模型路由](docs/pi-local.md)，可加载、卸载、同步、下载和暂停 |
| 工具 → **分享对话正文** | `/share` 先生成可编辑的文字副本，选择复制、下载、系统分享或[发布非公开 Gist](docs/pi-local.md#分享前先检查正文)。`/bug` 和 `/debug` 生成本机诊断 ZIP |
| 详情 → **扩展** | `/codex-plugins` 或 `/plugin-bridge` [预览、插入草稿或在新会话使用 Codex 技能、模板与兼容 MCP](docs/plugin-bridge.md)。`/changelog` 查看已安装 Pi 的更新日志 |
| 工具 → **技能** 和 **提示模板** | 用 `/skills` 和 `/templates` 浏览 Pi 返回的条目。点选名称将调用命令插入草稿开头，发送前可编辑 |
| 详情 → **概览** | 浏览[会话树、书签和分支](docs/pi-tree-models.md)，选择节点恢复草稿或切换分支。可选的分支摘要会调用模型 |
| 输入框 → **队列** | 用 `/queue` 在概览中查看排队输入，`/retry` 打开投递与重试设置 |
| 侧栏 → **会话管理** | 按项目预览并管理原生历史。移除日志会保留本机副本，详见[记录恢复与占用检查](docs/pi-history.md) |
| 侧栏 → **实时 / 跟随** | 只读查看，或连接[明确共享的 Pi 终端](docs/pi-terminal.md)进行投递、停止、分支和断开 |
| 对话区和输入框 | 查看流式回复、工具结果和审批，选择模型、思考档位和模式，发送、转向、排队或停止。用 `@` 引用文件，回形针上传附件，`/` 查找命令 |
| 详情 → **子代理** | 创建子任务、查看输出、追加指令或中止。本机子任务沿用当前会话的模式、工具和审批设置。更改权限前请结束本机子任务 |
| 详情 → **待办** | 查看会话实际报告的任务、状态和历史 |
| 输入框 → **提示词库** | 编辑并启用项目说明，按需插入草稿，或在首轮、压缩后及每次普通输入时附加 |
| 输入框下方与 **概览** | 查看上下文、缓存和用量，预览或设置模型压缩阈值。统计内容取决于模型与 CLI 的回执 |
| 会话标题栏 | 新建分支、复制会话、重命名、归档，或在可用时交回本机 CLI |

## 子代理

用 `/tasks` 查看本会话的子任务，包括主模型发起的任务。展开一项可查看模型、输出和子对话。任务运行期间可以发消息或取消。用 `/agents` 打开「单次派发」，直接选本机子代理或 ACP 后端，无需配置角色。

同时运行多项任务时，点「悬浮阅读」，用顶部菜单切换子代理。每项都有独立的对话、工具调用和结果。窗口可见时，工作台约每 750 毫秒读取一次进行中的记录。后端提供增量输出时，命令结束前就能看到预览。

在标准模式下，[Pi 扩展](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) 注册 `subagent`。如果已有同名工具，Web 工具改用 `omo_subagent`。两个名称都被占用时保留已有工具。「Pi 插件调用」列出当前对话中可识别的 `pi-subagents` 调用，点「查看消息」可跳回原文。后台任务的工具回执只表示已返回，完成情况以任务结果为准。

在「Pi 插件调用」中可同时展开多个子任务。Linux 上使用原生 Pi 会话目录时，工作台会核验当前进程启动的 `pi-subagents` 前台 `tasks[]` 任务。核验通过后，每张展开的卡片约每 800 毫秒刷新一次，最多显示最近 32 条记录，每条最多 2,048 个字符。旧会话、后台任务或无法核验归属时，只显示插件提供的进度和摘要。

可以直接对主模型说「请先列出可用后端，再委派一个子代理只读检查当前项目」。在工作台核对目标和任务内容后确认。Web 工具只传 `prompt` 就会使用本机子代理。也可以用 `backend` 指定 ACP 后端，或用 `subagent_type`、`category` 选择角色或分类，三者只选一个。设置 `run_in_background` 可后台运行。工具支持列出最近的委派任务、查询后端模型，以及按 `task_id` 查看输出或取消任务。

并行修改时请分配不同的文件。外部程序的配置见[可选的外部代理](#可选的外部代理)。

## 跨平台插件

在本机直接打开前台独立实例，输入 `/plugin-bridge`。工作台从本机 Codex 个人目录读取资源，无需同时启动另一个网页服务。

- **只用一次**。预览模板，填写参数，检查展开后的正文再追加到草稿。不会自动发送。
- **同一会话多次使用**。最多选择 24 项，核对来源、调用名与服务地址，确认后在同一目录新建会话。重新打开历史时需要再次选择。
- **兼容范围**。支持文本技能、提示模板和部分无凭据的 HTTPS 或回环 HTTP MCP。不会转移令牌、请求头或启动命令。Codex 的应用和钩子仍需 Codex 运行环境。

例如，若列表里有 `inspect.md`，可在新会话用 `/codex-inspect "登录表单" 回归测试`。以核对页显示的名称为准。详见[支持范围与来源检查](docs/plugin-bridge.md)。

## 文件与开发服务预览

用回形针添加输入文件。需要下载构建产物时，可以请模型用 `send_file` 交付具体文件。要比较多组数据，可以参考 [GenUI 表单](docs/genui-examples.json)和[关系图](docs/genui-relations.json)。

在已设置访问密码且会话提供 `send_link` 的实例中，先启动项目的开发服务，再请模型发送服务地址。例如「用 send_link 预览 http://127.0.0.1:5173」。在返回卡片里选「内嵌预览」或「打开网页」。地址从工作台主机访问，只应打开可信页面。预览闲置 30 分钟或创建满 8 小时后过期。

## 移动端与外观

使用 `/theme` 选择明暗模式、界面语言或预览 Pi 配色。应用的 Pi 配色只保存在当前浏览器。需要查看快捷键时输入 `/keybindings`。

<details>
<summary>手机深色界面与交互式内容示例</summary>

<img src="docs/screenshots/mobile.png" width="320" alt="手机端的 Pi 模型提供商界面">
<img src="docs/screenshots/model-scope.png" width="320" alt="手机端查看本会话轮换范围并编辑 Pi 全局规则">

截图使用隔离的测试配置、真实 Pi CLI 和本机模拟模型响应。工作台支持文件交付、[交互表单](docs/genui-examples.json)、[关系图](docs/genui-relations.json) 和[练习](docs/genui-practice.json)。受保护的实例还可打开本机开发服务预览。

</details>

## 配置与限制

- `/quit` 和 `/exit` 确认后关闭当前空闲会话，保留历史和工作台服务。
- 默认启动 `pi --mode rpc`。独立终端须显式加载 `native/web-pi-terminal.mjs` 才能被工作台发现。未加载的进程不参与互斥，请勿同时写入或移走同一日志。
- 仅本机直连、前台启动且官方 npm 版 Pi 1.8.0 通过校验时开放账号管理。9 个内建 OAuth 提供商中，GitHub Copilot、Kimi Code、Meta、OpenAI Codex、OpenRouter 和 xAI 可从网页开始授权。其余登录方式和自定义凭据请在 Pi 中管理。退出影响共用同一配置的所有会话。
- `/login`、`/models`、`/tools`、`/export` 和 `/reload` 有对应界面。`/theme` 设置网页外观与语言，`/keybindings` 查看网页快捷键。直接运行 Shell 默认关闭，需要时查阅[前台启动设置](packaging/npm/README.md)。
- 停止时工作台会先请求 Pi [清空队列并返回消息](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/rpc-commands.md#clear_queue)。点「退回的消息」可把文字追加到草稿。退回列表只保留在当前页面，刷新前请处理，图片需重新附加。
- Pi 的工具设置只约束直接提供给模型的工具。扩展可执行本机代码，请只加载可信扩展。Pi 不提供操作系统级的沙箱隔离。
- 工作台状态默认保存在 `~/.another-pi-web`，可通过 `ANOTHER_PI_WEB_DATA` 改写。CLI 的配置和历史优先取 `ANOTHER_PI_WEB_CLI_AGENT_DIR`，随后为 `PI_CODING_AGENT_DIR`，最后为 `~/.pi/agent`。工作台访问密码与模型账号分别管理。
- 默认只监听本机。获准访问的人可以操作工作目录并调用本机工具。远程访问前请配置[密码和 HTTPS](packaging/npm/README.md#访问保护)。不要把未受保护的服务直接暴露到网络。

### 可选的外部代理

未配置 ACP 时可使用本机子任务。只在信任相应程序时，将 `ANOTHER_PI_WEB_ACP_MANIFEST` 设为私有 JSON 文件的绝对路径，使用实际程序路径及其 ACP 启动参数。

```json
{ "version": 1, "roles": { "external-demo": { "command": "/absolute/path/to/agent", "args": ["--acp"] } } }
```

清单指定可在本机执行的程序。在工作台里选择已配置的后端、角色、模型和临时覆盖项。外部 ACP 程序有自己的权限和审批规则，请在启动前核对。子任务会独立消耗模型额度。

已使用 Extra 的用户可以在启动器的「Pi 运行设置 → 选择 ACP 清单」中选取 `~/.omo/acp-manifest.json`。直接运行 `serve` 时需指定清单路径。

```sh
ANOTHER_PI_WEB_ACP_MANIFEST="$HOME/.omo/acp-manifest.json" another-pi-web serve
```

用 `/extensions` 打开「扩展 → ACP 后端」查看模型和登录状态。用 `/agents` 打开「子代理」，在「角色与分类」中调整绑定，或在「单次派发」中运行任务。工作台单独保存覆盖项，不改写 Extra 清单。各后端需要单独登录，验证和派发可能消耗额度。

每个角色或分类都可以选择「跟随后端默认」，在每次派发时自动获取模型，也可以从实时列表中选定固定模型。Thinking 档位可以单独保存。如果新模型不支持该档位，任务会在发送提示词前停止。单次派发临时选用其他模型不会改写绑定。

## 部署

### 直接使用 HTTPS

在启动器的「访问设置」里选择网卡、设置密码并生成证书，或指定现有证书。使用前台命令时，可用 `another-pi-web password-file <path>` 创建密码文件。私钥和密码文件仅应允许服务用户读取。

### 反向代理

代理负责 HTTPS 时，将 `ANOTHER_PI_WEB_PROXY_ORIGIN` 设为浏览器实际访问的完整来源，如 `https://web.example.com`。转发时保留原始 Host，后端监听回环地址。账号变更、插件转接等要求本机直连的操作请在开发机上完成。

### 服务管理

先停止同端口的前台实例，再运行 `another-pi-web service register`。用 `service status` 查看状态，`service restart` 重启，卸载前用 `service unregister` 注销。Linux 使用用户级 systemd，Windows 使用当前用户的计划任务。

### 配置速查

| 环境变量 | 用途 |
| --- | --- |
| `ANOTHER_PI_WEB_BIN` | 指定 Pi 可执行文件 |
| `ANOTHER_PI_WEB_WORKSPACES` | 允许打开的初始工作目录 |
| `ANOTHER_PI_WEB_HOST`、`ANOTHER_PI_WEB_PORT` | 监听地址和端口 |
| `ANOTHER_PI_WEB_PASSWORD_FILE` | 工作台密码文件路径 |
| `ANOTHER_PI_WEB_ORIGIN`、`ANOTHER_PI_WEB_TLS_CERT`、`ANOTHER_PI_WEB_TLS_KEY` | 直接使用 HTTPS 时同时指定来源、证书和私钥 |

完整配置见[安装与访问保护](packaging/npm/README.md)。

## 本地开发

| 路径 | 职责 |
| --- | --- |
| [src/main.ts](src/main.ts)、[src/server.ts](src/server.ts) | 启动、访问控制与 HTTP 路由 |
| [src/provider](src/provider)、[native](native) | Pi 通信、原生工具与会话适配 |
| [src/web](src/web)、[public](public) | 浏览器交互、页面和样式 |
| [test/provider](test/provider) | 原生 CLI、本机模拟模型和浏览器集成测试 |

### 检查与打包

```sh
bun run check
bun run verify:native
bun run test
bun run npm:pack
```

- `check` 运行 TypeScript 检查。`verify:native` 检查 CLI、HTTP 和浏览器集成。`test` 先构建前端，再运行全套测试。真实 CLI、浏览器和特定操作系统的用例需要相应环境。见[验证说明](docs/VERIFY.md)。
- `npm:pack` 在 `dist/` 和 `dist/npm/` 输出可独立运行的归档、离线安装包和 SHA-256 校验文件。命令不会发布到 npm。安装后可运行 `another-pi-web tui`。

## 常见问题

| 现象 | 排查方法 |
| --- | --- |
| 无法找到 Pi | 在启动工作台的环境执行 `pi --version`。后台服务的 PATH 可能不同，可指定可执行文件的绝对路径 |
| 历史为空 | 先核对项目目录和 CLI 配置目录，再检查终端连接方式 |
| 插件列表里没有预期资源 | 核对[扫描目录](docs/plugin-bridge.md)，确认资源已安装、未禁用，源文件有改动时刷新列表 |
| 页面没有显示刚改的界面 | 重新执行 `bun run build` 后刷新。离线安装的实例需要重新打包、安装并重启 |
| 没有找到终端命令 | `/hotreload` 保留在 Pi 终端。网页刷新原生资源可用 `/reload` |

设计和交互约定见 [DESIGN.md](DESIGN.md)。本项目基于 OmO Web 的 MIT 许可代码，保留原作者声明，见 [LICENSE](LICENSE)。
