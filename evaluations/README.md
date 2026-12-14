# aBridge 评测

## [WebArena-Verified · 684 道无 Map 依赖的题目](WebArena-Verified/README.md)

| 工具           |                通过率 |            总用量 | 峰值价估算 | 单题耗时中位数 |
| -------------- | --------------------: | ----------------: | ---------: | -------------: |
| aBridge        | **464/684（67.84%）** | **2.66 亿 token** | **¥70.76** |      231.94 秒 |
| Playwright MCP |     457/684（66.81%） |     4.65 亿 token |    ¥105.27 |  **186.20 秒** |

## AndroidWorld · 116 个官方任务模板

2026 年 12 月 14 日，历史内部候选版使用 Pi 1.9.0 和 DeepSeek V4.1 Flash 在三台 Android 13 模拟器上实测。首跑 **92/114（80.70%）**，恢复环境故障后 **96/114（84.21%）**。C030 和 C039 预先排除计分，官方评分为 1 计为通过。[逐题结果](AndroidWorld/results/2026-12-14.json)

公开版使用固定模型响应在实际模拟器上完成 B010，官方评分为 **1.0**，清理成功。[运行入口](AndroidWorld/pi/README.md)

## MiniWoB++

`npm run benchmark:miniwob` 使用固定模型的 Codex Agent，通过 MCP、Server、WebSocket 和实际扩展完成冻结的 MiniWoB++ 任务（6 类 × 2 个种子）。需要已登录的 Codex CLI 和 Chrome for Testing。[评测入口](MiniWoB++/agent-run.ts)

`npm run benchmark:miniwob -- --model-catalog /absolute/path/to/models.json` 固定实际模型元数据并记录其摘要。`--holdout` 单独运行额外 seed=2（非盲测）。`npm run benchmark:smoke` 运行固定策略冒烟测试。[冒烟入口](MiniWoB++/run.ts)
