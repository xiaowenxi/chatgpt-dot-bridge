# Orbit 改文件通道（不扣 Codex 额度）

## 一、解决的问题

插件原来的 `requestNeedsLegacy()` 只要看到请求里有 `tools`，就把请求送回旧路径（aeon_child）。旧路径会扣 Codex 5h/7d 额度。

Orbit 的 `turn/addUserMessage` 只接收文字和图片，不会替模型执行工具。所以不能把 `tools` 原样塞进去。

本工具把“工具调用”从模型侧移到本机：

```
任务 -> 提示词（目录树 + 文件内容）
     -> Orbit 模型（纯文字）
     -> JSON 动作（read / search / patch / write / delete / done）
     -> 本机 Node 进程执行
     -> 执行结果作为下一条文字消息
     -> 同一 Orbit 线程继续
     -> 模型返回 done
     -> 本机生成 diff，确认后写入
```

模型收到的始终是纯文字，请求里没有 `tools`，所以走 Orbit，不扣 Codex 模型额度。实际执行读写的是本机进程，不产生模型调用。

## 二、新增文件

| 文件 | 作用 |
|---|---|
| `lib/edit-harness.mjs` | 路径约束、虚拟工作区、精确匹配替换、备份、diff、JSON 动作解析 |
| `tools/orbit-edit.mjs` | 命令行入口：读任务、调 Orbit、执行动作、打印 diff、`--apply` 落盘 |
| `test/orbit-edit.test.mjs` | 9 个离线测试，不连网 |

没有修改仓库里已有的文件，也没有提交。

## 三、用法

在 `~/src/chatgpt-dot-bridge` 目录下运行：

```bash
# 先看方案，不写盘
node tools/orbit-edit.mjs \
  --root /path/to/project \
  --task "把 src/a.mjs 里的 foo 改成 bar，并补一条测试" \
  --file src/a.mjs

# 确认 diff 后写入；原文件备份到 <root>/.orbit-edit-backup/<时间>/
node tools/orbit-edit.mjs \
  --root /path/to/project \
  --task "把 src/a.mjs 里的 foo 改成 bar，并补一条测试" \
  --file src/a.mjs \
  --apply
```

常用参数：

| 参数 | 说明 |
|---|---|
| `--root DIR` | 允许改写的根目录，默认当前目录 |
| `--task` / `--task-file` | 任务描述，二选一 |
| `--file PATH` | 第一次提示词里直接带上这个文件，可重复 |
| `--model` | 默认 `gpt-6.2-astra` |
| `--effort` | 默认 `medium` |
| `--max-rounds` | 默认 8，最多 30 |
| `--apply` | 真正写盘；不加只打印 diff |
| `--print-prompt` | 只打印第一条提示词，不连网 |

## 四、动作协议

模型每次只能回一个 JSON 对象，不能带解释：

```json
{"action":"list","path":".","depth":2}
{"action":"read","paths":["src/a.mjs"]}
{"action":"search","pattern":"foo","glob":"**/*.mjs","caseSensitive":false}
{"action":"patch","edits":[{"path":"src/a.mjs","find":"原文逐字复制","replace":"新文","all":false}]}
{"action":"write","path":"new.txt","content":"完整内容"}
{"action":"delete","path":"old.txt"}
{"action":"done","summary":"做了什么"}
```

也可以一次给多个：`{"actions":[...]}`。

`patch` 的 `find` 必须从文件里逐字复制。默认要求只匹配一次；匹配到多次会报错，要求模型把 `find` 写长一点，或显式设 `all:true`。

## 五、安全边界

1. 所有路径都先做 `realpath`，拒绝 `..`、绝对路径、指向根目录外的符号链接。
2. 默认跳过 `.git`、`node_modules`、`.orbit-edit-backup`、`.orbit-work`、`dist`、`build` 等目录。
3. 读取单个文件最多 256 KB，工具结果最多 120 KB；超出会截断并提示。
4. 默认只打印 diff；必须显式加 `--apply` 才写盘。
5. 写盘前把原文件复制到 `<root>/.orbit-edit-backup/<UTC 时间>/`，新文件用临时文件加 `rename` 原子替换。
6. 拒绝在 `/` 或用户主目录上执行 `--apply`。
7. 只支持文本文件；二进制文件不读、不写。

## 六、验收记录（2026-12-11 00:22 台北）

- `node --test test/orbit-edit.test.mjs`：9/9 通过，覆盖路径逃逸、符号链接逃逸、唯一匹配、备份、删除、diff、JSON 解析、动作循环、忽略目录。
- 真实调用：临时目录里 `hello.txt` 原内容 `foo`，任务“把 foo 改成 bar，并在第二行加 baz”。
  - 第 1 轮 `read` 7.0 秒
  - 第 2 轮 `patch` 4.1 秒
  - 第 3 轮 `done` 3.7 秒
  - 结果文件为 `bar\nbaz`，diff 正确，备份目录已生成。
- 模型和档位：`gpt-6.2-astra`，`medium`（默认值）。
- 这条路径和已验证不扣 Codex 额度的纯文字/图片路径使用同一个 `OrbitClient`；请求里没有 `tools`。

## 七、限制与下一步

1. 多轮协议比原生工具调用慢：每轮要等模型回复，常见 2–4 轮。简单改动约 15 秒，复杂改动可能 1–3 分钟。
2. 模型看不到“实时”工具结果，只能看到 harness 回传的文字；大文件要分段读。
3. 只支持文本，二进制、图片、PDF 不能改。
4. 不是 `codex exec` 的原生工具通道。若要让 `codex exec` 自己带工具走 Orbit，仍需先探测上游是否接受 `tools` 和是否会回 `tool_call` 事件。
5. 备份目录在项目根下，git 会看到；提交前可删，或后续加 `--backup-dir` 指到项目外。
6. 模型仍可能改错；`--apply` 前必须看 diff。
