# Orbit 原生工具桥

## 结构

```text
Codex
  -> Magpie 3425
  -> plugin/index.mjs 或 plugin/server.mjs
  -> lib/orbit-native-sidecar.mjs
  -> experiments/native-tools/server.mjs (127.0.0.1:14332)
  -> Orbit WebSocket (gpt-6.3-astra, medium)
```

插件进程负责启动 sidecar。sidecar 负责保存同一个 Orbit thread/turn，并把
`item/tool/call` 转成 Codex 能识别的 `function_call`；Codex 执行工具后，下一次请求把
`function_call_output` 送回 sidecar，sidecar 再回给同一个 Orbit 等待中的调用。

## 模型和入口

- 只处理 `gpt-6.3-astra`，固定 effort `medium`。
- 纯文本仍走原有 Orbit 文本路径。
- Responses 请求带工具或图片时走原生工具桥，不回退 `aeon_child`。
- 工作目录从请求的 `<cwd>` 解析，通过 `x-orbit-root` 传给 sidecar。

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

- 只覆盖 6.3 Astra。
- 不支持工具输出图片的完整回传、图片生成和 `view_image` 的全部场景。
- 会话状态只在内存；重启、并发和长会话需要后续处理。
- SSE 在工具边界或整轮结束时一次发送。
- 这是非官方接口，Codex 升级后协议可能改变。
