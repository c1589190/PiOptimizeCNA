# Design

## Context

Pi 1.11.0 的 agent_end 之后可能发生原生重试或压缩。最后一条为 assistant 时直接 continue 可能无效。

## Goals / Non-Goals

**Goals:** 状态栏独立计时，安全续接当前会话，提供可取消的退避。

**Non-Goals:** 不替换模型或修改 Pi 安装，不持久化请求数据。

## Decisions

- before_provider_request 启动单调时钟，message_update 捕获首段有效内容，message_end 兜底。使用独立 setStatus 键。
- agent_before_settle 仅处理末尾连续失败的 assistant 消息，以 context_edit 从后续上下文排除失败记录，保留会话日志。仅在前一条为用户或工具结果等可续接上下文时继续。
- 退避从 5 秒开始，指数增长加随机抖动，上限 120 秒，服务端等待下限优先。等待时检测取消和新输入。会话内统计，不记录请求正文。

## Risks / Trade-offs

额外续接可能触发原生重试和额外计费。使用本地模拟供应商核对实际事件顺序、工具结果和中止行为。部分供应商只在结束时交付内容，此时计时精度受宿主限制。
