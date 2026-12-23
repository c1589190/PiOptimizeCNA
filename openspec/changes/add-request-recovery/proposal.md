# Proposal

## Why

Pi 等待远程模型时缺少首段输出耗时提示。newapi 渠道短时耗尽后，用户还需要手动发消息恢复工作。

## What Changes

- 初始化 CNA 的 Pi Agent 优化（PiOptimizeCNA）扩展。
- 状态栏逐秒显示等待时间，保留最近首段输出耗时。
- 原生恢复结束后，对可识别的暂时故障提供有预算的续接。

## Capabilities

### New Capabilities
- `request-visibility`: 模型请求等待及首段输出计时。
- `request-recovery`: 失败分类、退避、安全续接和人工控制。

### Modified Capabilities

无。

## Impact

新增 TypeScript 扩展、离线测试与安装说明，使用 Pi 1.11.0 公开接口。额外请求可能产生费用。
