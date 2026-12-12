# MCP echo 实验报告

台北时间 2026-12-12 17:03

## 结论

最小 stdio MCP 服务器已实现并通过两层验证：

1. 本地 MCP 客户端能完成 `initialize`、`tools/list`、`tools/call`，返回 `ECHO:hello`。
2. `codex-cli 0.175.0` 能通过临时命令行配置发现 `echo`，并在一个本地 mock Responses
   服务中真实启动 MCP 服务器、执行 `echo/echo`，把 `ECHO:hello-from-codex-mcp` 作为
   `function_call_output` 回传。

这证明 Codex 原生 MCP 客户端可用；尚未证明 Magpie 插件的 Orbit 工具桥能转发 MCP 调用。

## 文件

| 路径 | 作用 |
|---|---|
| `experiments/mcp-echo/server.mjs` | 标准 MCP JSON-RPC over stdio，工具 `echo` |
| `experiments/mcp-echo/client.mjs` | 本地协议自测客户端 |
| `experiments/mcp-echo/mock-codex-responses.mjs` | 本地 mock Responses API，强制模型发起 MCP 调用 |
| `experiments/mcp-echo/README.md` | 启动、注册和协议说明 |
| `/tmp/mcp-echo-20261212/` | 请求、响应、Codex 输出和 mock 日志 |

## 临时注册命令

不写用户 `~/.codex/config.toml`，只在命令行覆盖：

```bash
cd ~/src/chatgpt-dot-bridge
codex mcp list \
  -c 'mcp_servers.echo.command="node"' \
  -c 'mcp_servers.echo.args=["/Users/zwx/src/chatgpt-dot-bridge/experiments/mcp-echo/server.mjs"]' \
  --json
```

已确认输出里有 `name: "echo"`、`transport.type: "stdio"`。

## 完整 mock 验证

```bash
cd ~/src/chatgpt-dot-bridge
node experiments/mcp-echo/mock-codex-responses.mjs --port 14335 \
  --dir /tmp/mcp-echo-20261212

codex exec --ephemeral --skip-git-repo-check \
  --dangerously-bypass-approvals-and-sandbox \
  -c 'openai_base_url="http://127.0.0.1:14335/v1"' \
  -c 'mcp_servers.echo.command="node"' \
  -c 'mcp_servers.echo.args=["/Users/zwx/src/chatgpt-dot-bridge/experiments/mcp-echo/server.mjs"]' \
  -m gpt-6.3-astra \
  'Call the echo MCP tool exactly once with text hello-codex.'
```

Codex 输出末尾：

```text
mcp: echo/echo started
mcp: echo/echo (completed)
MCP_TOOL_OUTPUT:Wall time: 0.0023 seconds
Output:
ECHO:hello-from-codex-mcp
```

## Codex 0.175.0 协议事实

1. MCP 服务器在 Responses 请求里以命名空间工具出现：

```json
{
  "type": "namespace",
  "name": "mcp__echo",
  "tools": [
    { "type": "function", "name": "echo", "parameters": { "...": "..." } }
  ]
}
```

2. 模型返回工具调用时，`function_call` 必须同时包含：

```json
{
  "type": "function_call",
  "name": "echo",
  "namespace": "mcp__echo",
  "arguments": "{\"text\":\"hello\"}",
  "call_id": "call_..."
}
```

只写扁平名 `echo` 或拼接名 `mcp__echo__echo`，Codex 路由会返回
`unsupported call: ...`。这一点直接影响 Orbit 桥接实现：Orbit 的 dynamicTools 需要把命名空间
和工具名分开保存，回调 Codex 时还原 `name` 与 `namespace`。

3. Codex 执行 MCP 工具默认需要审批。非交互 mock 测试使用
`--dangerously-bypass-approvals-and-sandbox`；这仅用于本地测试，不应作为日常默认。

4. Codex 回传的工具结果是数组，文本在
`{ "type": "input_text", "text": "ECHO:..." }` 中。

## 未完成

1. 尚未把 MCP 命名空间工具接进 Magpie 的 `orbit-tools-bridge`。
2. 尚未验证 Orbit 的 `dynamicTools` 是否接受 `type: "namespace"`。若不接受，需要在桥内把
   命名空间展开成扁平工具，再在回传时还原。
3. 尚未验证真实企查查等 HTTP MCP 服务器；本实验只测 stdio echo。
4. 尚未实现跨 HTTP 请求的 Orbit 轮次续接。真正的“多轮工具续接”需要把 Codex 的
   `function_call_output` 送回同一个 Orbit thread/turn，而不是每次新开一轮。
