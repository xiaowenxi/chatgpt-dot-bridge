# Responses 原生工具续接实验

> **注（v0.3.0）**：本实验的 `server.mjs` 已正式迁入 `lib/orbit-native-server.mjs`，由 `lib/orbit-native-sidecar.mjs` 管理启动、端口配置与空闲会话清理；详细说明见 `docs/orbit-native-bridge.md`。下文保留最初实验记录。

## 目的

验证 Codex 的 `exec_command`、MCP 工具和图片输入可以由 Orbit
`gpt-6.3-astra`（`medium`）驱动，但工具实际由 Codex 客户端执行，不由本地代理代跑。

本目录只新增实验文件，没有修改插件、`~/.codex/config.toml`、已安装服务或 Git 提交。

## 启动

```bash
cd ~/src/chatgpt-dot-bridge
node experiments/native-tools/server.mjs \
  --root /tmp/native-tools-20261212/work \
  --port 14332 \
  --log /tmp/native-tools-20261212/server-15.log
```

监听 `http://127.0.0.1:14332/v1/responses`。只接受 `gpt-6.3-astra`，固定 `medium`。

## 客户端测试

```bash
codex exec --ephemeral --skip-git-repo-check \
  -C /tmp/native-tools-20261212/work \
  -c 'openai_base_url="http://127.0.0.1:14332/v1"' \
  -c 'approval_policy="never"' \
  -s workspace-write \
  -m gpt-6.3-astra \
  '只调用 local__exec_command 一次，运行 printf router5-ok > router5-ok.txt，然后回复已完成。'
```

关键点：本地执行工具必须叫 `local__exec_command`。直接叫 `exec_command` 时，模型会使用
Orbit 云端内置的同名工具，报“未选择执行环境”。代理已把这条规则追加到 Orbit 的
developer instructions。

## 已验证

### 1. 真正的多轮工具续接

`codex exec` 第一轮收到 `function_call`，Codex 本地执行后，第二轮 HTTP 请求回传
`function_call_output`；代理不重启 Orbit 线程，直接把结果作为原 `item/tool/call` 的
JSON-RPC 响应送回同一轮。

- 两轮 shell：`server-5.log`，`exec-cdef5a06...` 后 `exec-3769a64e...`。
- 文件：`/tmp/native-tools-20261212/work/native-two.txt`，内容 `native-two`。
- 最终消息：`/tmp/native-tools-20261212/final-native-1.txt`。

Codex 0.175.0 有时不发送 `previous_response_id`，而是把完整历史和新
`function_call_output` 一起发回。代理同时按 `response_id` 和 `call_id` 查找会话。

### 2. 全量工具下的路由模式

Codex 这次请求包含 374 个工具（含 MCP 命名空间）。直接把 374 个都注册给 Orbit 时，
模型没有调用 `local__exec_command`，只回复“未选择执行环境”。因此实验实现了阈值路由：

- 工具数超过 `--router-threshold`（默认 80）时，只注册 `local__exec_command` 和
  `mcp_call` 两个工具；
- 把 MCP 的命名空间和工具名压缩成一份约 10 KB 的目录，写入 developer instructions；
- 模型通过 `mcp_call({input:"{\"namespace\":\"...\",\"tool\":\"...\",\"arguments\":{}}"})`
  发起 MCP 调用，代理把它翻译回 Codex 能识别的原生 function_call。

证据：`server-15.log` 09:17:33 的 `local__exec_command` 调用，09:17:34 续接，生成
`router5-ok.txt`，最终消息“已完成”。

### 3. MCP 由 Codex 执行

在 `server-15.log` 09:18:29，Orbit 调用 `mcp_call`，代理输出：

```json
{"type":"function_call","name":"_list_spaces","namespace":"mcp__codex_apps__chatgpt_space"}
```

Codex 客户端执行该 MCP 工具，09:18:31 回传输出，Orbit 收到后结束该轮。最终消息：
`本次查询返回 0 个空间。` 证明不是代理本地执行 MCP。

### 4. 图片输入

`codex exec -i docs/preview.png` 的请求经代理转发，Orbit 收到 `images:1`，最终回复：
“图片以白色和浅灰色为主，点缀绿色、黄色等彩色图标，展示了一个中文 AI 聊天界面及展开的
模型选择菜单。” 日志：`server-15.log` 09:18:51。

## 失败点与限制

1. 374 个工具直接注册时，模型不调用本地工具。当前用“2 个核心工具 + MCP 目录”路由规避，
   但这是提示词和模型行为相关的启发式，不是协议层保证。
2. 工具目录约 10 KB，模型必须按目录写 JSON 字符串；工具名写错时只能靠模型自我纠正。
3. 状态只在内存。进程重启、会话超时（240 秒）或并发请求丢失后，旧的 `call_id` 无法续接。
4. 当前没有对同一会话的并发 HTTP 请求做串行化；生产接入需要加锁、持久化和过期清理。
5. SSE 在工具调用边界或整轮结束后一次发送，不是逐字流式。
6. Codex 的 Responses WebSocket 预连接仍返回 404，客户端会重试约 7 秒后回退 HTTP；不影响
   正确性，但增加启动延迟。
7. 图片只验证了输入；工具输出图片、图片生成结果、`view_image` 的图片回传尚未验证。
8. 未接入现有 Magpie 插件。要上线还需把本实验的会话映射、工具别名和 MCP 路由并入
   `server.mjs`/`index.mjs`，补单测和桌面端验收。

## 日志位置

- `/tmp/native-tools-20261212/server-15.log`：全量工具、路由模式、MCP、图片。
- `/tmp/native-tools-20261212/server-5.log`：两次 shell 工具续接。
- `/tmp/native-tools-20261212/final-router5.txt`：全量路由 shell 结果。
- `/tmp/native-tools-20261212/final-mcp-router.txt`：MCP 结果。
- `/tmp/native-tools-20261212/final-image-router.txt`：图片结果。
