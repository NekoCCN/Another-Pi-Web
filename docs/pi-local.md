# Pi 本机工具

## 本机模型与更新日志

打开 `/llama`，点「读取路由状态」。工作台只联系 Pi 已配置的回环 llama.cpp 路由。可用 `LLAMA_BASE_URL` 指向本机服务地址，例如 `http://127.0.0.1:8080/v1`。浏览器无法指定其他主机、认证信息或请求参数。密钥由 Pi 持有，查看普通设置不会触发路由访问。

- 选择已列出的模型后，可以加载、卸载、暂停下载或取消加载。这些操作会影响共用路由的其他程序。若状态已变化，请刷新后重选。
- 下载字段接受 `owner/repository` 和 `owner/repository:Q4_K_M` 等标识。下载可能占用大量网络带宽、内存和磁盘，请确认模型来源和本机资源。收到提交回执后刷新检查结果。
- 「同步到 Pi 模型列表」请求 Pi 刷新 llama.cpp 缓存。使用单模型模式或没有对应管理接口的旧版路由时，部分操作不可用。参见 [Pi 1.8.0 与 llama.cpp](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/llama-cpp.md)。

`/changelog` 读取当前安装的官方 npm 版 Pi 的更新日志。可在版本列表里查看旧条目。打开页面不会下载或更新软件。无法核实安装目录时，可以打开[官方更新日志](https://pi.dev/changelog)。

## 分享前先检查正文

执行 `/share`，点「准备 Markdown 正文」。工作台核对当前分支和磁盘日志，提取用户与助手正文，应用上下文编辑并省略工具、思考、附件、系统提示和其他分支。普通文字里仍可能含有密钥、网址或粘贴的文件，请先删改。编辑只改变预览，清空预览不会删除会话。

- 复制、下载都在本机进行。支持系统分享的浏览器会额外显示「系统分享」，由你选择接收应用。
- 在本机前台工作台点「核对 GitHub 账号」，本机会调用已安装的 `gh` 联网核对 GitHub.com 登录账号，此时不会上传正文。确认账号与文字后，在两分钟内输入 `GIST` 并再次确认。只有核对过的 `pi-session.md` 会发送，最多 96 KiB。改动正文、切换账号或重复确认都会使旧确认失效。
- **任何得到非公开 Gist 链接的人都可以查看和转发。** 如果发布结果未知，请先在 GitHub 检查，避免重复发布。清空预览不会撤回已发布的内容。参见 [GitHub 对公开及非公开 Gist 的说明](https://docs.github.com/en/get-started/writing-on-github/editing-and-sharing-content-with-gists/creating-gists)。
- Web 分享使用编辑后的文字。要使用 [Pi 原生分享](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/sessions.md#export-or-share-a-session)的 Radius 组织空间或完整 HTML 查看器，请在终端操作。导出 HTML 和 JSONL 可使用 [`/export`](pi-history.md)。

## 导出诊断包

在空闲会话中执行 `/bug` 或 `/debug`，填写问题说明并下载本机 ZIP。默认含运行环境、会话标识、模型信息和失败回合的基本信息，排除原始错误、凭据配置与会话正文。勾选后才包含当前分支原始 JSONL，可能有工具输出、文件和敏感信息。分支最多 8 MiB，压缩包最多 12 MiB。

生成依赖安装目录中的 [Pi 原生诊断模块](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/bug-report.ts)。工作台不会自动上传。分享前应先核对 ZIP 内的文件。
