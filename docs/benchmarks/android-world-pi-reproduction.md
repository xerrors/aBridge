# AndroidWorld Pi 评测复现

本指南使用公开仓库中的 aBridge 构建，复跑 2026 年 12 月 14 日 AndroidWorld Pi 评测的任务和评分流程，覆盖全部 116 个官方任务模板。`runner.py` 初始化上游任务并用官方评分器结算，网关把 Pi 的工具调用限制在指定模拟器上。[评测报告](android-world-pi.md) · [逐题结果](android-world-pi-results.json)

## 固定输入

| 项目             | 版本和配置                                                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AndroidWorld     | `55ddaf5edc6f6c25673aed343907d5b9dca66f84`，[官方源码和安装说明](https://github.com/google-research/android_world/tree/55ddaf5edc6f6c25673aed343907d5b9dca66f84)                                             |
| 题单             | B 预算组 73 题、C 预算组 43 题，每个模板固定种子和参数。[cases.csv](../../tools/android-world/pi/cases.csv)                                                                                                  |
| 系统消息         | 直接加载 UTF-8 文件全文，SHA-256 为 `5d87fd2da65e33b835579977ded652b3244b5e35fcfebcce6c45851b96ac065d`。[中文系统 Prompt](../../tools/android-world/pi-system-prompt.txt)                                    |
| 用户消息         | `task.goal.trim()`，由初始化后的官方任务生成，不追加提示。题单的 `request_goal_sha256` 核对裁剪前的原文。                                                                                                    |
| Agent            | Pi 1.9.0，DeepSeek V4.1 Flash（`deepseek-flash`），思考级别 `high`，工具顺序执行（`sequential`）。[Pi 入口](../../tools/android-world/pi/run.mjs)                                                            |
| MCP 工具         | 仅 `computer_observe` 和 `computer_act`，工具描述以中文操作指引开头，随后是 `aBridge:` 开头的 Server 原文。调用时补入 `session_id`。[MCP 适配](../../tools/android-world/pi/mcp.mjs)                         |
| 操作预算         | B 预算组 360 秒 / 45 单位，C 预算组 600 秒 / 75 单位。每次观察或普通动作计 1 单位，批量 `click_refs` 按提交的元素引用数计，最少 1 单位。                                                                     |
| 模拟器           | Pixel 6、Google APIs Android 13（API 33，ARM64）、`en-US`、`UTC`，系统指纹为 `google/sdk_gphone64_arm64/emu64a:13/TE1A.240213.009/12342917:userdebug/dev-keys`，题目起始时间为 `2023-10-15T15:34:00+00:00`。 |
| Server           | `fc9a74498aa4282e277362b0612b0d3223cf7ba3`，实跑时为干净工作树。                                                                                                                                             |
| Android 候选 APK | `dev.abridge.android` Debug `0.5.4`（`5004`），SHA-256 为 `849b402f09d168ffeda029a72fd5564ed5fc3cf1ea633c52806766267d5918a6`。                                                                               |

表中的 Server 提交和 APK 哈希用于标识历史成绩。历史 Server 源码和签名 APK 由当时的评测环境提供。公开复跑使用当前仓库构建的 Server 和 Android APK，模型行为和工具契约可能不同。

## 安装并校验题单

从本仓库根目录执行。使用 Python 3.11、Node.js 22.19 或更新版本（历史运行用 22.23.5），以及 Android SDK 的 Emulator 和 Platform-Tools。还需要 `ffmpeg` 准备官方媒体任务、`lsof` 校验模拟器监听端口。构建 APK 需要 JDK 17 和 Android SDK Platform 36。[Android 构建说明](https://github.com/xerrors/aBridge/blob/main/apps/android/README.md)

```sh
umask 077
mkdir -p .local/android-world-pi
BENCH_DIR="$PWD/.local/android-world-pi"
git clone https://github.com/google-research/android_world.git "$BENCH_DIR/android_world"
git -C "$BENCH_DIR/android_world" checkout --detach 55ddaf5edc6f6c25673aed343907d5b9dca66f84
python3.11 -m venv "$BENCH_DIR/venv"
. "$BENCH_DIR/venv/bin/activate"
python -m pip install -r "$BENCH_DIR/android_world/requirements.txt"
(cd "$BENCH_DIR/android_world" && python setup.py generate_protos)
export PYTHONPATH="$BENCH_DIR/android_world"
npm install
npm --prefix tools/android-world/pi ci --ignore-scripts
python tools/android-world/pi/runner.py verify
npm run benchmark:report:check
```

aBridge 根目录的锁文件未随仓库分发，新副本使用 `npm install`。已有与该版本匹配的根锁文件时，可使用 `npm ci`。Pi 目录依赖按随源码分发的锁文件安装。

`verify` 检查上游提交与题单，重新生成并校对 116 题的目标和参数。报告检查核对 README、系统 Prompt 原始字节和题单，无需设备或模型请求。

```sh
python -m unittest discover -s tools/android-world/pi -p test_runner.py
node --test tools/android-world/pi/run.test.mjs
```

## 构建待测版本

`npm run build` 生成 Gradle 需要的 `dist/desktop/desktop-contract.json`。在 Apple Silicon 上该命令也会编译 macOS App，需要 Swift/Xcode 工具链。

```sh
npm run build
npm --prefix apps/android/ui ci --legacy-peer-deps
apps/android/gradlew -p apps/android assembleDebug
APK="$PWD/apps/android/build/outputs/apk/debug/aBridge Android-debug.apk"
```

已经持有历史 APK 时，可在 `prepare` 和 `run` 均追加 `--frozen`，强制校验 APK 哈希、模拟器指纹和应用版本。网关使用当前工作树的 Server。

## 准备模拟器并运行

使用可丢弃的测试 AVD、隔离的 ADB server 与私有输出目录。准备流程会安装应用，评测会改写应用数据、设备时间和网络状态。测试 ADB server 中只应出现本次选定的 `emulator-<端口>`，设备应无真实账号和数据。控制端服务与模拟器 gRPC 均使用回环地址。

按上游说明在 Android Studio 创建名为 `AndroidWorldAvdPi` 的 Pixel 6 AVD，系统镜像为 `system-images;android-33;google_apis;arm64-v8a`。下面的命令以 macOS 专用测试环境为例，默认 ADB server 仅连接这台测试模拟器。在同一终端内连续执行。先确认 `ANDROID_HOME` 指向本机 SDK，且三个端口均可用（控制台、其后一位的 ADB transport 和 gRPC）。

```sh
AVD=AndroidWorldAvdPi
PORT=5562
GRPC_PORT=8554
ADB="$ANDROID_HOME/platform-tools/adb"
"$ADB" start-server
"$ANDROID_HOME/emulator/emulator" -avd "$AVD" -port "$PORT" \
  -no-snapshot -grpc "$GRPC_PORT" -grpc-use-token > "$BENCH_DIR/emulator.log" 2>&1 &
EMULATOR_PID=$!
```

等模拟器进入主屏幕后，执行 `"$ADB" devices`，确认设备列表中只有 `emulator-5562`（或所选 `PORT` 对应的序列号），且状态为 `device`。然后读取本次 gRPC 端口对应的 token。模拟器将注册信息写到其运行目录。下例使用 macOS 默认目录，如 SDK 使用其他位置，调整 `AVD_REGISTRY`。

```sh
AVD_REGISTRY="$HOME/Library/Caches/TemporaryItems/avd/running"
GRPC_TOKEN_FILE="$BENCH_DIR/grpc-$GRPC_PORT.token"
awk -v port="$GRPC_PORT" '
  FNR == 1 { match_port = 0; token = "" }
  /^grpc\.port=/ { match_port = ($0 == "grpc.port=" port) }
  /^grpc\.token=/ { token = substr($0, index($0, "=") + 1) }
  match_port && token != "" { print token; exit }
' "$AVD_REGISTRY"/pid_*.ini > "$GRPC_TOKEN_FILE"
chmod 600 "$GRPC_TOKEN_FILE"
test -s "$GRPC_TOKEN_FILE"
```

使用非默认 ADB server 时，`ADB` 应指向固定连接到该实例的可执行包装器，并重定向 AndroidEnv 显式传入的 `-P 5037`。`prepare` 会安装并核对待测 APK，调用上游应用初始化流程，检查已安装应用和快照。

```sh
python tools/android-world/pi/runner.py prepare \
  --adb "$ADB" --port "$PORT" --grpc "$GRPC_PORT" --grpc-token-file "$GRPC_TOKEN_FILE" \
  --avd "$AVD" --base-apk "$APK"
```

通过私有凭据环境加载 `DEEPSEEK_API_KEY` 后启动网关。`--dir` 必须是不存在的路径。看到网关输出 `ready: true` 和配置位置后即可开始。

```sh
GATEWAY_DIR="$BENCH_DIR/gateway-01"
node --import tsx tools/android-world/pi/gateway/server.mjs \
  --adb "$ADB" --serial "emulator-$PORT" --avd "$AVD" --dir "$GATEWAY_DIR" &
GATEWAY_PID=$!
```

运行下面的命令，输出目录应为新目录。可在 `prepare` 和 `run` 均追加 `--case B010` 试跑蓝牙任务，或多次提供 `--case` 选择若干题。省略 `--case` 将顺序运行全部 116 题。这些命令调用 DeepSeek API 并产生费用。

```sh
python tools/android-world/pi/runner.py run \
  --adb "$ADB" --port "$PORT" --grpc "$GRPC_PORT" --grpc-token-file "$GRPC_TOKEN_FILE" \
  --avd "$AVD" --base-apk "$APK" --config "$GATEWAY_DIR/controller.json" \
  --out "$BENCH_DIR/run-01"
```

检查逐题回执后，执行 `kill "$GATEWAY_PID"` 停止网关，再执行 `kill "$EMULATOR_PID"` 关闭测试模拟器。历史评测分配至三台模拟器，每个复跑进程绑定一台模拟器，默认在单台上顺序执行。

## 核对评分

- `manifest.json` 记录题单和设备配置，`episodes/<题号>/` 保存实际请求、模型执行和官方评分回执，`summary.json` 汇总计分题和无分项。首个模型请求的契约回执可核对系统消息、两条工具描述及工具结构。工具结构依据实际 Server 生成，其哈希和历史不同会记录提示。
- 仅官方奖励等于 1 计为通过。C030、C039 仍执行并保留结果，因历史冻结时已知的评分器或清理故障，从固定分母排除。完整题单的固定分母为 114。其他题的零分、部分分及预算耗尽仍计入分母。
- 复跑默认每题一次。确认初始化、连接或官方评分环境故障后，登记原因并保留首次的 `episodes/<题号>/result.json` 与相关日志。恢复环境后，在新目录用 `--case` 复跑同题。汇总时每题只取一条记录，通常取首跑，仅对经核验的环境故障取恢复后的首次有效结果。预算耗尽和模型未完成目标均保留首跑成绩，禁止按分数选择补跑记录。
- 历史的 96/114 来自 2026 年 12 月 14 日内部候选版的正式回执。在公开版 Server 和 APK 上已校验 116 题冻结输入，并在实际 ARM64 模拟器上用固定的模型响应驱动 Pi，经 MCP 完成 B010。官方评分为 1，清理成功。使用公开流程对接在线 DeepSeek 的全量复跑尚待验证。

<details>
<summary>历史环境补跑记录</summary>

114 道计分题首跑 92 题满分、12 题零分、10 题无分。恢复后四道计分题取得满分，最终为 96 题满分、12 题零分、6 题无分。

| 题号 | 环境故障及恢复                                                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------ |
| C008 | 首次网关预检发现模拟器离线，模型未收到请求。第 2 次获 1 分。                                                 |
| C020 | 首次模型流式连接中途断开，第 2 次在模型请求前因 AndroidEnv 下载无障碍服务时的 TLS 连接中断。第 3 次获 1 分。 |
| C078 | 首次在模型请求前因 AndroidEnv 下载无障碍服务时的 TLS 连接中断。第 2 次获 1 分。                              |
| C081 | 首次在模型请求前因 AndroidEnv 下载无障碍服务时的 TLS 连接中断。第 2 次获 1 分。                              |

固定排除题 C030 首次在官方评分时报错，第 2 次在下载无障碍服务时连接中断，第 3 次获 1 分。C039 首次获 0 分，官方清理时因缺少地图标记表报错。两题始终排除在 114 题计分范围外。

</details>

从仓库根目录复算已提交的历史结果。每题的 `environmentRecovered` 是按上述规则选定的官方分数。

```sh
python - docs/benchmarks/android-world-pi-results.json <<'PY'
import json
import sys
from pathlib import Path

report = json.loads(Path(sys.argv[1]).read_text())
scored = [case for case in report["cases"] if case["id"] not in report["fixedExclusions"]]
print(f'{sum(case["environmentRecovered"] == 1 for case in scored)}/{len(scored)}')
PY
```

复核本地运行的 `summary.json`，用 `counted` 和 `reward` 重算 `full_credit` 与 `denominator`。单题或部分题运行只统计所选题目，只有全量结果使用分母 114。若合并环境补跑，按题号使用选定目录的 `episodes/<题号>/result.json` 中的 `reward` 替换对应原值，计分范围保持全量题单扣除 C030、C039。

```sh
python - "$BENCH_DIR/run-01/summary.json" <<'PY'
import json
import sys
from pathlib import Path

report = json.loads(Path(sys.argv[1]).read_text())
scored = [case for case in report["cases"] if case["counted"]]
passed = sum(case["reward"] == 1 for case in scored)
assert (passed, len(scored)) == (report["full_credit"], report["denominator"])
print(f"{passed}/{len(scored)}")
PY
```
