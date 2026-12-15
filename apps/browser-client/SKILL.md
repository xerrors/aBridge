---
name: abridge-client-browser
description: 在已获执行权限的 Linux 服务器安装或恢复独立 aBridge 浏览器，转交设备确认链接，验证服务和 MCP 访问权限。
---

# aBridge Linux 浏览器 @VERSION@

只操作用户指定且已有执行权限的主机和普通系统账号。确认目标 Server 的 HTTPS 根地址。不要索取或展示 Device Key、票据、领取证明、浏览器资料或私有状态文件。

## 安装

确认目标为 Ubuntu 或 Debian amd64，支持 Python 3.10+ 和 Chromium 沙盒。用 `systemctl --user status` 检查用户服务管理器，安装依赖和开启 linger 需要非交互 sudo 权限。权限不足时向管理员说明缺少的权限，不要等待密码输入或关闭沙盒。

在临时目录下载同版本安装器，校验后运行。已有同名自定义服务时保留原服务，停止安装并说明冲突。

```sh
release=https://github.com/xerrors/aBridge/releases/download/v@VERSION@
curl -fsSLO "$release/install-browser-client.sh" &&
curl -fsSLO "$release/install-browser-client.sh.sha256" &&
sha256sum -c install-browser-client.sh.sha256 &&
bash install-browser-client.sh --install-only
```

## 连接与恢复

使用安装器输出的命令和状态目录。默认安装示例中将地址替换为目标 Server。

```sh
client="$HOME/.local/lib/abridge-client-browser-@VERSION@"
"$client/.venv/bin/python" -I "$client/abridge-client-browser" connect --server https://bridge.example.com --json
```

- `pending_approval` 时只转交 `authorization_url` 和 `expires_at`（Unix 秒）。提醒用户核对服务、账号、机器和已有 Agent 权限。由用户在自己的设备上登录并确认。
- 用户确认或任务中断后，使用相同账号、Server、状态目录和 Profile 重复原命令。每次间隔至少两秒。用户要求取消时加 `--cancel`。
- `denied`、`cancelled`、`expired`、`revoked` 时停止。来源、Profile 或托管绑定冲突时保留原配置。遇到 `outcome_unknown` 先核对本机状态和管理台设备，禁止自动重新申请。旧 Server 不支持时提示升级或由用户在终端使用 `bind`。
- `bound` 表示已绑定。若服务离线，检查 `systemctl --user status abridge-browser.service` 和同一客户端的 `status`。不要重建 Profile。清理本次下载的临时文件。

## 验证

`connected` 表示扩展在线。使用当前 MCP 连接的 `devices_list` 核对设备 ID 和浏览器能力。用该 ID 打开浏览器会话，读取获准访问的测试页，结束后关闭测试会话。设备不可见或浏览器能力受限时，请用户检查当前 Agent 连接的设备范围和浏览器权限，不要扩大其他连接的权限。
