# MCP echo 测试服务器

标准 MCP JSON-RPC over stdio，只暴露一个无害工具：

- 工具：`echo`
- 参数：`{ "text": "string" }`
- 返回：`ECHO:<text>`

## 本地协议自测

```bash
node experiments/mcp-echo/client.mjs
```

## 临时注册给 Codex，不写用户配置

```bash
cd ~/src/chatgpt-dot-bridge
codex mcp list -c 'mcp_servers.echo.command="node"' \
  -c 'mcp_servers.echo.args=["/Users/zwx/src/chatgpt-dot-bridge/experiments/mcp-echo/server.mjs"]'
```

`codex exec` 同理追加这两个 `-c` 覆盖。

## 重要限制

本目录只证明 Codex 能发现并直接调用 MCP 服务器；尚未证明 Magpie 插件的 Orbit 工具桥能转发
MCP 调用。后者需要修改插件的工具桥，另行验收。

## Codex 0.175.0 的协议事实

已用一个本地 mock Responses 服务复现完整链路：

1. Codex 发给模型的 MCP 工具是 `type: "namespace"` 的对象，例如
   `{ "type": "namespace", "name": "mcp__echo", "tools": [{ "name": "echo", ... }] }`。
2. 模型回工具调用时，`function_call` 必须同时给 `name: "echo"` 和
   `namespace: "mcp__echo"`；只给扁平名 `echo` 或 `mcp__echo__echo` 都会被 Codex 路由器拒绝为
   `unsupported call`。
3. Codex 执行 MCP 工具默认需要审批。非交互测试需加
   `--dangerously-bypass-approvals-and-sandbox`，否则会得到
   `MCP tool call requires approval, but approval policy is never`。
4. 工具结果会作为 `function_call_output.output` 数组回传，文本在
   `{ "type": "input_text", "text": "..." }` 中。

## mock 验证命令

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

请求和结果记录在 `/tmp/mcp-echo-20261212/`。
