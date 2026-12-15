"""独立 Linux 浏览器的远程确认。领取证明只保存在当前账号的私有目录。"""

import base64
import hashlib
import json
import math
import os
import re
import secrets
import shlex
import socket
import subprocess
import time
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError

from playwright.sync_api import Error

import abridge_browser as adapter


AUTHORIZATIONS = "/api/device-authorizations/"


def approval(data: dict) -> dict:
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", data["id"]) or not math.isfinite(data["expires_at"]):
        raise ValueError("invalid authorization")
    return {
        "status": "pending_approval",
        "authorization_url": data["browser_origin"] + "/?authorize=" + data["id"],
        "expires_at": data["expires_at"],
    }


def begin(path: Path, origin: str, profile: str) -> dict:
    verifier = secrets.token_urlsafe(32)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    try:
        response = adapter.request_json(origin, AUTHORIZATIONS + "remote", body={
            "name": ("Linux · " + socket.gethostname())[:80],
            "code_challenge": challenge, "code_challenge_method": "S256",
        })
    except HTTPError as exc:
        if exc.code in (404, 405):
            return {"status": "unsupported_server", "action": "upgrade_server_or_bind"}
        raise
    data = {
        "browser_origin": origin, "profile_dir": profile, "code_verifier": verifier,
        "id": response["id"], "expires_at": response["expires_at"],
    }
    result = approval(data)
    if result["authorization_url"] != response["authorization_url"]:
        return {"status": "origin_conflict"}
    adapter.save_private(path, data)
    return result


def resume(path: Path, data: dict, context, cancel: bool) -> dict:
    pending = approval(data)
    origin = data["browser_origin"]
    if data.get("claiming"):
        return {"status": "outcome_unknown"}
    if not cancel:
        # 领取可能创建设备。中断后先回读 Profile，不再发起新申请。
        adapter.save_private(path, {**data, "claiming": True})
    try:
        response = adapter.request_json(
            origin, AUTHORIZATIONS + data["id"] + ("" if cancel else "/poll"),
            body={"code_verifier": data["code_verifier"]}, method="DELETE" if cancel else "POST",
        )
    except (OSError, HTTPException, ValueError) as exc:
        if isinstance(exc, HTTPError):
            if exc.code in (404, 410):
                path.unlink()
                return {"status": "expired"}
            if exc.code == 429 and not cancel:
                adapter.save_private(path, data)
                return pending
            if exc.code == 409:
                adapter.save_private(path, {**data, "claiming": True})
                return {"status": "outcome_unknown"}
        elif isinstance(exc, adapter.BodyNotSent):
            # 服务端没有收到领取证明。
            adapter.save_private(path, data)
            return {"status": "offline"}
        return {"status": "cancel_failed" if cancel else "outcome_unknown"}

    if cancel:
        if response.get("ok") is not True:
            return {"status": "cancel_failed"}
        path.unlink()
        return {"status": "cancelled"}
    outcome = response.get("status")
    if outcome == "pending_approval":
        adapter.save_private(path, data)
        return pending
    if outcome in ("denied", "cancelled"):
        path.unlink()
        return {"status": outcome}

    # 即使确认回执丢失，也只承认同一设备在扩展中已保存的凭据。
    try:
        device_id = response["device_id"]
        if (outcome != "approved" or response["kind"] != "browser" or response["capabilities"] != ["browser"]
                or not re.fullmatch(r"[A-Za-z0-9_-]+", device_id)
                or not isinstance(response["key"], str) or not response["key"]):
            return {"status": "outcome_unknown"}
        adapter.save_private(path, {**data, "claiming": True, "device_id": device_id})
        binding = {"browser_origin": origin, "device_id": device_id, "revision": 0}
        try:
            state = adapter.activate_binding(context, path.parent, binding, key=response["key"])
        except (Error, OSError, ValueError):
            state = adapter.status(context, path.parent)
        if not state.get("bound") or not all(state.get(k) == v for k, v in binding.items()):
            return {"status": "outcome_unknown"}
        adapter.sync_binding(path.parent, state)
    except (Error, OSError, ValueError, TypeError, KeyError):
        return {"status": "outcome_unknown"}
    path.unlink()
    return adapter.describe(path.parent)


