# WebArena-Verified

本目录记录 aBridge 在 WebArena-Verified Hard 题集上选定的 100 道题。任务由上游提供，完成情况由上游评分器判定。公开结果使用本目录的固定清单作为分母。[上游项目](https://github.com/ServiceNow/webarena-verified) · [Hard 题集](https://github.com/ServiceNow/webarena-verified/blob/v1.0.0/assets/dataset/subsets/webarena-verified-hard.json)

## 清单和成绩

- [hard100.json](hard100.json) 固定题号、两槽的顺序、数据 SHA-256 和评分器源码版本。两槽分别有 63 和 37 道题。
- [results](results/README.md) 保存被测提交、产物 SHA-256、模型、工具清单、预算、逐题得分、耗时和调用次数。
- [evaluate.py](evaluate.py) 校验公开结果、汇总计分，并可调用上游评分器处理自备的单题产物。

原始轮的通过率为通过题数除以 100。失败和评分报错各占一个题位，都没有通过分。用原始产物补评记为 `regrade`，从初始站点重新跑一题记为 `rerun`。两者都只针对原轮评分报错的题。原始记录保留，JSON 另列按补评或重跑结果计算的汇总。

## 运行条件

本轮用对应提交构建 aBridge Server 和 Chrome 扩展。模型通过 OpenAI-compatible Responses 接口调用，并从 MCP 获得结果中列出的 13 个工具。每题最多 50 次模型调用、80 次工具调用、1,200 秒，浏览器视口为 1280 × 800，图像上下文预算为 12 MiB。

每个槽有独立站点和浏览器 Profile。每题先恢复关联站点的数据，再从上游任务入口执行，最后保存响应与网络记录。并行时每个槽只执行一题。原轮使用本地部署和代理调度器。公开脚本提供评分和汇总，端到端运行还需复现者配置站点、模型服务、aBridge MCP、代理调度及记录采集。

## 复现评分

使用 Python 3.12，安装与运行记录中源码一致的评分器，并下载冻结的数据文件。

```sh
python3.12 -m venv .local/webarena-verified/venv
.local/webarena-verified/venv/bin/python -m pip install \
  'webarena-verified @ git+https://github.com/ServiceNow/webarena-verified.git@6473f72db5dcefc97b5725b59e734504edc28a21'
curl --fail --location \
  https://raw.githubusercontent.com/ServiceNow/webarena-verified/cd04cb7330bf22a3409a8e3ef6b7b2ec671d3a1f/assets/dataset/webarena-verified.json \
  --output .local/webarena-verified/dataset.json
```

评分器源码来自 v1.2.3，数据来自 v1.0.0。历史运行记录里的包版本是 1.0.0，运行清单还记录了实际导入的评分器源码提交。脚本核对上游 evaluator checksum 和数据文件 SHA-256。[评分器发布](https://github.com/ServiceNow/webarena-verified/releases/tag/v1.2.3) · [上游评分说明](https://servicenow.github.io/webarena-verified/getting_started/usage/)

用上游格式准备一份本地 JSON 配置，其站点地址与待评分网络记录一致。再提供该题的结构化 Agent 响应和 HAR。

```sh
.local/webarena-verified/venv/bin/python evaluations/WebArena-Verified/evaluate.py grade \
  --task-id 21 \
  --config .local/webarena-verified/config.json \
  --dataset .local/webarena-verified/dataset.json \
  --response .local/webarena-verified/agent_response.json \
  --trace .local/webarena-verified/network.har
```

题面和评分规则从上游取得。原始 Agent 响应、HAR、轨迹、屏幕截图和运行配置按本地记录保管，提交到本目录的是白名单字段和校验值。
