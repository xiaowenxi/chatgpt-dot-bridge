<p align="center"><img src="page/icon.png" width="96" alt="ChatGPT Dot"></p>

# ChatGPT Dot (`chatgpt-dot-bridge`)

用你自己的 ChatGPT（Codex）账号，在 [Magpie](https://github.com/yetone/magpie) 里直接使用 ChatGPT Dot 模型，自带本地转发网关和测试页。

> 非官方插件，与 OpenAI 无关，账号风险自负。请求消耗你 ChatGPT 套餐里的 Codex 额度（与 Codex 共用 5 小时 / 7 天窗口）。

<p align="center"><img src="docs/preview.png" width="520" alt="ChatGPT Dot 使用效果"></p>

## 安装与使用

```bash
magpie plugin add chatgpt-dot-bridge
magpie plugin login codex-aeon
```

1. **登录**：运行上面的登录命令，或在 Magpie 侧边栏打开 **ChatGPT Dot** 页面，点「同步本机登录」（导入 `~/.codex/auth.json`）或手动填 Token。
2. **在 Magpie 里用**：登录完成后直接选 `ChatGPT Dot` 下的模型即可。
3. **给其他软件用（可选）**：
   - OpenAI 接口：`http://127.0.0.1:14326/v1`
   - Anthropic 接口：`http://127.0.0.1:14326`
   - API Key：填 ChatGPT Dot 页面「访问密钥」里的 `cae_...` 密钥

## 功能

- 支持 OpenAI（Responses / Chat）和 Anthropic 接口、工具调用、Fast / Ultra Fast 速度档位
- 自带测试台：看 5h / 7d 剩余额度、测模型连通性和输出速度

## Orbit 模式（不占 Codex 5h/7d 额度）

本 Fork 新增 Orbit/Dot 传输，默认开启（选项 `orbit_mode`，上游原仓库没有这一项）。

- 原路径：`codex-cloud-backend.chatgpt.com/grpc` + `aeon_child` 线程，计入 Codex 5h/7d 额度。
- Orbit 路径：`wss://codex-cloud-backend.chatgpt.com/` 的 app-server JSON-RPC，`thread/start` 带 `serviceName=orbit_cca_desktop`、`threadStartKind=aeon`、`mode=durable`、`aeon_kind=orbit`。2026-12-10 实测调用前后 Codex 5h/7d 读数不变。
- 只处理纯文本对话（Chat Completions / Responses / Anthropic Messages，含流式）。请求带 `tools` 或图片、文件时，自动回退到原 `aeon_child` 路径，仍然计入 Codex 额度。
- Orbit 模式下 Magpie 额度面板不再显示 Codex 5h/7d；本地网关 `GET /v1/dot/usage` 只返回 Orbit 调用次数和最近状态。
- 切换：在 Magpie 插件选项里关掉 `orbit_mode`，或设环境变量 `CHATGPT_DOT_ORBIT_MODE=0`。
- 风险：这是非官方接口，Codex 桌面端升级后可能失效；存在账号风控风险，自行承担。Orbit 池自己的上限、并发上限尚未测过。

## English: Orbit mode

`orbit_mode` (default on in this fork) sends text-only requests over the Codex Desktop app-server WebSocket with an Orbit thread, which in our tests did not move the Codex 5h/7d meters. Requests with tools, images or files fall back to the original `aeon_child` path. Unofficial and may break with any desktop update.

## 安全

- 只在本机 `127.0.0.1:14326` 运行，拦截外部网页调用；关闭 `local_proxy` 选项可停掉本地服务
- 调用 `/v1` 接口默认需要页面里的 `cae_...` 密钥
- 只有你手动点击导入时才读一次 `~/.codex/auth.json`，不读 Magpie 的登录库，也不消耗 Codex 的 refresh token

---

## English

Unofficial [Magpie](https://github.com/yetone/magpie) plugin for ChatGPT Dot using your own ChatGPT (Codex) login, with a local gateway and test console (`http://127.0.0.1:14326`).

- **Install:** `magpie plugin add chatgpt-dot-bridge && magpie plugin login codex-aeon`
- **Local gateway:** OpenAI (`/v1`) & Anthropic (`/v1/messages`) compatible; requires a `cae_...` key from the console.
- **Note:** Not affiliated with OpenAI; use at your own account risk. Requests share your ChatGPT Codex plan limits (same 5h / 7d windows).

## License

MIT
