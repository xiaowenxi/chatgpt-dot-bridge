<p align="center"><img src="page/icon.png" width="96" alt="ChatGPT Dot"></p>

# ChatGPT Dot · 仅用 Orbit

本分支从 **0.4.0** 起，Magpie、OpenCode、本地网关和控制台的模型请求都只走 Orbit。安装或升级后直接生效。Orbit 无法处理请求时，插件返回错误。读图和工具调用继续使用 Responses，独立生图和改图暂停。

这是使用个人 ChatGPT 登录的非官方插件。服务端可能调整接口和计费规则。**判断 Codex 额度变化，请查看对应账号的官方用量。**

## 安装与升级

需要 Magpie 0.1.1340 或更高版本。读图和工具调用需要 Node.js 22 或更高版本。请从指定分支安装。[源代码](https://github.com/xiaowenxi/chatgpt-dot-bridge/tree/feat/orbit-multimodel)

```sh
magpie plugin add 'github:xiaowenxi/chatgpt-dot-bridge#feat/orbit-multimodel'
magpie plugin list
```

macOS 终端找不到 `magpie` 时，可把命令中的 `magpie` 换成 `/Applications/magpie.app/Contents/MacOS/magpie`。

1. 确认列表显示上述来源、版本 **0.4.2 或更高**，且插件处于启用状态。已安装本分支的用户可在 Magpie 中更新 ChatGPT Dot，重新加载插件后再核对版本。若仍显示旧版，请先检查安装来源、分支和更新状态。
2. 首次使用时运行 `magpie plugin login codex-aeon`，按提示登录。已有有效登录可直接使用。`codex-aeon` 是 Magpie 沿用的提供商 ID。
3. 在 Magpie 中选择 **ChatGPT Dot** 下的模型，例如 `gpt-6.3-astra`。发送“只回复 OK”，在 ChatGPT Dot 控制台展开「最近 10 次请求」，按时间和模型核对通道、状态。
4. 如需本地网关，在 ChatGPT Dot 页面点「同步本机登录」或设置访问令牌。使用页面显示的地址及「访问密钥」里的 `cae_…`。默认 OpenAI 基址为 `http://127.0.0.1:14326/v1`，Anthropic 基址为 `http://127.0.0.1:14326`。关闭 `local_proxy` 可停用本地网关和控制台。

**代理和 Windows 工作目录（0.4.5）**　只使用代理环境变量时，请在启动 Magpie 前设置 `HTTPS_PROXY`，例如 `http://127.0.0.1:7890`。Orbit 加密连接按 `HTTPS_PROXY`、`ALL_PROXY`、`HTTP_PROXY` 的顺序选用 HTTP 或 HTTPS 代理。每项先查标准变量，再查 Magpie 传入的同名变量（如 `MAGPIE_HTTPS_PROXY`），同名变量优先用小写。`NO_PROXY` 或 `MAGPIE_NO_PROXY` 可填逗号分隔的主机名、带端口的主机名、`.example.com` 或 `*`。代理失败时会返回错误。本机工具服务始终直连。更改环境变量后请重新启动 Magpie。

Windows 工具服务使用插件工作目录启动，支持 `cwd: D:\项目` 和 `cwd: D:/项目`。如需指定 Node.js，请将 `CHATGPT_DOT_NODE` 设为 `node.exe` 的完整路径。

## 接口与支持范围

| 请求 | 接口 | 行为 |
| --- | --- | --- |
| 纯文本，含流式 | `/v1/responses`、`/v1/chat/completions`、`/v1/messages` | Orbit 文本 |
| 图片识别、工具调用 | `/v1/responses` | Orbit 工具，由客户端执行工具并回传结果 |
| 协议检测、逐个检测已选模型、流式测速 | 控制台 | 向 Orbit 发送实际文本请求，速度按输出长度估算 |
| 独立生图、改图 | `/v1/images/generations`、`/v1/images/edits`，含省略 `/v1` 的写法 | 暂停，返回 HTTP 400 和 `image_generation_disabled` |
| 结构化 JSON 输出 | `json_schema`、`json_object` | 通用请求返回 HTTP 400 和 `unsupported_response_format`。Magpie 的 Codex 标题和提示词建议有专门处理 |
| 文件输入、Chat 或 Anthropic 的读图和工具请求 | 对话接口 | 返回 HTTP 400，按错误提示调整输入或接口 |

读图和工具调用支持 `gpt-6.3-astra`、`gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.1-terra`、`gpt-6.1-sol`、`gpt-6-sol`、`gpt-6-luna`、`gpt-6-astra`、`gpt-5.6-luna`。图片作为用户消息的 `input_image` 输入，图片内容可用 data URL 传入。[模型清单](lib/constants.mjs)

**Codex Ultra 思考档位**仅适用于 Magpie 中 `gpt-6.3-astra` 的 Responses 请求。插件默认开启“识别 Codex 的 Ultra”（`codex_ultra_detect`）。当档位为 `max`，且开发者消息中最后一条 `<multi_agent_mode>` 指令开启了主动分派时，插件将主代理的请求按 `ultra` 发送，子代理仍用 `max`。如需所有 `max` 请求都用 `ultra`（含子代理），可开启 `astra_always_ultra`。这个开关默认关闭，开启后优先于自动识别。

**Codex 完全访问模式**下，从 0.4.2 起，若客户端明确指定 `danger-full-access` 和 `approval_policy = never`，插件会在新建 Orbit 工具会话时同步 `never`，提示模型用现有权限执行允许的操作。更新插件或切换审批模式后，请新开对话以应用新设置。

**续接工具调用**时，客户端可直接提交 `function_call_output` 或 `custom_tool_call_output`。沿用原账号、模型、对话、工作目录和调用编号。Magpie 更换工具进程或原连接已关闭时，客户端可随结果带回本批完整的调用记录。Dot 核对调用签名和每项回执后，会在新连接上继续当前任务，拦截恢复轮中已核实的相同工具操作。日志中的 `recover_tools` 表示进入了这个恢复流程。原会话已丢失且无法核对回执时，Magpie 托管模式返回 HTTP 400，独立工具服务返回 HTTP 409。此时先核对本机执行结果，再继续对话。

从 0.4.1 起，插件按对话编号区分主对话和后台生成描述的任务。转发 Codex 请求时请保留 `client_metadata.thread_id` 或 `thread-id` 请求头。缺少这两项时，插件依次使用 `client_metadata.session_id`、`session-id` 请求头和 `prompt_cache_key`。同一对话请沿用同一编号。旧客户端全程省略编号时仍可按原方式续接。

**Codex 会话标题和提示词建议**从 0.4.4 起由 Magpie 选择模型。请求到达 Dot 后，插件按 Codex 任务模板识别并检查结果。标题使用独立连接，首次等待 12 秒，超时后再试一次，最多再等 14 秒。提示词建议可以使用工具。工具服务重启后，只有能核对原建议任务及最近一批完整回执时，插件才会自动利用回执生成建议，恢复时关闭工具。Codex 可以返回空建议列表。

**多账号使用**时，Magpie 和网关分别使用各自选中的登录账号。插件启动的工具服务通过私有管道接收本次请求的登录凭证，读图、工具和文本使用同一入口的账号。默认使用本机端口 `14332`，可通过 `CHATGPT_DOT_ORBIT_NATIVE_PORT` 调整。端口被占用时，新进程会选择其他空闲本机端口。

客户端省略工作目录时默认使用插件专用目录，工具权限由客户端管理。

## 给 AI 的安装、使用与排障规范

1. **先确认来源。** 仅按上方完整 GitHub 分支命令安装。只写包名可能装到上游版本。先用 `magpie plugin list` 检查同名插件和启用状态，再核对加载目录中的 `package.json` 和 Magpie 插件目录下 `bun.lock` 记录的提交号。多个来源同时启用时，先确认 `codex-aeon` 由哪个插件提供。
2. **沿用固定通道。** 0.4.0 忽略旧的 `orbit_mode`、`orbit_legacy_fallback`、`image_dot_fallback`、`CHATGPT_DOT_ORBIT_MODE` 及旧网关的切换设置。旧图片请求头也无法恢复生图。禁止为排障切到 Aeon、Codex 图片接口或其他提供商。升级时保留用户登录、访问密钥和对话模型选择。
3. **核对实际调用。** 确认版本后用单次短文本测试。最近记录应显示「Orbit 文本」或「Orbit 工具」且状态为「完成」。客户端自动附带工具时也会出现「Orbit 工具」。需要读图或工具时，分别用普通截图和一次只读工具调用验证实际输出。协议检测和测速也会发出请求，按需执行。
4. **遇错停止重复请求。** 看到「Orbit 拦截」时核对协议、模型和输入类型。生图、改图请向用户说明暂停状态。工具服务启动失败时检查 Node.js、工具服务日志和当前入口的登录状态。出现 Aeon 模型记录或旧开关时，检查旧进程、安装来源、插件版本和客户端实际使用的网关地址。
5. **报告可复核的信息。** 写明来源、版本、提交号、时间与时区、模型、入口、通道、状态、错误码及重试情况。仅提供脱敏记录，隐藏令牌、访问密钥、账号标识和会话正文。

### 如何核对额度

「最近 10 次请求」用于核对已记录的调用。带网关访问密钥请求 `GET /v1/dot/usage` 可查看 `transport: "orbit"` 和进程内统计。工具服务和宿主另行发起的任务可能单独统计。登录、模型列表及账号额度查询也会产生网络请求。Orbit 启动参数保留 `threadStartKind: "aeon"` 和 `aeon_kind: "orbit"`，判断通道时应结合实际调用记录。[Orbit 协议](lib/orbit-client.mjs)

部分响应使用 0 填充 Token 用量。2026 年 12 月 10 日的测试中，Codex 5 小时和 7 天额度整数读数前后相同，显示精度和统计延迟限制了结论。**请勿据此承诺零扣费。** 排查时对照同一账号的官方读数、请求时间，以及标题生成、其他客户端和排障 Agent 的并发请求。

## English

Version 0.4.0 of this unofficial fork routes model calls and console probes exclusively through Orbit. Errors reach the caller. Legacy transport switches, legacy transport environment overrides and image routing headers are ignored. Use the branch-specific installation command above, verify the source and version with `magpie plugin list`, then sign in with `magpie plugin login codex-aeon`. The provider ID is retained for compatibility.

Use Responses, Chat Completions or Anthropic Messages for text. Use Responses with a supported model for images as input and client tools. The managed bridge requires Node.js 22+ and uses the calling provider’s account. Keep the same model and account when returning tool results. Missing tool sessions return HTTP 409. Structured JSON output requests return HTTP 400. Standalone image generation and edits return HTTP 400 with `image_generation_disabled`.

Installation agents should verify the loaded commit, check a short request in recent diagnostics and report redacted errors. Never switch providers to work around an error. Zero token fields can be placeholders. Check official account meters for billing.

## License

MIT
