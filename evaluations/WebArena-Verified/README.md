# WebArena-Verified · aBridge 与 Playwright MCP

[WebArena-Verified](https://github.com/ServiceNow/webarena-verified) 共 812 题。本次覆盖全部 684 道不依赖 Map 的题。aBridge 多通过 **7 题**，少用 **42.73%** token，单题总耗时中位数多 **45.74 秒**。

| 指标                                 |                aBridge |  Playwright MCP 0.0.86 |
| ------------------------------------ | ---------------------: | ---------------------: |
| 通过率                               |             **67.84%** |                 66.81% |
| 通过 / 失败 / 评分报错               |          464 / 212 / 8 |          457 / 220 / 7 |
| 总 token                             |            266,086,160 |            464,604,684 |
| 缓存读取                             |            247,449,728 |            433,667,328 |
| 未缓存输入 / 输出                    | 14,705,720 / 3,930,712 | 26,596,459 / 4,340,897 |
| 模型调用                             |                 14,547 |                 15,641 |
| 工具调用 / 报错                      |           13,917 / 834 |           15,091 / 645 |
| Agent 耗时中位数                     |              100.13 秒 |               85.41 秒 |
| 单题总耗时中位数（含环境复位和评分） |              231.94 秒 |              186.20 秒 |

两组都通过 424 题，只有 aBridge 通过 40 题，只有 Playwright MCP 通过 33 题，两组都未通过 187 题。评分报错计入分母。[题单](tasks.json) · [逐题结果](results/2026-12-13.json)

| 站点（跨站题计入各相关站点） | aBridge | Playwright MCP |
| ---------------------------- | ------: | -------------: |
| GitLab                       | 115/204 |        115/204 |
| Reddit                       |  94/129 |         92/129 |
| 购物商城                     | 136/192 |        131/192 |
| 购物后台                     | 126/182 |        122/182 |
| Wikipedia                    |     1/6 |            0/6 |

两组分批运行，共用 Pi Agent、DeepSeek V4.1 Flash、Chrome 158、HTTP 录制代理和官方评分器。每题限 50 次模型调用、80 次工具调用、20 分钟。

开发期间试跑过其中 541 题。aBridge 由脚本管理会话，购物后台从 `/admin` 进入。Playwright MCP 从站点根地址进入，评分器用修正后的 `/admin` 地址和原始 HAR 复评。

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
