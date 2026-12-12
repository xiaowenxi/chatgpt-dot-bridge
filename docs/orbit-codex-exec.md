# Orbit 原生 tools 与 codex exec

## 一、结论

Orbit 支持原生工具调用：

- `thread/start` 的 `dynamicTools` 可以注册函数工具；
- 模型调用工具时，Orbit 发来 JSON-RPC 请求 `item/tool/call`；
- 客户端回 `{contentItems:[{type:"inputText",text:"..."}], success:true}` 后，模型继续同一轮，直到 `turn/completed`。

`codex exec --remote` 本身不支持动态工具：当前 `codex-cli 0.175.0` 的 `handle_server_request()` 对 `DynamicToolCall` 直接返回错误：

```
dynamic tool calls are not supported in exec mode for thread ...
```

所以要让 `codex exec` 带工具走 Orbit，需要一个本地代理：代理在 `thread/start` 注入工具，收到 `item/tool/call` 时在本机执行，再把结果回给 Orbit；`codex exec` 只负责显示最终文本。

## 二、架构

```
codex exec --remote ws://127.0.0.1:14329
        │  app-server JSON-RPC
        ▼
tools/orbit-codex-exec.mjs（本地代理）
        │  注入 dynamicTools / cwd / developerInstructions
        │  把 turn/start 翻译成 turn/addUserMessage
        ▼
Orbit WebSocket（codex-cloud-backend.chatgpt.com）
        │  item/tool/call
        ▼
lib/tool-host.mjs（本机执行 read/list/search/replace/write/run_command）
```

## 三、新增文件

| 文件 | 作用 |
|---|---|
| `lib/tool-host.mjs` | 工具定义与本地执行，路径限制、备份、命令执行 |
| `tools/orbit-codex-exec.mjs` | 本地 WebSocket 代理；可选自动拉起 `codex exec` |
| `tools/orbit-tools-probe.mjs` | 最小工具探测脚本，验证 Orbit 是否回 `item/tool/call` |
| `test/tool-host.test.mjs` | 6 个离线测试 |

## 四、用法

一条命令：代理自动启动，然后运行 `codex exec --remote`。

```bash
cd ~/src/chatgpt-dot-bridge
node tools/orbit-codex-exec.mjs \
  --root /path/to/project \
  --task "把 note.txt 里的 alpha 改成 omega，并在第二行加 done" \
  --model gpt-6.2-astra \
  --effort medium
```

分两步：先起代理，再在另一个终端运行 `codex exec`。

```bash
node tools/orbit-codex-exec.mjs --root /path/to/project --serve --port 14329

codex exec \
  --remote ws://127.0.0.1:14329 \
  --model gpt-6.2-astra \
  -c model_reasoning_effort=medium \
  --skip-git-repo-check \
  "把 note.txt 里的 alpha 改成 omega"
```

常用参数：

| 参数 | 说明 |
|---|---|
| `--root DIR` | 工作目录，代理会把它写进 `thread/start.cwd` |
| `--task TEXT` | 自动运行 `codex exec`；与 `--serve` 二选一 |
| `--port N` | 本地代理端口，默认 14329 |
| `--model` / `--effort` | 默认 `gpt-6.2-astra` / `medium` |
| `--no-command` | 不暴露 `run_command`，只保留文件工具 |
| `--verbose` | 打印 JSON-RPC 方法和工具调用 |

## 五、工具

| 工具 | 参数 | 作用 |
|---|---|---|
| `read_file` | `path` | 读 UTF-8 文本，单文件最多 256 KB |
| `list_dir` | `path`, `depth` | 列目录树，最多 400 行 |
| `search` | `pattern`, `glob`, `caseSensitive` | 正则搜索文本 |
| `replace_in_file` | `path`, `find`, `replace`, `all` | 精确替换，默认必须唯一匹配 |
| `write_file` | `path`, `content` | 新建或整份覆盖 |
| `run_command` | `command`, `cwd`, `timeout_ms` | 在 root 内起 `/bin/zsh -lc`，默认 120 秒 |

写入前会把原文件备份到 `<root>/.orbit-edit-backup/<UTC 时间>/`。

## 六、协议关键点

### thread/start

```json
{
  "model": "gpt-6.2-astra",
  "cwd": "/path/to/project",
  "dynamicTools": [
    {
      "type": "function",
      "name": "read_file",
      "description": "Read a UTF-8 text file inside the workspace.",
      "inputSchema": {
        "type": "object",
        "properties": {"path": {"type": "string"}},
        "required": ["path"]
      }
    }
  ]
}
```

### 工具调用

Orbit 发来的请求：

```json
{
  "id": 12,
  "method": "item/tool/call",
  "params": {
    "threadId": "...",
    "turnId": "...",
    "callId": "...",
    "tool": "read_file",
    "namespace": null,
    "arguments": {"path": "note.txt"}
  }
}
```

客户端回复：

```json
{
  "id": 12,
  "result": {
    "contentItems": [{"type": "inputText", "text": "--- note.txt ---\nalpha\n"}],
    "success": true
  }
}
```

失败时回 `{"errorMessage":"...","success":false}`。

## 七、验收（2026-12-11 01:00 台北）

1. 探测脚本：`node tools/orbit-tools-probe.mjs --model gpt-6.2-astra --effort medium`。
   - Orbit 回了 1 次 `item/tool/call`，工具 `echo`，参数 `{"text":"hello-from-orbit"}`。
   - 探测脚本回 `ECHO:hello-from-orbit`，最终文本也是 `ECHO:hello-from-orbit`。
2. `codex exec --remote`：
   - 模型先 `read_file note.txt`，再 `replace_in_file`，再 `read_file` 复核。
   - 最终文件为 `omega`、`done` 两行。
   - `codex exec` 输出：“已修改并核对 `note.txt`，第一行为 `omega`，第二行为 `done`。”
3. Codex 额度：运行前后都是 `5h 18% / 7d 4%`，没有变化。

## 八、限制

1. 这是本地代理，不是 Orbit 自己执行工具；`run_command` 实际在律师电脑上跑。默认开启，若只改文件可加 `--no-command`。
2. 文件工具限制在 `--root` 内；`run_command` 的 shell 仍可 `cd ..` 访问目录外，这是本机命令的固有限制。
3. `codex exec --remote` 不支持 `--cd`、`--sandbox`、`--add-dir` 等参数；工作目录由代理的 `--root` 决定。
4. 只测了 `codex-cli 0.175.0`、`gpt-6.2-astra`、文本任务；图片、长时间任务、并发未测。
5. 这是非官方接口，Codex 升级后 `dynamicTools` 或 `item/tool/call` 可能变；有账号风控风险。
