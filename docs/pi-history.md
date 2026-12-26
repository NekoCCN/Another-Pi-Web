# Pi 历史记录、占用与恢复

Another Pi Web 只展示当前工作台已经授权的工作目录。工作目录要精确匹配，授权父目录不会授权全部子项目。Web 服务使用 `ANOTHER_PI_WEB_CLI_AGENT_DIR`、`PI_CODING_AGENT_DIR` 或默认的 `~/.pi/agent`，按此前后顺序选择 Pi 目录。请在启动器的 Pi 运行设置里先确认目录。

## 移除历史

在 CLI 历史或会话总览中选择已结束的会话，检查目录和名称后确认移除。每条记录会分别返回结果。移除成功时，工作台在原会话目录内重命名文件，保留原始字节和同一文件系统中的文件身份。浏览器只收到本次选择的标识和状态。

| 结果 | 含义与处理 |
| --- | --- |
| `deleted` | 已移入隐藏的隔离目录。仍占用磁盘空间 |
| `in_use` | Web、已登记的终端或另一个使用同一日志的进程仍在持有它。先结束当前回合，完成交接或退出该终端 |
| `stale` | 记录已变更或选择已过期。刷新列表重新核对 |
| `unsafe` | 目录、文件身份、权限或唯一性校验失败。请检查原始目录，保留现有文件 |
| `unverified` | 无法确认当前占用、注册信息、文件状态或平台支持。待终端或目录稳定后重试 |
| `failed`、`outcome_unknown` | 操作失败或无法核对最终状态。先检查原文件和隔离目录，避免覆盖已有日志 |

隔离移动支持 Linux 和具有相应句柄能力的 Windows x64 本地 NTFS。工作台会核对原始会话头、版本、目录、文件身份、选择后是否发生变更，并拒绝符号链接、重复身份和多重硬链接。工作台不会为通过检查而调整现有文件权限。

## 并发与终端

- Pi 的[原生日志](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/session-format.md)以 JSONL 存放。[Pi 1.8.0 的 SessionManager](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/session-manager.ts)可直接向文件追加记录。**独立运行、未加载扩展的 Pi 进程不参与工作台的互斥。** 移除或恢复前请关闭这些进程。不要同时在多个工具中编辑同一会话。
- Web 启动的 Pi RPC 进程和[已共享的交互终端](pi-terminal.md)使用同一套文件锁。请把 `native/web-pi-terminal.mjs` 与 `native/web-pi-history.mjs` 保持在同一目录。浏览器断开终端连接后，仍在运行的终端继续持有会话。
- 文件锁放在所选 Pi 目录下的 `sessions/.another-pi-web-locks/`。在有系统 `flock` 的 Linux 上，锁由内核管理，RPC 子进程继承同一文件描述符。所有持有者关闭描述符后锁自动释放，留在磁盘上的锁文件可以复用。参见 [flock(2)](https://man7.org/linux/man-pages/man2/flock.2.html)。
- 其他平台或没有可用系统 `flock` 时，工作台使用独占创建文件的方式申请锁，正常退出时释放。意外断电可能留下占用标记。请先确认相关工作台和 Pi 进程均已退出，保留备份并核对遗留文件。工作台不会自动清除来源不明的锁。请勿在进程运行时删除、移动或替换锁文件。

## 从会话总览恢复

在 Linux x64 上用本机浏览器直连工作台，打开**会话总览 → 已移除**。工作台只显示当前已授权工作目录内可以核验的备份。按移除时间倒序排列，每页 24 条，可加载更多。列表最多收录 1024 条，显示范围受扫描预算限制。

1. 核对会话名、原工作目录、移除时间和更新时间。先关闭仍在使用同一记录的独立 Pi 终端。
2. 点击**恢复**，核对提示后选择**恢复副本**。返回会话总览，展开原工作目录即可预览或从 CLI 历史继续该会话。
3. 恢复操作会保留原隔离副本。目标文件已存在、同一目录已有相同会话 ID 或会话仍被占用时，请先刷新列表核对。工作台不会覆盖已有日志。

工作台需要 glibc、可访问的 `/proc/self/fd` 和支持 [O_TMPFILE](https://man7.org/linux/man-pages/man2/open.2.html) 的文件系统。复制完成并重新核验后，使用 [linkat](https://man7.org/linux/man-pages/man2/link.2.html) 一次性发布独立文件。未完成的复制不会占用正式文件名。单个备份超过 256 MiB、使用其他平台或运行环境不支持时，可按下节步骤手动恢复。

## 在本机手动恢复

先关闭所有可能打开该记录的终端和工作台实例。找到原工作目录对应的 Pi 会话目录。原生文件名通常是时间戳、下划线和会话 ID 的组合。隔离后的结构如下。

```text
<Pi 目录>/sessions/--<工作目录编码>--/
  .another-pi-web-trash/
    <本次移除的随机标识>/
      <原文件名去掉 .jsonl>.trash
```

1. 在本机查看目标 `.trash` 文件的第一行。核对 `type` 为 `session`，`version` 为 3，并确认 `cwd` 和 `id` 对应要恢复的会话。
2. 确认原会话目录中没有相同文件名或相同会话 ID 的日志。若已存在，请保留两份并先检查内容。
3. 把该文件**复制**到原会话目录下，将后缀从 `.trash` 改回 `.jsonl`。避免覆盖文件或创建硬链接。下例用 Node.js 拒绝覆盖已有目标，执行时替换两个完整路径。

```sh
node -e 'const fs = require("node:fs"); fs.copyFileSync(process.argv[1], process.argv[2], fs.constants.COPYFILE_EXCL)' "/完整路径/原文件名.trash" "/原会话目录/原文件名.jsonl"
```

4. 重新启动工作台并刷新 CLI 历史，核对会话内容。原隔离副本会保留，工作台不会定期清空它。
