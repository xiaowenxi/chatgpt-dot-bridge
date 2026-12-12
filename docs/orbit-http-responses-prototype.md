# Orbit HTTP Responses 原型

## 目的

验证 Codex 正常发送 OpenAI Responses 请求并带 `tools` 时，可以由本地 HTTP 代理转到 Orbit
`gpt-6.3-astra`（`medium`），在代理内执行受限文件工具，不回退 `aeon_child`。

## 启动

```bash
cd ~/src/chatgpt-dot-bridge
node tools/orbit-http-responses.mjs \
  --root /tmp/orbit-http-tools-20261212 \
  --port 14331 \
  --log /tmp/orbit-http-tools-20261212/proxy.log
```

监听 `http://127.0.0.1:14331/v1/responses`。只接受 `gpt-6.3-astra`，固定 `medium`。

## 用正常 Codex 客户端测试

```bash
codex exec --ephemeral --skip-git-repo-check \
  -c 'openai_base_url="http://127.0.0.1:14331/v1"' \
  -m gpt-6.3-astra \
  '修改 codex-note.txt：red 改为 blue，waiting 改为 finished。'
```

`codex-cli 0.175.0` 会先尝试 `ws://127.0.0.1:14331/v1/responses`，约 7 秒后回退到 HTTPS
POST；原型目前只实现 HTTP 和 SSE 返回。请求体使用 zstd 压缩，原型会解压。

## 已验证

2026-12-12 16:38–16:40 台北时间：

- 真实 HTTP POST：`model=gpt-6.3-astra`、`effort=medium`、`stream=true`，请求带 39 个 Codex 工具名。
- 原型只向 Orbit 注入 `read_file`、`list_dir`、`search`、`replace_in_file`、`write_file`。
- Orbit 依次调用 `read_file`、`replace_in_file`、`read_file`，文件从 `red/waiting` 变为
  `blue/finished`，Codex 收到并显示最终中文答案。
- 日志在 `/tmp/orbit-http-tools-20261212/proxy5.log`，Codex 输出在
  `/tmp/orbit-http-tools-20261212/codex-run2.log`。
- 原型只连接 `ORBIT_WS_URL`，没有导入或请求 `aeon_child`、`127.0.0.1:3425`。

## 限制

1. 只执行文件工具；`exec_command`、`write_stdin`、MCP、图片、审批和多轮历史没有接入。
2. 工具在代理内部执行，不返回给 Codex 客户端；模型看到的是代理注入的文件工具。
3. SSE 在 Orbit 整轮结束后一次性发送，不是逐字流式。
4. 只实现了 HTTP POST；Codex 的 Responses WebSocket 预连接仍会 404 并重试。
5. 尚未接入已安装 Magpie 插件，也未修改 Codex 配置或仓库现有文件。
