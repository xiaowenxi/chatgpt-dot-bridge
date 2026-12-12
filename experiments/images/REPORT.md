# Orbit 图片输入实验报告

日期：2026-12-12（台北时间）

## 结论

`gpt-6.3-astra`（`medium`）的上游 Orbit 接口确实能读取用户附带的图片。
不是模型自述，也不是手工绕过 HTTP 层：

1. 直接调用 Orbit，图片为左红右蓝、文字 `DOT-42`，4.8 秒回答 `DOT-42|红色|蓝色`。
2. 正常 `codex exec -i` 经独立 HTTP 原型，回答同样是 `DOT-42|红色|蓝色`；
   Codex 日志显示 `tokens used 0`。
3. 同一 HTTP 原型的纯文本请求回答 `正常`，没有回退旧通道。

## 启动

```bash
cd ~/src/chatgpt-dot-bridge
node experiments/images/orbit-http-images.mjs \
  --root /tmp/orbit-images-20261212 \
  --port 14333 \
  --log /tmp/orbit-images-20261212/proxy2.log
```

监听 `http://127.0.0.1:14333/v1/responses`，只接受 `gpt-6.3-astra`、固定 `medium`。

## 测试

生成测试图（左红右蓝、白色 `DOT-42`）：

```bash
/usr/bin/python3 - <<'PY'
from PIL import Image, ImageDraw, ImageFont
w, h = 640, 320
im = Image.new("RGB", (w, h), "white")
d = ImageDraw.Draw(im)
d.rectangle([0, 0, w // 2, h], fill=(220, 40, 40))
d.rectangle([w // 2, 0, w, h], fill=(30, 70, 220))
font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Bold.ttf", 92)
box = d.textbbox((0, 0), "DOT-42", font=font)
d.text(((w - (box[2] - box[0])) // 2, (h - (box[3] - box[1])) // 2 - 8),
       "DOT-42", font=font, fill="white", stroke_width=2, stroke_fill="black")
im.save("/tmp/orbit-images-20261212/dot42.png")
PY
```

正常 Codex 客户端：

```bash
codex exec --ephemeral --skip-git-repo-check \
  -C /tmp/orbit-images-20261212 \
  -c 'openai_base_url="http://127.0.0.1:14333/v1"' \
  -m gpt-6.3-astra \
  -i /tmp/orbit-images-20261212/dot42.png \
  -- '只根据随消息附带的图片回答：图中文字是什么？左半部分和右半部分各是什么颜色？按“文字|左色|右色”格式回答，不要解释，不要调用任何工具。'
```

注意：`-i` 是 `--image <FILE>...`，会把后面的裸提示词当成第二张图片；
提示词前必须加 `--`。

## 模型回答

- 直接 Orbit：`DOT-42|红色|蓝色`
- 正常 `codex exec -i`：`DOT-42|红色|蓝色`
- 纯文本回归：`正常`

## 请求里图片字段的真实结构

`codex exec -i` 发出的 Responses 请求中，图片是 `input` 数组里的顶层元素，
不在 `content` 数组里：

```json
{
  "role": "user",
  "type": "input_image",
  "image_url": "data:image/png;base64,<已省略>",
  "detail": "high"
}
```

原型日志记录到的键为 `["detail", "image_url", "type"]`，图片 MIME 为 `image/png`，
解码后 11,868 字节。日志只记录类型、长度和 MIME，不记录完整 base64 或令牌。

原型同时兼容：

- `content` 数组里的 `input_image` / `image_url` / `image`；
- `image_url` 为字符串或 `{ "url": "..." }`；
- `{ "type": "image", "source": { "type": "base64", "media_type": "...", "data": "..." } }`；
- `http(s)` 图片 URL。

发送给 Orbit 的格式已验证为：

```json
{ "type": "image", "url": "data:image/png;base64,..." }
```

## 与插件接入还差什么

当前插件仍会把带图片的请求回退到 `aeon_child`，因此这一步只是独立 HTTP 原型，
不能算 Magpie 插件已支持图片。接入需要改三处：

1. `lib/orbit-client.mjs` 的 `executeOrbitRequest` 目前只调用
   `client.chat({ model, prompt, signal })`，没有把图片传给 `chat({ images })`。
2. `requestNeedsLegacy` 把 `input_image` 归入 `"images"`，调用方因此不会进入
   Orbit；需要把图片从“必须回退”的类别里移出，或单独放行 6.3 Astra。
3. `index.mjs` 的 14326 网关和 `server.mjs` 的 3425 网关都要走同一条图片提取逻辑；
   建议复用本实验的 `collectImages`，不要只改一处。

`buildAddUserMessageParams` 已经能生成正确的 `{ type: "image", url }`，不需要重写。
接入后还要补：图片数量上限、文件大小上限、图片与工具同时出现、多轮历史里的图片。

## 未完成

- 没有测 `view_image` 工具输出（工具返回的图片），只测了用户输入图片。
- 没有测多张图片、图片与 `dynamicTools` 同时出现、图片跨轮续接。
- 没有接入已安装 Magpie 插件；按实验约束只新增了实验文件。
- Codex CLI 仍会先尝试 `ws://127.0.0.1:14333/v1/responses`，404 后重试约 7 秒才走 HTTP；
  功能不受影响，但首轮延迟增加。

## 证据文件

- 原型：`experiments/images/orbit-http-images.mjs`
- 图片请求日志：`/tmp/orbit-images-20261212/proxy2.log`
- Codex 输出：`/tmp/orbit-images-20261212/codex-image-run2.log`
- 最后回答：`/tmp/orbit-images-20261212/codex-image-last.txt`
- 直接 Orbit 日志：`/tmp/orbit-images-20261212/direct-orbit.log`
