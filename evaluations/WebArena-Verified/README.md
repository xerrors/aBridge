# WebArena-Verified Hard 100

[固定题单](hard100.json)共 100 题。[原轮成绩](results/2026-12-11-69d1898.json)为 **79/100**，含 20 题失败、1 题评分报错。第 235 题补评和重跑均复现上游评分错误。原轮测试提交 `69d1898`，使用 Pi Agent 和 HTTP 录制代理。下方脚本使用 Python Responses 和 Playwright HAR，产生独立结果。

## 跑题

需要 Linux x86-64、Docker、Python 3.12、[Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/)（验证版本 158.0.8127.107）和 Responses 模型服务。用 `npm install && npm run build` 构建 aBridge，按[部署说明](../../docs/deployment.md)启动两个使用独立数据目录的本地 Server。每个 Server 建一个浏览器设备和只授权该设备的 Agent 连接。单跑第 21 题只需槽 0。

在仓库根目录运行这些命令。

```sh
suite=evaluations/WebArena-Verified
work=.local/webarena-verified
mkdir -p "$work"
git clone --depth 1 --branch v1.2.3 https://github.com/ServiceNow/webarena-verified.git "$work/upstream"
python3.12 -m venv "$work/venv"
"$work/venv/bin/pip" install \
  'webarena-verified @ git+https://github.com/ServiceNow/webarena-verified.git@6473f72db5dcefc97b5725b59e734504edc28a21' \
  'playwright==1.65.3'
curl -fL https://raw.githubusercontent.com/ServiceNow/webarena-verified/cd04cb7330bf22a3409a8e3ef6b7b2ec671d3a1f/assets/dataset/webarena-verified.json \
  -o "$work/dataset.json"
cp "$suite/run.example.json" "$work/run.json"
```

填写 Chrome 路径、模型地址和设备 ID，设置配置所列的 Key 环境变量。脚本使用上游测试账户。每题重建所用站点并启动新 Chrome Profile。

```sh
"$work/venv/bin/python" "$suite/run.py" --config "$work/run.json" \
  --upstream "$work/upstream" --dataset "$work/dataset.json" \
  --out "$work/task-21" --task-id 21
python3 "$suite/evaluate.py" report "$suite/results/2026-12-11-69d1898.json"
```

跑全套时去掉 `--task-id`，改用一个新输出目录。每题预算为 50 次模型调用、80 次工具调用和 20 分钟。回答、HAR 和轨迹留在本地。单题重评参数见 `evaluate.py grade --help`。
