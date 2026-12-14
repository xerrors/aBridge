#!/usr/bin/env bash
# aBridge Linux 浏览器安装器。发布时写入对应的版本和包摘要。
set -euo pipefail

usage() {
    printf '%s\n' '用法：bash install-browser-client.sh [--install-only | aBridge HTTP(S) 根地址]'
}

unit_quote() {
    # systemd 路径按字面值传递，保留空格并转义说明符。
    local value=$1
    if [[ $value =~ [[:cntrl:]] ]]; then
        printf '%s\n' '服务路径不能包含控制字符。' >&2
        return 1
    fi
    value=${value//\\/\\\\}
    value=${value//\"/\\\"}
    value=${value//%/%%}
    printf '"%s"' "$value"
}

install_service() {
    local unit=$1 python=$2 client=$3
    shift 3
    local executable script assignment temporary
    executable=$(unit_quote "$python")
    script=$(unit_quote "$client")
    mkdir -p -- "${unit%/*}"
    temporary=$(mktemp -- "${unit%/*}/.abridge-browser.XXXXXX")
    (
        trap 'if [[ -f $temporary ]]; then rm -- "$temporary"; fi' EXIT
        {
            cat <<'EOF'
# Managed by the aBridge browser installer
[Unit]
Description=aBridge Headless Browser

[Service]
Type=exec
Restart=on-failure
RestartSec=5
UMask=0077
EOF
            printf 'ExecStart=:%s -I %s run\n' "$executable" "$script"
            for assignment in "$@"; do
                assignment=$(unit_quote "$assignment")
                printf 'Environment=%s\n' "$assignment"
            done
            printf '\n[Install]\nWantedBy=default.target\n'
        } > "$temporary"
        mv -fT -- "$temporary" "$unit"
    )
}

resolve_environment() {
    # 使用已展开的服务环境锁定 Profile，避免重跑安装器时切换绑定目录。
    "$1" -I -c '
import os
import pathlib
import pwd
import shlex
import sys

config = dict(line.split("=", 1) for line in sys.argv[1].splitlines() if "=" in line)
manager = dict(line.split("=", 1) for line in sys.argv[3].splitlines() if "=" in line)
default = pathlib.Path(pwd.getpwuid(os.getuid()).pw_dir) / ".local/state/abridge-client-browser"
target = os.environ.get("ABRIDGE_BROWSER_HOME")
environment = {}
home = pathlib.Path(target or manager.get("ABRIDGE_BROWSER_HOME") or default)
if config.get("FragmentPath"):
    if config.get("LoadState") != "loaded" or "Environment" not in config:
        sys.exit("无法核对已有服务的 Profile，未停止或替换服务。")
    try:
        environment = dict(word.replace("\\$", "$").replace("\\`", "`").split("=", 1)
                           for word in shlex.split(config["Environment"]))
    except ValueError:
        sys.exit("无法核对已有服务的 Profile，未停止或替换服务。")
    # unit 未定义时服务仍继承用户管理器环境，忽略它会孤立原 Profile。
    existing = pathlib.Path(environment.get("ABRIDGE_BROWSER_HOME") or manager.get("ABRIDGE_BROWSER_HOME") or default)
    if not existing.is_absolute():
        sys.exit("已有服务的 Profile 不是绝对路径，未停止或替换服务。")
    existing = existing.resolve()
    if target is not None and home.resolve() != existing:
        sys.exit("ABRIDGE_BROWSER_HOME 与已有服务的 Profile 不同，未停止或替换服务；请使用原目录重试。")
    home = existing
elif pathlib.Path(sys.argv[2]).exists() or config.get("LoadState") != "not-found":
    sys.exit("无法核对已有服务的 Profile，未停止或替换服务。")
elif not home.is_absolute():
    sys.exit("ABRIDGE_BROWSER_HOME 必须为绝对路径。")
environment["ABRIDGE_BROWSER_HOME"] = str(home.resolve())
for name in ("ABRIDGE_BROWSER_HOME", "PLAYWRIGHT_BROWSERS_PATH", "XDG_CACHE_HOME"):
    value = environment.get(name) or manager.get(name) or os.environ.get(name)
    if value is None:
        continue
    if not value.isprintable():
        sys.exit("服务环境包含控制字符，未停止或替换服务。")
    print(f"{name}={value}")
' "$2" "$3" "$4"
}

validate_binding() {
    "$1" -I -c '
import json
import sys

binding = json.loads(sys.argv[1])
if binding.get("revision"):
    sys.exit("当前浏览器由平台托管，请使用普通 Linux 账号的独立绑定。")
if sys.argv[2] and binding.get("browser_origin") and binding["browser_origin"] != sys.argv[2]:
    sys.exit("当前浏览器已绑定其他 aBridge 地址，请核对地址和运行账号。")
print(binding.get("status", ""))
' "$2" "$3"
}

validate_runtime() {
    # unbound 回执不含平台版本；用同用户 socket 的真实进程确认只停止普通 run。
    "$1" -I -c '
import os
import pathlib
import socket
import struct
import sys

with socket.socket(socket.AF_UNIX) as peer:
    peer.settimeout(2)
    try:
        peer.connect(str(pathlib.Path(sys.argv[1]) / "control.sock"))
    except (FileNotFoundError, ConnectionRefusedError):
        sys.exit(0)
    pid, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != os.getuid():
        sys.exit("浏览器运行账号不匹配，未停止进程。")
    process = pathlib.Path("/proc") / str(pid)
    command = process.joinpath("cmdline").read_bytes().split(b"\0")
    if command[-2] != b"run":
        sys.exit("当前浏览器不是普通 run 实例，可能由平台托管；未停止进程。")
    for line in process.joinpath("cgroup").read_text().splitlines():
        groups = line.split(":", 2)[2].split("/")
        manager = f"user@{uid}.service"
        services = [group for group in groups if group.endswith(".service") and group != manager]
        if services and (services != ["abridge-browser.service"] or manager not in groups or not pathlib.Path(sys.argv[2]).is_file()):
            sys.exit("当前浏览器由自定义服务托管，请先自行停止；未停止进程。")
' "$2" "$3"
}

wait_profile_released() {
    local python=$1 home=$2
    # stop 的 socket 回执先于监督进程退出；等待同一 flock，而不是删除锁文件。
    "$python" -I -c '
import fcntl
import pathlib
import sys
import time

with (pathlib.Path(sys.argv[1]) / "profile.lock").open("a") as lock:
    deadline = time.monotonic() + 30
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                sys.exit("浏览器 Profile 仍被占用，未执行绑定或启动；请检查原进程后重试。")
            time.sleep(0.1)
' "$home"
}

stop_browser() {
    local python=$1 client=$2 home=$3 unit=$4
    validate_runtime "$python" "$home" "$unit"
    if ! "$python" -I "$client" stop; then
        printf '%s\n' '无法停止原浏览器，未执行绑定或启动；请检查原进程后重试。' >&2
        return 1
    fi
    wait_profile_released "$python" "$home"
}

main() {
    if [[ ${1:-} == --help ]]; then
        usage
        exit 0
    fi
    if (( $# > 1 )); then
        usage >&2
        exit 2
    fi
    local version='@VERSION@'
    local archive_sha256='@ARCHIVE_SHA256@'
    if [[ ! $archive_sha256 =~ ^[a-f0-9]{64}$ ]]; then
        printf '%s\n' '请从 aBridge 的 GitHub Release 下载生成的安装脚本。' >&2
        exit 2
    fi
    local origin=${1:-} install_only=false
    local -a sudo_command=(sudo)
    if [[ $origin == --install-only ]]; then
        install_only=true
        origin=''
        sudo_command+=(-n)
        export PIP_NO_INPUT=1
        exec </dev/null
    else
        # Bash 从下载管道读取脚本，交互输入单独走控制终端。
        if ! { exec 3<> /dev/tty; } 2>/dev/null; then
            printf '%s\n' '请在交互终端运行。通过 SSH 执行时请分配终端（ssh -t）。' >&2
            exit 2
        fi
        if [[ -z $origin ]]; then
            printf '%s' 'aBridge HTTP(S) 地址：' >&2
            if ! IFS= read -r origin <&3; then
                exit 2
            fi
        fi
        origin=${origin%/}
        origin=${origin,,}
        if [[ ! $origin =~ ^https?://([a-z0-9.-]+|\[[a-f0-9:]+\])(:[0-9]{1,5})?$ ]]; then
            printf '%s\n' '请输入 aBridge 的 HTTP 或 HTTPS 根地址。' >&2
            exit 2
        fi
        case "$origin" in
            http://*:80) origin=${origin%:80} ;;
            https://*:443) origin=${origin%:443} ;;
        esac
    fi
    if (( EUID == 0 )) || [[ $(uname -m) != x86_64 ]] || ! command -v apt-get >/dev/null; then
        printf '%s\n' '请在 Ubuntu 或 Debian amd64 上使用可运行 sudo 的普通账号。' >&2
        exit 1
    fi

    local archive="abridge-client-browser-${version}-linux.tar.gz"
    local install_base="$HOME/.local/lib"
    local install_dir="$install_base/abridge-client-browser-$version"
    local python="$install_dir/.venv/bin/python"
    local client="$install_dir/abridge-client-browser"
    umask 077
    mkdir -p "$install_dir"
    exec 9>"$install_base/.abridge-browser-install.lock"
    if [[ $install_only == false ]]; then
        flock 9
    elif ! flock -n 9; then
        printf '%s\n' '已有安装任务正在运行，请稍后重试。' >&2
        exit 1
    fi
    local service=abridge-browser.service
    local unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$service"
    if [[ -e $unit || -L $unit ]]; then
        if [[ -L $unit || ! -f $unit || ! -O $unit ]] ||
            [[ $(head -n 1 -- "$unit") != '# Managed by the aBridge browser installer' ]]; then
            printf '已有自定义用户服务 %s，请先处理后再运行安装脚本。\n' "$unit" >&2
            exit 1
        fi
    fi
    if ! systemctl --user show --property=Version --value >/dev/null; then
        printf '%s\n' '无法连接 systemd 用户管理器。请通过 SSH 直接登录普通用户后重试。' >&2
        exit 1
    fi
    local manager_env=''
    if ! manager_env=$(systemctl --user show-environment 2>/dev/null); then
        manager_env=''
    fi
    local service_config property value
    if ! service_config=$(systemctl --user show --all --property=LoadState --property=FragmentPath --property=DropInPaths --property=Environment "$service"); then
        if [[ $service_config != *'LoadState=not-found'* ]]; then
            printf '%s\n' '无法核对已有用户服务，未停止或替换服务。' >&2
            exit 1
        fi
    fi
    while IFS='=' read -r property value; do
        if [[ $property == FragmentPath && -n $value && ( $value != "$unit" || ! -f $unit ) ]] ||
            [[ $property == DropInPaths && -n $value ]]; then
            printf '%s\n' '已有自定义用户服务或覆盖配置，请先处理后再运行安装脚本。' >&2
            exit 1
        fi
    done <<< "$service_config"

    if ! python3 -I -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
        printf '%s\n' '需要 3.10 或更高版本的系统 python3，请先安装或升级后重试。' >&2
        exit 1
    fi
    if [[ ! -f "$install_dir/.installed" || ! -x "$python" || ! -x "$client" || ! -f "$install_dir/abridge_browser.py" || ! -f "$install_dir/abridge_connect.py" ]]; then
        "${sudo_command[@]}" apt-get update
        "${sudo_command[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl python3-venv
        (
            download_dir=$(mktemp -d)
            trap 'rm -rf -- "$download_dir"' EXIT
            cd "$download_dir"
            curl --proto '=https' -fLSs -o "$archive" "https://github.com/xerrors/aBridge/releases/download/v$version/$archive"
            printf '%s  %s\n' "$archive_sha256" "$archive" | sha256sum --check -
            tar -xzf "$archive" --strip-components=1 -C "$install_dir"
        )
        python3 -m venv "$install_dir/.venv"
        "$python" -m pip install -r "$install_dir/requirements.txt"
        "${sudo_command[@]}" env DEBIAN_FRONTEND=noninteractive "$python" -m playwright install-deps chromium
        "$python" -m playwright install --no-shell chromium
        touch "$install_dir/.installed"
    fi

    local status state home prior assignments bound=false
    assignments=$(resolve_environment "$python" "$service_config" "$unit" "$manager_env")
    local -a environment
    mapfile -t environment <<< "$assignments"
    export "${environment[@]}"
    home=$ABRIDGE_BROWSER_HOME
    # 先核对原绑定的地址和平台归属，避免误停托管实例。
    prior=$("$python" -I -c 'import pathlib, sys; p = pathlib.Path(sys.argv[1]) / "binding.json"; print(p.read_text() if p.exists() else "{}")' "$home")
    validate_binding "$python" "$prior" "$origin" >/dev/null
    validate_runtime "$python" "$home" "$unit"
    if [[ $install_only == true ]]; then
        if ! sudo -n loginctl enable-linger "$EUID"; then
            printf '%s\n' '无法启用用户后台服务。请确认当前账号可用 sudo -n 执行安装命令，或改用交互安装。' >&2
            exit 1
        fi
        install_service "$unit" "$python" "$client" "${environment[@]}"
        systemctl --user daemon-reload
        printf '已安装浏览器客户端和用户服务。连接命令：\nABRIDGE_BROWSER_HOME=%q %q -I %q connect --server https://bridge.example.com --json\n' "$home" "$python" "$client"
        return
    fi
    if ! status=$("$python" -I "$client" status); then
        printf '%s\n' '无法读取浏览器绑定状态，未停止或替换服务。' >&2
        return 1
    fi
    state=$(validate_binding "$python" "$status" "$origin")
    if [[ $state == unbound ]]; then
        # systemd 必须先 stop，防止 Restart=on-failure 与新绑定争抢 Profile。
        if [[ -f $unit ]]; then
            if ! systemctl --user stop "$service"; then
                printf '%s\n' '无法停止安装器托管服务，未执行绑定；请检查服务后重试。' >&2
                return 1
            fi
        fi
        stop_browser "$python" "$client" "$home" "$unit"
        if ! "$python" -I "$client" bind --server "$origin" <&3; then
            printf '%s\n' '绑定未完成，安装器未启动服务；请核对地址与 Key 后重试。' >&2
            return 1
        fi
        bound=true
    fi

    sudo loginctl enable-linger "$EUID"
    if [[ $state == running ]] && ! systemctl --user is-active --quiet "$service"; then
        stop_browser "$python" "$client" "$home" "$unit"
    fi
    install_service "$unit" "$python" "$client" "${environment[@]}"
    systemctl --user daemon-reload
    systemctl --user enable "$service"
    systemctl --user restart "$service"
    local attempt
    for (( attempt=0; attempt<30; attempt++ )); do
        if ! status=$("$python" -I "$client" status 2>/dev/null); then
            sleep 1
            continue
        fi
        if ! state=$(validate_binding "$python" "$status" "$origin"); then
            return 1
        fi
        if [[ $state == unbound && $bound == false ]]; then
            # 运行中撤销后先停服，等待 Profile 锁释放后重新交互绑定。
            if [[ -f $unit ]] && ! systemctl --user stop "$service"; then
                printf '%s\n' '无法停止安装器托管服务，未执行绑定；请检查服务后重试。' >&2
                return 1
            fi
            wait_profile_released "$python" "$home"
            if ! "$python" -I "$client" bind --server "$origin" <&3; then
                printf '%s\n' '绑定未完成，安装器未启动服务；请核对地址与 Key 后重试。' >&2
                return 1
            fi
            bound=true
            systemctl --user restart "$service"
            continue
        fi
        if "$python" -I -c 'import json, sys; sys.exit(not json.loads(sys.argv[1]).get("connected"))' "$status"; then
            printf '%s\n' '浏览器已上线，后台服务已启用开机自启。'
            return
        fi
        sleep 1
    done
    printf '%s\n' '服务已注册，30 秒内未连上 aBridge。请运行 journalctl --user -u abridge-browser.service 查看日志。' >&2
    return 1
}

main "$@"