def conflict(state: dict, origin: str) -> str | None:
    if state.get("status") == "failed":
        return state.get("error", "restart_required")
    if state.get("revision"):
        return "managed_browser"
    if state.get("browser_origin", origin) != origin:
        return "origin_conflict"
    if state.get("revoked"):
        return "revoked"
    return None


def connect(home: Path, origin: str, profile: str, cancel: bool, status, stopped_browser) -> dict:
    path = home / "connect.json"
    data = json.loads(path.read_text()) if path.exists() else None
    if data is not None:
        if data["browser_origin"] != origin:
            return {"status": "origin_conflict"}
        if data["profile_dir"] != profile:
            return {"status": "profile_conflict"}
    if cancel:
        return resume(path, data, None, True) if data else {"status": "no_pending_request"}

    def unrelated_claim(state):
        return data and data.get("claiming") and (
            not data.get("device_id") or data["device_id"] != state.get("device_id")
        )

    state = status()
    if error := conflict(state, origin):
        return {"status": error}
    if state["running"] and unrelated_claim(state):
        return {"status": "outcome_unknown"}
    if state["running"] and not state["bound"]:
        return {"status": "browser_running"}
    if not state["running"] and (data or Path(profile).exists() or state["bound"]):
        with stopped_browser() as context:
            current = adapter.status(context, home)
            if error := conflict(current, origin):
                if current.get("revoked"):
                    adapter.sync_binding(home, current)
                return {"status": error}
            if current["bound"]:
                if unrelated_claim(current):
                    return {"status": "outcome_unknown"}
                adapter.sync_binding(home, current)
                state = adapter.describe(home)
            elif state["bound"]:
                return {"status": "profile_conflict"}
            elif data:
                state = resume(path, data, context, False)
                if not state.get("bound"):
                    return state
    if not state["bound"]:
        return begin(path, origin, profile)
    path.unlink(missing_ok=True)
    if state["running"]:
        outcome = "connected" if state["connected"] else "offline"
    else:
        outcome = start_service(home, state["device_id"], status)
    return {"status": outcome, "device_id": state["device_id"], "bound": outcome != "revoked"}


def start_service(home: Path, device_id: str, status) -> str:
    """只启动安装器为当前状态目录配置的服务。手动安装仍可运行 run。"""
    service = "abridge-browser.service"
    unit = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "systemd/user" / service
    if not unit.exists():
        return "bound"

    def systemctl(*args):
        return subprocess.run(["systemctl", "--user", *args], check=True, timeout=10,
                              stdin=subprocess.DEVNULL, capture_output=True, text=True).stdout

    try:
        if unit.is_symlink() or unit.stat().st_uid != os.getuid() or not unit.is_file():
            return "service_conflict"
        with unit.open() as stream:
            if stream.readline().strip() != "# Managed by the aBridge browser installer":
                return "service_conflict"
        config = systemctl("show", "--all", "--property=FragmentPath", "--property=DropInPaths",
                           "--property=Environment", service)
        fields = dict(line.split("=", 1) for line in config.splitlines() if "=" in line)
        if fields.get("FragmentPath") != str(unit) or fields.get("DropInPaths") != "":
            return "service_conflict"
        env = dict(item.split("=", 1) for item in shlex.split(fields["Environment"]))
        target = env.get("ABRIDGE_BROWSER_HOME", "").replace("\\$", "$").replace("\\`", "`")
        if not Path(target).is_absolute() or Path(target).resolve() != home.resolve():
            return "service_conflict"
        systemctl("enable", "--now", service)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            time.sleep(0.5)
            try:
                current = status()
            except BlockingIOError:
                continue
            if current.get("revoked"):
                return "revoked"
            if current.get("connected") and current.get("device_id") == device_id:
                return "connected"
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        return "service_failed"
    return "offline"
