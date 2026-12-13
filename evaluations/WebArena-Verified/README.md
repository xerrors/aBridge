# WebArena-Verified · aBridge 与 Playwright MCP

[WebArena-Verified](https://github.com/ServiceNow/webarena-verified) 共 812 题，本次覆盖全部 684 道不依赖 Map 的题。aBridge 多通过 **7 题**，按峰值价估算节省 **¥34.51**，单题总耗时中位数多 **45.74 秒**。

| 指标             |               aBridge | Playwright MCP 0.0.86 |    aBridge 差值 |
| ---------------- | --------------------: | --------------------: | --------------: |
| 通过率           | **464/684（67.84%）** |     457/684（66.81%） |  +1.02 个百分点 |
| 预估总费用       |            **¥70.76** |               ¥105.27 |         −32.78% |
| 平均每题费用     |                ¥0.103 |                ¥0.154 |        −5.05 分 |
| 每通过一题的成本 |                ¥0.152 |                ¥0.230 |         −33.80% |
| 总用量           |     **2.66 亿 token** |         4.65 亿 token |         −42.73% |
| 平均每题用量     |        38.90 万 token |        67.92 万 token | −29.02 万 token |
| Agent 耗时中位数 |             100.13 秒 |          **85.41 秒** |       +14.72 秒 |
| 单题总耗时中位数 |             231.94 秒 |         **186.20 秒** |       +45.74 秒 |

每通过一题的成本 = 总费用 ÷ 通过题数。总耗时含环境复位和评分。差值用原始数据计算。

## 模型费用

按 [DeepSeek V4.1 Flash 高峰时段单价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)估算，实际扣费以账单为准。1M 表示 100 万 token。

| 类别           | 单价 / 1M | aBridge 用量 | aBridge 费用 | Playwright MCP 用量 | Playwright MCP 费用 |
| -------------- | --------: | -----------: | -----------: | ------------------: | ------------------: |
| 缓存命中输入   |     ¥0.04 |      247.45M |        ¥9.90 |             433.67M |              ¥17.35 |
| 缓存未命中输入 |     ¥2.00 |       14.71M |       ¥29.41 |              26.60M |              ¥53.19 |
| 输出           |     ¥8.00 |        3.93M |       ¥31.45 |               4.34M |              ¥34.73 |
| **合计**       |           |  **266.09M** |   **¥70.76** |         **464.60M** |         **¥105.27** |

## 分站点成绩

两组都通过 424 题，仅 aBridge 通过 40 题，仅 Playwright MCP 通过 33 题，两组都未通过 187 题。[题单](tasks.json) · [逐题结果](results/2026-12-13.json)

| 站点（跨站题计入各相关站点） | aBridge | Playwright MCP | 通过题数差 |
| ---------------------------- | ------: | -------------: | ---------: |
| GitLab                       | 115/204 |        115/204 |          0 |
| Reddit                       |  94/129 |         92/129 |         +2 |
| 购物商城                     | 136/192 |        131/192 |         +5 |
| 购物后台                     | 126/182 |        122/182 |         +4 |
| Wikipedia                    |     1/6 |            0/6 |         +1 |

<details>
<summary>调用次数、错误率与评测设置</summary>

| 指标            |         aBridge |  Playwright MCP |
| --------------- | --------------: | --------------: |
| 模型调用        |       14,547 次 |       15,641 次 |
| 工具调用        |       13,917 次 |       15,091 次 |
| 工具报错        | 834 次（5.99%） | 645 次（4.27%） |
| 输入缓存命中率  |          94.39% |          94.22% |
| 失败 / 评分报错 |   212 题 / 8 题 |   220 题 / 7 题 |

两组分批运行，共用 Pi Agent、DeepSeek V4.1 Flash、Chrome 158、HTTP 录制代理和官方评分器。每题限 50 次模型调用、80 次工具调用、20 分钟。评分报错计入分母。

</details>

## 核对与复跑

```sh
suite=evaluations/WebArena-Verified
python3 "$suite/evaluate.py" report
```

<details>
<summary>复跑步骤（Python Responses 调度，Playwright 录制 HAR）</summary>

需要 Linux x86-64、Docker、Node.js、Python 3.12 和 [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/)。在仓库根目录执行以下命令。

```sh
suite=evaluations/WebArena-Verified
work=.local/webarena-verified
mkdir -p "$work"
git clone --depth 1 --branch v1.2.3 https://github.com/ServiceNow/webarena-verified.git "$work/upstream"
python3.12 -m venv "$work/venv"
"$work/venv/bin/pip" install "$work/upstream" 'playwright==1.65.3' 'mcp==1.30.0'
npm install --prefix "$work" @playwright/mcp@0.0.86
cp "$suite/run.example.json" "$work/run.json"
```

填写 Chrome 路径、模型地址和密钥环境变量。aBridge 需要[启动本地 Server](../../docs/deployment.md)，配置浏览器设备和 Agent 连接。全套需将 [Wikipedia 快照](https://github.com/ServiceNow/webarena-verified/blob/v1.2.3/docs/environments/wikipedia.md)放入配置的 `data_dir`。

```sh
for backend in abridge playwright; do
  "$work/venv/bin/python" "$suite/run.py" --backend "$backend" --config "$work/run.json" \
    --upstream "$work/upstream" --dataset "$work/upstream/assets/dataset/webarena-verified.json" \
    --out "$work/$backend" --task-id 21
done
```

去掉 `--task-id 21` 并指定新输出目录可跑全部 684 题。单题复评见 `evaluate.py grade --help`。

</details>
