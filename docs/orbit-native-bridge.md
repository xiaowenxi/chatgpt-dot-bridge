# Orbit 原生工具桥

## 结构

```text
Client / Codex
  -> Magpie 3425 或本地网关 14326
  -> plugin/index.mjs 或 plugin/server.mjs
  -> lib/orbit-native-sidecar.mjs
  -> lib/orbit-native-server.mjs (127.0.0.1:14332)
  -> Orbit WebSocket (9 个 Dot 模型，按请求 effort/tier/contextWindow)
```

插件进程负责按需启动并健康检查 sidecar。sidecar 负责保持同一个 Orbit thread/turn，并把
`item/tool/call` 转成客户端能识别的 `function_call` / `custom_tool_call`；客户端执行工具后，
下一次请求把 `function_call_output` 送回 sidecar，sidecar 再回给同一个 Orbit 等待中的调用。

## 模型、入口与参数透传

- 支持 `ORBIT_NATIVE_MODELS` 全部 9 个 Dot 模型（`gpt-6.3-astra`、`gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.1-terra`、`gpt-6.1-sol`、`gpt-6-sol`、`gpt-6-luna`、`gpt-6-astra`、`gpt-5.6-luna`）。
- 纯文本请求走原有 Orbit 文本路径；Responses 请求带工具或图片时走原生工具桥。
- 模型请求仅走 Orbit。回传工具结果可省略工具声明。使用原账号与模型续接，工具会话丢失时返回 409。
- 插件通过私有管道向子进程传递当前请求凭证，HTTP 只带一次性票据。单独从命令行启动工具服务时使用本机 Codex 登录。
- 透传 `service_tier`、872K 上下文窗口（`model_context_window`）、推理强度（含 `max_effort` 默认档）与推理摘要（轮次完成时输出 `reasoning` 项及 `response.reasoning_summary_*` 事件）。
- 工作目录优先从请求的 `<cwd>` 或 `CHATGPT_DOT_ORBIT_ROOT` 解析，未提供且开启 `orbit_default_workspace` 时兜底使用插件专用空目录，通过 `x-orbit-root-b64` 传给 sidecar。

## 端口与会话清理

- 默认监听 `127.0.0.1:14332`，可通过环境变量 `CHATGPT_DOT_ORBIT_NATIVE_PORT`（或 CLI `--port`）覆盖。插件启动的子进程遇到端口占用时会选择其他空闲本机端口。
- 空闲会话自动清理：默认空闲超时 `30` 分钟（`CHATGPT_DOT_ORBIT_SESSION_TTL_MS` / `--session-ttl-ms`）、最大并发缓存会话数 `64`（`CHATGPT_DOT_ORBIT_MAX_SESSIONS` / `--max-sessions`）；正在处理请求的会话不会被误清，已断开的会话立即回收 WebSocket 与 `response_id`/`call_id` 索引。

## 工具和 MCP

- 工具如果直接出现在 Codex 请求里，保留 `name` 和 `namespace` 返回给 Codex。
- 工具数量超过阈值时，sidecar 只注入 `local__exec_command` 和 `mcp_call`，MCP 目录放在
  developer instructions 中，避免一次塞入几百个工具。
- `mcp_call` 的参数格式是：

```json
{"namespace":"mcp__...","tool":"...","arguments":{}}
```

如果 Codex 请求里没有某个 MCP 工具，sidecar 无法让 Codex 执行它；这属于 Codex 的工具
目录或 MCP 启动结果，不是 Orbit 丢弃了工具。

## 图片

支持 Responses 顶层 `input_image`、content 内的 image、data URL 和 http(s) 图片地址。
图片按 Orbit 的 `{type:"image", url}` 格式发送；日志只记录数量和 MIME，不打印 base64。

## 当前限制

- 不支持工具输出图片的完整回传、生图走 Orbit（生图直连失败由 `image_dot_fallback` 控制是否回退旧通道，默认关闭）和 `view_image` 的全部场景。
- 会话状态保存在内存（带空闲 TTL 与上限淘汰）；sidecar 重启后旧 `response_id`/`call_id` 无法续接。
- SSE 在工具边界或整轮结束时攒齐发送，暂非逐 token 实时流。
- 这是非官方接口，Codex 升级后协议可能改变。
