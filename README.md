# CNA 的 Pi Agent 优化（PiOptimizeCNA）

Pi 1.11.0 扩展，提供 BTW 原生分屏、GPT Fast 切换、Tavily 搜索、常驻首输出计时和失败恢复。项目的 `.pi/settings.json` 已引用本地包。进入项目后启动 `pi` 并允许加载项目配置即可使用。

## 远程 Bot 安装

以下命令安装已发布的 `v0.1.0`，不含 BTW 和 Fast。如需这两项功能，请使用当前仓库源码。在运行 Bot 的用户和 Pi 配置环境中安装后重启 Bot。

```sh
pi install git:github.com/c1589190/PiOptimizeCNA@v0.1.0
```

也可以从 [GitHub Release](https://github.com/c1589190/PiOptimizeCNA/releases/tag/v0.1.0) 下载 `pi-optimize-cna-0.1.0.tgz` 和 `SHA256SUMS`，在下载目录中执行以下命令。请保留安装目录供 Pi 加载。

```sh
sha256sum -c SHA256SUMS && (
  set -e
  dest="$HOME/.local/share/pi-optimize-cna-0.1.0"
  mkdir -p "$dest"
  tar -xzf pi-optimize-cna-0.1.0.tgz -C "$dest" --strip-components=1
  npm install --prefix "$dest" --omit=dev --ignore-scripts --no-audit --no-fund
  pi install "$dest"
)
```

使用 Tavily 时，在 Bot 服务的运行环境中设置 `TAVILY_API_KEY`，可选设置 `TAVILY_PROXY`。不要将密钥写入仓库。缺少密钥时计时与恢复仍可使用。

本地开发可在仓库根目录运行 `pi -e ./src/index.ts` 临时试用。

## BTW 原生分屏（实验性）

使用 `pi --tui-mode fullscreen`。默认不分屏。在主输入框执行 `/btw 问题`，左侧保留主会话，右侧打开独立旁聊。右侧直接输入问题并回车即可追问。无需 tmux。

| 操作 | 效果 |
| --- | --- |
| `/btw`、`/btw on`、`/btw off` | 切换、显示、隐藏右栏；隐藏不取消请求 |
| `F6`、右侧 `Esc` | 切换焦点、返回主输入框 |
| 右侧 `PageUp` / `PageDown` | 翻阅旁聊记录 |
| `/btw stop` | 仅停止旁聊请求 |
| `/btw clear` | 停止并清空，下一问重新取主会话快照 |

旁聊使用当前模型、推理强度与 Fast 设置，单独消耗额度。首次提问附带主会话最近的用户和助手文字（最多约 24,000 字符），不复制工具结果、图片或思考块，不调用工具。旁聊保存在内存中，不写入主会话；切换模型、切换会话或重载插件会关闭并清空。隐藏后可用 `/btw on` 查看结果。

使用 Pi 1.11.0 原生 HStack 和 ScrollView。恢复主布局需要读取该版本未公开的布局根和焦点接口；不兼容时不发起旁聊请求。普通滚屏模式和 RPC 不支持分屏。

## GPT Fast（默认关闭）

在 Pi 用户配置目录创建 `fast-models.json`（默认 `~/.pi/agent/fast-models.json`），按 `provider/model` 精确列出允许请求 Priority 的线路。例如：

```json
[
  "openai-codex/gpt-6.3-astra",
  "newapi/gpt-6.3-astra"
]
```

配置后执行 `/reload`。仅允许名单中的 `gpt-数字…` 模型，且 API 必须是 `openai-codex-responses` 或 `openai-responses`。配置缺失或无效时不启用。

`/fast` 切换，`/fast on` 开启，`/fast off` 关闭。开启后，主会话、BTW 旁聊和上下文压缩请求都会添加 `service_tier: "priority"`，不改变推理强度。

手动 `/compact`、达到阈值的自动压缩和上下文溢出恢复均沿用 Pi 的摘要逻辑。长轮次拆分时，历史摘要和当前轮次摘要都会请求 Priority。如果上游明确拒绝该参数，插件会关闭 Fast，仅用普通档位重试被拒绝的那一段。Fast 关闭时由 Pi 原生处理压缩。

状态栏先显示 `Fast 待确认`，主会话最终响应返回 `priority` 或 `fast` 时显示 `Fast`。仅 `openai-codex/gpt-6.3-astra` 和 `newapi/gpt-6.3-astra` 在请求 Priority 后收到 `default` 也保留 `Fast`，表示继续请求加速，不保证单次请求的实际速度。缺少明确档位显示 `Fast 未确认`。未配置或接口不兼容的模型直接显示 `Fast 不可用`。其他模型收到 `default`、任何模型收到 `flex`、`scale` 或明确拒绝时自动关闭并提示，可用 `/fast on` 重试。切换模型或提供商、开始新会话或重载时重置为关闭。是否提供加速及如何计费取决于中转和上游。

## Tavily 搜索

`src/tavily.ts` 注册 `tavily_search`。从已导出 `TAVILY_API_KEY` 的终端启动 Pi，告诉 Agent「用 tavily_search 搜索 Node.js 最新 LTS 版本并给出来源」。工具将 `query` 发送给 Tavily，使用 basic 搜索，返回标题、链接和摘要。`max_results` 默认为 5，范围 1–10。单次请求限时 30 秒，可取消。

默认直连，忽略系统代理变量。可用 `TAVILY_PROXY` 单独指定 HTTP 或 HTTPS 代理，连接失败时不会回退直连。以下示例仅对本次启动生效，请替换为实际地址。

```sh
TAVILY_PROXY=http://127.0.0.1:7890 pi
```

修改环境变量后从对应终端重新启动 Pi。密钥和代理凭据无需写入项目或传给 Agent。

## 状态栏

每次 `before_provider_request` 触发时显示 `等待输出 0s`，按单调时钟逐秒更新。首次收到非空文字、思考增量或工具调用时，状态栏保留 `首输出 3.2s`，直到下一次请求。响应头、空增量和工具执行时间不会触发新的首输出。无流式事件时使用完成消息兜底。只统计 Pi 扩展能观察到的请求，不含发送前的本地准备时间。自定义页脚需支持扩展状态显示。

## 自动恢复

默认开启。Pi 原生重试和压缩完成后，扩展对 408、429、部分服务端错误、连接中断、流超时以及 503 无可用渠道等暂时错误尝试续接。普通模型不存在、鉴权失败、已识别的额度不足和审核错误不会触发额外请求。原生重试设置保持不变。即使 Pi 自带重试关闭，扩展仍可独立运行。

退避从 5 秒开始，指数增长并加入 ±20% 抖动，最高 120 秒。服务端 Retry-After 下限优先。连续失败最多额外续接 20 次，首次失败后 30 分钟内允许发起续接。已开始的请求和 Pi 原生重试可能超出这个窗口，并产生额外费用。成功完成模型轮次后重置预算。

插件通过 Pi 的上下文编辑排除末尾连续失败回复，保留原始日志、用户输入和已提交的工具结果。只在可确认前序用户输入或工具结果时续接。插件不会直接重放工具，模型仍可能自行重复操作。对有外部副作用的工作请谨慎使用。

| 操作 | 效果 |
| --- | --- |
| Esc 或 `/retry stop` | 取消当前插件退避 |
| `/retry` | 跳过当前插件退避，仍遵守服务端等待下限 |
| `/retry off`、`/retry on` | 关闭或开启插件恢复，不影响计时和 Pi 原生重试 |
| `/retry status`、`/retry stats` | 查看开关、等待状态和会话内续接及恢复次数 |

## 开发与验证

使用 Node.js 24.12+ 和 npm。源码由 Pi 直接加载，无需编译。测试使用临时配置和本地 HTTP 模拟模型，不需要真实密钥。

```sh
npm ci
npm run check
npm test
openspec validate --all --strict
```

变更文档位于 `openspec/changes/add-request-recovery/`。入口为 `src/index.ts`，计时和恢复分别由 `src/timer.ts` 与 `src/recovery.ts` 管理。
