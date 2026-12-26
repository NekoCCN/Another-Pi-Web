# 在本机管理 Pi 账号

请先用 `pi --version` 确认本机 Pi 的版本，再用 `another-pi-web serve` 在前台运行工作台。直接打开启动时输出的本机地址，点击“账号”。登录和退出都会影响使用同一 Pi 配置目录的其他会话。工作台访问密码独立管理。

1. 选中提供商，核对登录或退出的确认框。
2. 登录时只打开工作台显示的提供商链接。设备码只填在该提供商的页面上，保留原工作台窗口等待完成。OpenRouter 使用浏览器返回本机的回调。
3. 可以取消或关闭账号窗口。操作完成后刷新状态。已有会话可重载资源或重新打开。
4. 退出操作移除本机 Pi 保存的相应 OAuth 记录。要撤销远端授权或修改订阅，请使用提供商的账号设置。

界面中的登录状态只表示 Pi 配置目录内有该提供商的 OAuth 记录。列出状态时不会联网验证令牌、发起模型请求或执行 API Key 命令。API Key、企业域名、手动粘贴的认证码和自定义提供商都请在 Pi CLI 内管理。工作台不会覆盖已有 API Key。

## 支持范围

工作台只对经核验的官方 npm 版 [Pi 1.8.0](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/package.json) 启用这项集成。请满足该版本的 Node.js 要求（22.19.0 或更高），并使用可信来源安装的 Node.js 与 Pi。使用其他版本、打包为单文件的 Pi、自定义包装脚本或发生校验失败时，仍可在本机 Pi 里运行 `/login` 和 `/logout`。

| 提供商 | 本机工作台的登录方式 | 退出 |
| --- | --- | --- |
| GitHub Copilot | [github.com 设备码](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow)，企业实例请用 CLI | 支持 |
| OpenAI Codex | [设备码](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/auth/oauth/openai-codex.ts) | 支持 |
| Kimi Code、Meta、xAI | [Kimi](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/test/kimi-coding-oauth.test.ts)、[Meta](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/test/meta-oauth.test.ts) 和 [xAI](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/test/xai-oauth.test.ts) 已核对的设备码页面。其他地区或不同网址请用 CLI | 支持 |
| OpenRouter | [限定本机随机端口和回调路径的浏览器授权](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/auth/oauth/openrouter.ts)，无需粘贴地址 | 支持 |
| Anthropic、OpenAI ChatGPT、Radius | 请用 Pi 的 `/login`。此版 [Anthropic](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/auth/oauth/anthropic.ts) 的授权地址包含验证参数，[ChatGPT](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/auth/oauth/openai-chatgpt.ts) 发送本机安装标识，[Radius](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/auth/oauth/radius.ts) 可使用动态网关 | 支持 |

[GitHub Copilot 的内建登录](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/auth/oauth/github-copilot.ts)允许读取已有模型列表，工作台不代为启用受策略控制的模型。Meta 和 OpenRouter 的内建 OAuth 会申请平台访问密钥。密钥只保存在本机 Pi 凭据中，退出后如需远端失效，请在相应平台撤销。

## 授权范围和故障处理

- 仅允许手动启动、监听 `127.0.0.1` 的工作台直接管理。反向代理、带转发头的请求、远程入口和工作台托管服务都不显示提供商状态。写操作还必须通过同源及访问令牌校验。
- 账号操作按需启动独立 Node.js 子进程。工作台从当前 Pi 入口实际位置识别安装目录，校验 `@earendil-works/pi-coding-agent` 和 `@earendil-works/pi-ai` 的 `package.json` 与 `dist` 中全部 JavaScript、JSON 文件的固定摘要。第三方依赖仍由本机的可信安装提供。未通过检查时不会加载该 SDK。
- 账号进程使用内建 [OAuth 接口](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/auth/types.ts)，不加载项目扩展和 `models.json`，不继承模型密钥、调试选项、自定义网关及代理配置。必须依赖这些配置时，请改用 Pi CLI。
- 登录凭据只保存到所选 Pi 目录的 `auth.json`。按顺序使用 `ANOTHER_PI_WEB_CLI_AGENT_DIR`、`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`。使用 Pi 自带的 [FileAuthStorageBackend](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/auth-storage.ts) 加锁后复核目标条目。遇到链接、非私有凭据文件、权限不足或状态冲突时会停止操作，不会自动调整现有权限。
- 同一工作台同时只能进行一个账号操作。临时授权地址和设备码只返回给原窗口的随机请求标识，页面不写入浏览器存储。未完成的授权最长 15 分钟，有更短有效期时以提供商为准。连续 45 秒未收到原窗口轮询会结束流程。成功授权后仍需原窗口继续轮询，工作台才允许子进程写入凭据。
- 登录失败时不要把令牌、设备码、完整授权地址或 `auth.json` 发给他人。确认运行版本和本机时间，刷新状态，必要时在 Pi 中重新运行 `/login`。

## 验证

运行 `bun test test/pi-account.test.ts test/pi-account-http.test.ts`。测试用隔离目录和模拟提供商覆盖成功、拒绝、取消、过期、多窗口、并发修改和断开清理。Linux 上还通过已安装的 Pi SDK 和实际 HTTP 接口读取空配置、退出合成 OAuth 记录并验证其他条目未改动。专用测试子进程阻止出站连接并模拟提供商响应，验证六个内建登录入口、OpenRouter 本机回调以及合成凭据的写入和退出。不会登录真实账户或发起计费模型请求。
