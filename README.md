<h1 align="center">
  <img src="docs/assets/brand/bridge.svg" width="44" alt="" valign="middle">
  aBridge
</h1>

<p align="center">自托管的 MCP 服务，让 Codex、Pi 等 Agent 操作你授权的浏览器、手机和电脑。</p>

<p align="center">
  <a href="https://github.com/xerrors/aBridge/releases/latest"><img src="https://img.shields.io/github/v/release/xerrors/aBridge?label=Release&amp;color=0066DD" alt="最新版本"></a>
  <a href="https://github.com/xerrors/aBridge/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/xerrors/aBridge/ci.yml?branch=main&amp;label=CI&amp;color=0066DD" alt="主分支 CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-0066DD" alt="Apache 2.0 许可证"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#android-图文发布演示">演示</a> ·
  <a href="#选择客户端">客户端</a> ·
  <a href="#评测与验证">评测</a> ·
  <a href="#开发与文档">文档</a>
</p>

## 工作方式

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/architecture-mobile.svg">
  <img src="docs/assets/architecture.svg" alt="Agent 通过 MCP 连接自托管的 aBridge Server，浏览器和各操作系统客户端分别通过 WebSocket 连接 Server。" width="100%">
</picture>

Agent 通过 MCP 连接你部署的 Server，各客户端独立注册并连入。你可以为每个 Agent 指定设备、能力和有效期，也可以在设备本机暂停访问。

## Android 图文发布演示

Pi 使用 DeepSeek 通过 aBridge 操作 Android。它下载配图，在离线测试 App「小蓝书」按顺序选图、填写标题和正文，仅发布到本机，再重新打开帖子核对内容与图片顺序。

<a href="https://xerrors.github.io/aBridge/demos/android-xiaolanshu-publish.mp4">
  <img src="docs/assets/android-xiaolanshu-publish.jpg" alt="Android 图文发布演示封面" width="100%">
</a>

