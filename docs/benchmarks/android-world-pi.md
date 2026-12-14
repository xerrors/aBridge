# AndroidWorld 安卓应用操作评测

## 评测集

AndroidWorld 在安卓模拟器中评测应用操作。这次历史内部候选版评测覆盖全部 116 个官方任务模板，每个模板运行 1 个用例。官方按任务目标划分为两类。[AndroidWorld 论文附录 F](https://arxiv.org/pdf/2405.14573#page=28)

- **任务执行（TC，Task Completion）** 共 91 题，要求完成指定操作，例如在文件管理器中将一段音频从 Notifications 文件夹移到 Alarms 文件夹。
- **信息检索（IR，Information Retrieval）** 共 25 题，要求根据设备或应用中的现有信息作答，例如在 Simple Calendar Pro 中查询指定日程的地点。

## 我们如何评测

1. **冻结题目和环境。** 固定 AndroidWorld 官方提交 `55ddaf5edc6f6c25673aed343907d5b9dca66f84`、aBridge Server 提交 `fc9a74498aa4282e277362b0612b0d3223cf7ba3` 和候选 APK。每个官方模板取 1 题，按题单中的种子和参数生成目标，再用官方初始化流程准备应用状态。正式评测分配到三台独立的 Android 13 模拟器，每台同一时间只执行一题，每题建立独立会话并在结束后清理。[上游版本](https://github.com/google-research/android_world/tree/55ddaf5edc6f6c25673aed343907d5b9dca66f84) · [116 题输入](../../tools/android-world/pi/cases.csv)
2. **让 Pi 操作模拟器。** 使用 Pi 1.9.0 和 DeepSeek V4.1 Flash（`deepseek-flash`，`high`）。系统消息使用本次实跑的中文 Prompt，用户消息取官方任务的 `task.goal.trim()`。Pi 依次调用 `computer_observe` 获取界面树及截图，调用 `computer_act` 操作同台模拟器。[中文系统 Prompt](../../tools/android-world/pi-system-prompt.txt) · [Pi 运行代码](../../tools/android-world/pi/run.mjs)
3. **执行至模型结束或预算中止。** B 预算组 73 题，每题 360 秒和 45 个操作单位。C 预算组 43 题，每题 600 秒和 75 个操作单位。观察或普通动作每次计 1 单位，批量 `click_refs` 按提交的元素引用数计，最少 1 单位。模型给出最终回复时进入评分，超时或操作超额时中止并记录为无官方分。
4. **用官方评分器结算。** 任务执行题检查设备状态，信息检索题把最终回答交给官方评分器。只有官方奖励为 1 才计为通过，零分、部分分和无分均计入分母。事先冻结两道排除题 C030 和 C039，仍执行并保留回执。C030 的重发短信评分器发生已知错误，C039 的 OsmAnd 添加标记任务发生已知清理失败。其余用例仅在确认初始化、连接或评分环境故障后允许补跑。下表的通过率使用环境恢复后的通过题数除以固定计分题数。

## 历史成绩

| 官方题型       | 题目数 | 通过 / 计分 |     通过率 |
| -------------- | -----: | ----------: | ---------: |
| 任务执行（TC） |     91 |       77/89 |     86.52% |
| 信息检索（IR） |     25 |       19/25 |     76.00% |
| 合计           |    116 |  **96/114** | **84.21%** |

首次执行为 92/114（80.70%），下列成绩采用环境故障恢复后的有效回执。计分用例中，12 题获官方零分，6 题因超出操作预算而无官方分，均计入分母。结果适用于本次评测的 Android 候选 APK、系统提示和工具描述组合。[逐题数据](android-world-pi-results.json)

## 复现

**[如何复现 AndroidWorld Pi 评测](android-world-pi-reproduction.md)**

1. 按指南安装依赖，运行 `runner.py verify` 离线核对 116 题输入。
2. 构建待测 APK 并准备一台专用模拟器。在 `prepare` 和 `run` 中都追加 `--case B010` 可试跑蓝牙任务，省略 `--case` 可跑全量。
3. 用 `manifest.json` 核对运行配置，用 `episodes/<题号>/result.json` 和 `summary.json` 核对逐题评分及总分。

构建和设备环境、在线模型行为可能使复跑成绩发生变化。
