# AndroidWorld Pi 评测代码

本目录保存评测入口、固定题单和运行依赖。[本轮结果](../../../evaluations/AndroidWorld/results/2026-12-14.json)

使用 Python 3.11、Node.js 22.19 或更新版本，以及 Android SDK Emulator、Platform-Tools 和 `lsof`。AndroidWorld 的媒体任务需要 `ffmpeg`。按上游说明安装 AndroidWorld 及其依赖，生成 Python protobuf，并将该源码目录加入 `PYTHONPATH`。[固定的 AndroidWorld 上游版本](https://github.com/google-research/android_world/tree/55ddaf5edc6f6c25673aed343907d5b9dca66f84)

从 aBridge 仓库根目录安装依赖并校验 116 题的冻结输入。

```sh
npm install
npm --prefix tools/android-world/pi ci --ignore-scripts
python tools/android-world/pi/runner.py verify
```

使用专用的 ARM64 Android 13（API 33）模拟器（AVD 名称以 `AndroidWorldAvd` 开头）和 aBridge Debug APK。先执行 `runner.py prepare`，再使用 `gateway/server.mjs` 启动该模拟器独占的网关，最后将生成的 `controller.json` 传给 `runner.py run`。在 `prepare` 和 `run` 上均添加 `--case B010` 可运行单题。模型调用读取环境变量 `DEEPSEEK_API_KEY`。官方评分和清理回执写入运行目录。网关的 `GATEWAY_DIR` 应指向尚未创建的私有目录。[Android APK 构建](../../../apps/android/README.md#build-for-development)

```sh
python tools/android-world/pi/runner.py prepare --help
node --import tsx tools/android-world/pi/gateway/server.mjs \
  --adb "$ADB" --serial "emulator-$PORT" --avd "$AVD" --dir "$GATEWAY_DIR"
python tools/android-world/pi/runner.py run --help
```
