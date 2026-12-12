# Orbit 工具通道接入

## 范围

- 只处理 `gpt-6.3-astra`（`codex-aeon/gpt-6.3-astra`）。
- 仅处理 OpenAI Responses 请求，且请求必须带 `tools`。
- 普通纯文本仍走原有 Orbit 文本通道；其他模型和其他协议保持原逻辑。
- 工具请求直接使用 Orbit WebSocket，不进入 `executeProtocolRequest`、`aeon_child` 或
  `127.0.0.1:3425`。

## 实现

- `lib/orbit-tools-bridge.mjs`：把 Responses 请求转成 Orbit 单轮对话，注入受限工具，
  收集工具结果并生成 Responses SSE。
- `lib/orbit-client.mjs`：支持 `dynamicTools`、`developerInstructions`、工作目录和
  `item/tool/call` 回调。
- `server.mjs`：本地网关入口在带工具的 6.3 请求时优先走工具桥。
- `index.mjs`：Magpie provider 的 `loader.fetch` 入口走同一工具桥，因此 3425 请求也能生效。
- `lib/tool-host.mjs`：文件工具与 `run_command`；macOS 默认用 `sandbox-exec` 限制命令只能
  写入工作目录，并阻止读取用户主目录中的其他文件。

## 工作目录

优先从请求的 `<cwd>`、`cwd`、`working_directory`、`client_metadata.cwd` 读取；也可用
`CHATGPT_DOT_ORBIT_ROOT` 指定显式根目录。找不到有效目录时返回 400，不默认使用用户主目录或 `/`。

若请求未提供工作目录且未配置 `CHATGPT_DOT_ORBIT_ROOT`，默认会兜底使用插件专用空目录作为 Orbit 工作区（macOS 为 `~/Library/Application Support/chatgpt-dot-bridge/orbit-workspace`，其他平台为 `~/.local/share/chatgpt-dot-bridge/orbit-workspace`，权限 `0700`，可通过 `CHATGPT_DOT_ORBIT_DEFAULT_ROOT` 覆盖）。工具仍由客户端执行，该目录并非安全沙箱；可在插件选项中关闭 `orbit_default_workspace`（默认开启）以恢复无目录时返回 400，直连网关默认启用该兜底。

## 已验证

2026-12-12 通过真实 `codex exec` 从 `http://127.0.0.1:3425/backend-api/codex`
使用 `codex-aeon/gpt-6.3-astra` 修改 `/tmp/orbit-plugin-tools-20261212/shell-test.txt`，
并用 `run_command` 写出 `shell-ran.txt`。Magpie 日志显示 `transport=orbit_tools`，没有
`aeon_child` 调用；测试前后 5h/7d 整数均为 15%/2%。

## 限制

- 只支持 6 个本地工具：`read_file`、`list_dir`、`search`、`replace_in_file`、
  `write_file`、`run_command`。MCP、图片、子代理、钱包和 Codex 原生 `exec_command`
  等复杂工具会记录为 unsupported，不转发给 Orbit。
- SSE 在整轮结束后一次发送，不是逐字流式。
- `sandbox-exec` 是 macOS 的尽力限制；网络访问和进程执行仍被允许，不能等同于完整安全沙箱。
- 还没有做并发配额限流、跨轮历史和多轮工具续接。