[观看演示（1 分 46 秒，无声）](https://xerrors.github.io/aBridge/demos/android-xiaolanshu-publish.mp4) · [下载 MP4](docs/public/demos/android-xiaolanshu-publish.mp4?raw=true)

## 快速开始

在同一台电脑上，用 Codex CLI 连接 Chrome 并读取网页标题。需要 Chrome 116+、已登录的 Codex CLI，以及带 npm 的 Node.js（推荐 24）。[安装 Codex CLI](https://developers.openai.com/codex/cli/)

### 1. 启动 Server 并创建账户

在终端运行以下命令并保持 Server 运行。[GitHub Release v0.5.7](https://github.com/xerrors/aBridge/releases/tag/v0.5.7)

```bash
npm exec --yes \
  --package=https://github.com/xerrors/aBridge/releases/download/v0.5.7/xerrors-abridge-0.5.7.tgz \
  -- abridge --web
```

<details>
<summary>Windows PowerShell</summary>

```powershell
npm.cmd exec --yes --package=https://github.com/xerrors/aBridge/releases/download/v0.5.7/xerrors-abridge-0.5.7.tgz -- abridge --web
```

</details>

<details>
<summary>使用 Docker 启动 Server</summary>

```bash
docker run -d --name abridge --restart unless-stopped \
  -p 127.0.0.1:8765:8765 \
  -v abridge-data:/data \
  -e ABRIDGE_PUBLIC_ORIGIN=http://127.0.0.1:8765 \
  ghcr.io/xerrors/abridge:0.5.7
```

容器启动后，在本机终端生成管理员链接并用浏览器打开。链接含管理员凭据，请私下使用。

```bash
docker exec abridge node -e '
const fs = require("node:fs");
const token = fs.readFileSync("/data/server.db.admin-token", "utf8").trim();
console.log(process.env.ABRIDGE_PUBLIC_ORIGIN + "/#admin_token=" + encodeURIComponent(token));
'
```

</details>

使用 `--web` 启动时，浏览器会打开包含管理员凭据的链接。在「实例管理」中点击「创建用户」，再从左下角的「账户菜单」选择「登录账户」，用刚创建的普通账户登录。[打开本机管理台](http://127.0.0.1:8765/)

### 2. 授权 Chrome Profile

1. 在要交给 Agent 操作的 Chrome Profile 中安装 aBridge for Browser。[Chrome 应用商店](https://chromewebstore.google.com/detail/abridge-for-browser/jbkhngckehhhhkbgpjlifbbchhbeodjc) · [手动安装](docs/deployment.md#浏览器扩展)
2. 点击扩展的「连接浏览器」，填写 `http://127.0.0.1:8765` 和设备名称，再点击「在浏览器授权」。Chrome 如弹出站点权限提示，点击「允许」。用普通账户登录管理台，在确认页点击「授权并连接」。
3. 在管理台的「设备」中确认这台浏览器在线。打开「授权 Agent」，创建一条连接，选择这台设备，勾选浏览器能力（`browser`）并设置有效期。创建后复制仅显示一次的 **Agent Key**。

### 3. 配置 Codex CLI 并验证

在第二个终端中运行命令，在隐藏输入提示中粘贴 Agent Key。随后从同一个终端启动 Codex，让它从环境变量 `ABRIDGE_AGENT_KEY` 读取 Key。MCP 配置只引用变量名。[Codex MCP 配置](https://developers.openai.com/codex/mcp/)

```bash
printf 'Agent Key: '
read -rs ABRIDGE_AGENT_KEY
printf '\n'
export ABRIDGE_AGENT_KEY
codex mcp add abridge --url http://127.0.0.1:8765/mcp --bearer-token-env-var ABRIDGE_AGENT_KEY
codex
```

<details>
<summary>Windows PowerShell</summary>

```powershell
$key = Read-Host 'Agent Key' -AsSecureString
$env:ABRIDGE_AGENT_KEY = [pscredential]::new('abridge', $key).GetNetworkCredential().Password
Remove-Variable key
codex mcp add abridge --url http://127.0.0.1:8765/mcp --bearer-token-env-var ABRIDGE_AGENT_KEY
codex
```

</details>

先在 Codex 中发送这条提示。

> 请调用 aBridge 的 `devices_list`，列出已授权设备的名称、在线状态和当前可用的能力。

确认刚绑定的 Chrome 设备在线且 `browser` 可用，再发送下一条提示。

> 请使用 aBridge 为刚列出的 Chrome 设备开启浏览器会话，在任务标签页打开 `https://example.com/`，只读取页面标题，随后关闭会话并告诉我标题。

成功时，Codex 会调用 aBridge 的浏览器工具并返回 **Example Domain**。

<details>
<summary>连接失败时怎么检查</summary>

- MCP 超时或返回 404。确认 Server 仍在运行，Codex 配置的地址以 `/mcp` 结尾。
- MCP 返回 401。检查 Key 是否仍在有效期内，并从设置了 `ABRIDGE_AGENT_KEY` 的终端重新启动 Codex。
- 设备缺失、离线或 `browser` 不可用。保持 Chrome 的目标 Profile 打开，在扩展中确认已连接且访问未暂停，并在管理台检查 Agent 连接选中了该设备且授予 `browser`。

</details>

## 选择客户端

| 客户端                                                                                                                                                                                                                                                                                                                 | 用途                                                         | 环境                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------- |
| [Chrome 扩展](https://chromewebstore.google.com/detail/abridge-for-browser/jbkhngckehhhhkbgpjlifbbchhbeodjc)                                                                                                                                                                                                           | 沿用所选 Chrome Profile 的网站登录状态，在网页上查资料、填表 | Chrome 116+                        |
| [无头 Linux 浏览器](docs/deployment.md#无头-linux-浏览器客户端)                                                                                                                                                                                                                                                        | 在服务器上用独立 Chromium Profile 操作网页                   | 自动安装支持 Ubuntu / Debian amd64 |
| [Android App](apps/android/README.md)                                                                                                                                                                                                                                                                                  | 查看屏幕、操作 App、读写授权目录                             | Android 11+                        |
| macOS App（[下载](https://github.com/xerrors/aBridge/releases/download/v0.5.7/aBridge-0.5.7-macos-arm64-unsigned.zip) · [安装](docs/deployment.md#macos-app)）                                                                                                                                                         | 操作桌面应用、运行 Shell、读写 UTF-8 文件                    | Apple Silicon，macOS 14+           |
| [Windows 客户端预览](docs/windows-client.md#下载与安装)                                                                                                                                                                                                                                                                | 操作前台应用、运行 Shell、读写 UTF-8 文件                    | Windows 10/11 x64，未签名便携 ZIP  |
| Linux CLI（[amd64](https://github.com/xerrors/aBridge/releases/download/v0.5.7/abridge-client-0.5.7-x86_64-unknown-linux-musl.tar.gz) · [arm64](https://github.com/xerrors/aBridge/releases/download/v0.5.7/abridge-client-0.5.7-aarch64-unknown-linux-musl.tar.gz) · [安装](apps/linux-client/README.md#安装与绑定)） | 在开发机或服务器上运行 Shell、读写 UTF-8 文件                | Linux amd64 / arm64                |

### 连接 Android 或其他设备

跨机器使用时，按部署文档将 Server 配置到设备和 Agent 均能访问的地址。手机上的 `127.0.0.1` 指向手机自身。[反向代理与网络](docs/deployment.md#反向代理与网络)

1. 安装 Android App，在管理台「添加设备」中选择 Android 并生成绑定凭据。[下载 Android APK](https://github.com/xerrors/aBridge/releases/download/v0.5.7/aBridge-0.5.7-android.apk) · [Android 安装与绑定](apps/android/README.md)
2. 在手机里填写可访问的 Server 地址，点击「扫码填写 Device Key」并扫描管理台二维码。扫码只填入 Key，核对地址后点击「绑定设备」。
3. 在系统设置开启 aBridge 无障碍服务。回到 App 选择所需能力，点击「允许 Agent 操作」。设备上线后，在管理台的 Agent 连接中授权该设备和所需能力。

其他设备按上表的安装指引连接，上线后同样在管理台为 Agent 授予所需能力。

## 评测与验证

- **WebArena-Verified** 在 684 道无 Map 依赖的题中，aBridge 通过 **464 题（67.84%）**，Playwright MCP 通过 **457 题（66.81%）**。[逐题结果、费用、耗时与复跑步骤](evaluations/WebArena-Verified/README.md)
- **AndroidWorld** 历史内部候选版在模拟器上覆盖 116 个官方任务模板，114 题计分，首跑通过 **92/114**，环境故障恢复后通过 **96/114**。公开版的实测验证限于使用固定模型响应运行「关闭系统蓝牙」（B010），官方评分为 **1.0**。[计分口径与逐题结果](evaluations/AndroidWorld/README.md) · [公开复现指南](evaluations/AndroidWorld/pi/README.md)

[评测总览](evaluations/README.md)

客户端验证见各自文档。[macOS App](tools/README.md#macos-构建安装与发布) · [Windows 客户端](docs/windows-client.md#验证) · [Linux CLI](apps/linux-client/README.md)

## 授权与安全边界

- 实例管理员用 **Admin Token** 访问实例管理，设备客户端用 **Device Key**（部分界面称 Device Token）连接 Server，Agent 用 **Agent Key** 调用获授权的 MCP 工具。
- 在管理台为每个 Agent 选择设备、能力和有效期。设备本机可以随时暂停访问或关闭能力，这些设置会在重连后继续生效。
- 浏览器任务沿用该 Profile 的网站登录状态，页面脚本拥有当前用户的页面权限。Shell 和文件工具使用客户端所在账户的系统权限。
- 操作途中断连或超时时，先查询原操作状态，再检查页面或文件是否已经改变。撤销权限会阻止后续操作，已发生的修改需要另行处理。

## 与 Yuxi 一起使用

aBridge 可与 Yuxi 一起部署，通过 OIDC 登录管理台。由 Yuxi 调用 MCP 时，需显式启用平台委托，由 Yuxi 签发短期令牌。服务通过容器网络通信，设备使用部署时为 aBridge 配置的地址。[Yuxi](https://github.com/xerrors/Yuxi) · [OIDC 登录与平台 MCP 委托](docs/deployment.md#可选-oidc-登录与平台-mcp-委托)

## 开发与文档

从源码开发支持 Node.js 22.13+（22.x）、23.4+（23.x）和 24 及以上版本。用以下命令安装依赖并运行检查。

```sh
npm install
npm run check
```

检查覆盖格式、架构、类型、自动化测试和打包。启动开发版 Server 可使用 `npm run build` 和 `npm start -- --web`。

[官网与文档](https://xerrors.github.io/aBridge/)使用 VitePress，源码位于 `docs/`。在仓库根目录运行 `npm run docs:dev` 可本地预览，运行 `npm run docs:build` 可生成静态站点。向 `main` 提交 PR 时会检查官网构建，合并后由 GitHub Actions 自动发布到 GitHub Pages。

| 文档                                           | 内容                                             |
| ---------------------------------------------- | ------------------------------------------------ |
| [安装与维护](docs/deployment.md)               | Docker、Node.js、App、反向代理、升级与 OIDC 配置 |
| [架构与执行契约](docs/architecture.md)         | 模块职责、工具接口、会话、去重、取消与结果语义   |
| [Windows 客户端](docs/windows-client.md)       | 便携包、设备绑定、本机能力、更新与验证           |
| [浏览器客户端](docs/browser-profile-design.md) | Profile 授权、任务标签、网页工具及浏览器代码接口 |
| [Server API](apps/server/README.md)            | 管理员接口、Server 运行方式与分发说明            |
| [贡献指南](.github/CONTRIBUTING.md)            | 开发环境、检查命令与提交规范                     |
| [变更记录](docs/changelog.md)                  | 发布内容、破坏性变更与升级步骤                   |

[下载发布产物](https://github.com/xerrors/aBridge/releases) · [报告问题](https://github.com/xerrors/aBridge/issues) · [Apache-2.0 许可证](LICENSE)
