#!/usr/bin/env bash
# aBridge Linux 浏览器安装器。发布时写入对应的版本和包摘要。
set -euo pipefail

usage() {
    printf '%s\n' '用法：bash install-browser-client.sh [aBridge HTTP(S) 根地址]'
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
    local unit=$1 python=$2 client=$3 temporary executable script variable assignment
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
            for variable in ABRIDGE_BROWSER_HOME PLAYWRIGHT_BROWSERS_PATH XDG_CACHE_HOME; do
                if [[ -v $variable ]]; then
                    assignment=$(unit_quote "$variable=${!variable}")
                    printf 'Environment=%s\n' "$assignment"
                fi
            done
            printf '\n[Install]\nWantedBy=default.target\n'
        } > "$temporary"
        mv -fT -- "$temporary" "$unit"
    )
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
    # Bash 从下载管道读取脚本，交互输入单独走控制终端。
    if ! { exec 3<> /dev/tty; } 2>/dev/null; then
        printf '%s\n' '请在交互终端运行。通过 SSH 执行时请分配终端（ssh -t）。' >&2
        exit 2
    fi
    local origin=${1:-}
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
    flock 9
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

    if [[ ! -f "$install_dir/.installed" || ! -x "$python" || ! -x "$client" ]]; then
        sudo apt-get update
        sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl python3-venv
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
        sudo env DEBIAN_FRONTEND=noninteractive "$python" -m playwright install-deps chromium
        "$python" -m playwright install --no-shell chromium
        touch "$install_dir/.installed"
    fi

    local status state
    status=$("$python" -I "$client" status)
    state=$("$python" -I -c '
import json
import sys

status = json.loads(sys.argv[1])
if status["status"] != "unbound" and status["browser_origin"] != sys.argv[2]:
    sys.exit("当前浏览器已绑定其他 aBridge 地址，请核对地址和运行账号。")
if status.get("revision"):
    sys.exit("当前浏览器由平台托管，请使用普通 Linux 账号的独立绑定。")
print(status["status"])
' "$status" "$origin")
    if [[ $state == unbound ]]; then
        "$python" -I "$client" bind --server "$origin" <&3
    fi

    sudo loginctl enable-linger "$EUID"
    if [[ $state == running ]] && ! systemctl --user is-active --quiet "$service"; then
        "$python" -I "$client" stop
    fi
    install_service "$unit" "$python" "$client"
    systemctl --user daemon-reload
    systemctl --user enable "$service"
    systemctl --user restart "$service"
    local attempt
    for (( attempt=0; attempt<30; attempt++ )); do
        if status=$("$python" -I "$client" status 2>/dev/null) &&
            "$python" -I -c 'import json, sys; sys.exit(not json.loads(sys.argv[1]).get("connected"))' "$status"; then
            printf '%s\n' '浏览器已上线，后台服务已启用开机自启。'
            return
        fi
        sleep 1
    done
    printf '%s\n' '服务已注册，30 秒内未连上 aBridge。请运行 journalctl --user -u abridge-browser.service 查看日志。' >&2
    return 1
}

main "$@"
