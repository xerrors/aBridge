"""aBridge 浏览器适配接口。宿主管理持久化 Chromium 上下文及其 Profile 锁。"""

import base64
import hashlib
import json
import shutil
import time
import urllib.request
from contextlib import contextmanager, suppress
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit
from uuid import uuid4

from playwright.sync_api import Error

adapter_api = 1
INSTALLATION = Path(__file__).resolve().parent
MAX_MESSAGE = 8192
LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}


class BindingMissing(ValueError):
    """扩展已明确缺少预期绑定。"""


def valid_origin(origin: str, allow_http: bool = False) -> str:
    """凭据仅发送至规范化的 HTTPS 或显式信任的 HTTP 来源。"""
    if not isinstance(origin, str) or not isinstance(allow_http, bool):
        raise ValueError("invalid server origin")
    url = urlsplit(origin)
    host = url.hostname or ""
    address = f"[{host}]" if ":" in host else host
    port = url.port
    authority = address if port is None else f"{address}:{port}"
    if (
        not host
        or origin != f"{url.scheme}://{authority}"
        or any(c.isspace() or c in "%\\@*" for c in host)
        or url.scheme not in {"https", "http"}
        or (url.scheme == "http" and not allow_http and host not in LOOPBACK_HOSTS)
    ):
        raise ValueError("invalid server origin")
    if port == (443 if url.scheme == "https" else 80):
        return f"{url.scheme}://{address}"
    return origin


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """禁止跟随携带凭据的请求重定向。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        """让携带凭据的重定向请求失败。"""
        return


class BodyNotSent(OSError):
    """请求正文尚未交给网络连接。"""


def request_json(origin: str, path: str, *, body=None, key=None, method=None) -> dict:
    """凭据只发往指定服务，禁止继承代理或跟随重定向。"""
    headers = {"Content-Type": "application/json"} if body is not None else {"Authorization": f"Bearer {key}"}
    # http.client 在建连并发送请求头后才读取正文。读取开始后不能假设领取证明未发出。
    data = BytesIO(json.dumps(body).encode()) if body is not None else None
    if data is not None:
        headers["Content-Length"] = str(data.getbuffer().nbytes)
    request = urllib.request.Request(origin + path, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        response = opener.open(request, timeout=6)
    except urllib.error.HTTPError:
        raise
    except OSError as exc:
        if data is not None and data.tell() == 0:
            raise BodyNotSent() from exc
        raise
    with response:
        result = json.loads(response.read(16384))
    if not isinstance(result, dict):
        raise ValueError("invalid server response")
    return result


def device_request(origin: str, path: str, *, body=None, key=None) -> dict:
    device = request_json(origin, path, body=body, key=key)
    if device["kind"] != "browser" or device["capabilities"] != ["browser"]:
        raise ValueError("a Browser Device Key is required")
    return device


def binding_for(home: Path) -> dict | None:
    """回读扩展已经确认的绑定。"""
    try:
        return json.loads((home / "binding.json").read_text())
    except FileNotFoundError:
        return None


def save_private(path: Path, data: dict) -> None:
    """在同一目录以 0600 权限原子替换状态文件。"""
    stream = NamedTemporaryFile(dir=path.parent, mode="w", delete=False)
    pending = Path(stream.name)
    try:
        with stream:
            json.dump(data, stream)
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def save_binding(home: Path, binding: dict) -> None:
    save_private(home / "binding.json", binding)


class BindingConflict(ValueError):
    """请求与已准备的来源或现有设备绑定冲突。"""


def prepare(home: Path, server: str | None, *, foreground_tabs: bool = False, allow_http: bool = False) -> Path:
    """准备当前实例的扩展目录。独立浏览器首次手动绑定前可不指定来源。"""
    if not isinstance(foreground_tabs, bool):
        raise ValueError("foreground_tabs must be a boolean")
    origin = valid_origin(server, allow_http) if server is not None else None
    prior = binding_for(home)
    if prior and origin and origin != prior["browser_origin"]:
        raise BindingConflict("server origin changed")
    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    extension = home / "extension"
    shutil.copytree(INSTALLATION / "extension", extension, dirs_exist_ok=True)
    if origin:
        url = urlsplit(origin)
        host = url.hostname if ":" not in url.hostname else f"[{url.hostname}]"
        # Chrome 按主机授权；平台交接还要匹配端口。
        manifest_path = extension / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        manifest["host_permissions"] = [f"{url.scheme}://{host}/*"]
        manifest_path.chmod(0o600)
        manifest_path.write_text(json.dumps(manifest))
    settings = {"foreground_tabs": foreground_tabs, "browser_origin": origin}
    (extension / "installation.json").write_text(json.dumps(settings))
    return extension.resolve()


@lru_cache(maxsize=1)
def connection_url() -> str:
    manifest = json.loads((INSTALLATION / "extension/manifest.json").read_text())
    # 发行物的公开密钥固定扩展 ID，重启及升级沿用同一 Profile。
    digest = hashlib.sha256(base64.b64decode(manifest["key"], validate=True)).hexdigest()[:32]
    extension_id = digest.translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))
    return f"chrome-extension://{extension_id}/connection.html"


@contextmanager
def connection_page(context):
    """在 Chromium 默认持久上下文创建后台页，不占用宿主的活动标签。"""
    if context is None or not context.browser:
        raise ValueError("a running persistent Chromium context is required")
    session = context.browser.new_browser_cdp_session()
    marker = f"about:blank#{uuid4()}"
    target = page = None
    try:
        with context.expect_page(lambda page: page.url == marker, timeout=4000) as created:
            target = session.send("Target.createTarget", {"url": marker, "background": True})
        page = created.value
        page.goto(connection_url(), timeout=4000)
        yield page
    finally:
        with suppress(Error):
            if page:
                page.close()
            elif target:
                session.send("Target.closeTarget", target)
        with suppress(Error):
            session.detach()


def extension_request(page, message: dict, timeout: float = 1):
    """只从扩展的内部连接页发送请求。"""
    return page.evaluate(
        """([message, timeout, url]) => {
            if (location.href !== url) throw new Error("Unexpected connection page");
            return Promise.race([
                chrome.runtime.sendMessage(message),
                new Promise(resolve => setTimeout(resolve, timeout, null))
            ]);
        }""",
        [message, int(timeout * 1000), connection_url()],
    )


def bind(page, binding: dict, device_key: str) -> None:
    """通过原版扩展的内部页面发起绑定。"""
    origin = binding["browser_origin"]
    message = {"type": "bind_token", "server": origin, "device_key": device_key}
    if origin.startswith("http://"):
        message["http_confirmed_origin"] = origin
    if binding["revision"]:
        message["platform_revision"] = binding["revision"]
    accepted = extension_request(page, message, timeout=5)
    if not accepted or not accepted.get("ok"):
        raise ValueError("binding rejected")


def profile_status(page, timeout: float = 5) -> dict:
    """等待扩展完成本地存储和标签页恢复。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        status = extension_request(page, {"type": "status"}, timeout=0.5)
        if status and status.get("ok"):
            return status
        time.sleep(0.1)
    raise TimeoutError("browser status could not be read")


def matches_binding(status: dict, binding: dict, *, legacy: bool = False) -> bool:
    revision = status.get("platform_revision")
    return (
        status.get("configured")
        and status.get("device_id") == binding["device_id"]
        and status.get("server") == binding["browser_origin"]
        and (revision == binding["revision"] or revision is None and (legacy or not binding["revision"]))
    )


def verify_binding(page, binding: dict, *, timeout: float = 7, connected: bool = False) -> None:
    """等待指定版本落盘。平台代理交接还须确认 WebSocket 与 Server 提交成功。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        status = extension_request(page, {"type": "status"}, timeout=0.5)
        if status and status.get("authorization_error"):
            raise ValueError("binding failed")
        if status and status.get("ok") and not status.get("authorizing"):
            if not matches_binding(status, binding) or status.get("revoked"):
                raise BindingMissing("expected browser binding is missing")
            if not connected:
                return
            if status.get("connected"):
                if not status.get("replacement_pending"):
                    return
                state = resolve_binding(page, "confirm", binding["revision"])
                if state == "active":
                    return
                if state == "invalid":
                    raise BindingMissing("candidate binding is no longer valid")
        time.sleep(0.1)
    raise TimeoutError("browser binding did not complete")


def resolve_binding(page, action: str, revision: int) -> str:
    reply = extension_request(
        page,
        {"type": "platform_binding", "action": action, "revision": revision},
        timeout=12,
    )
    if not reply or not reply.get("ok"):
        raise ValueError("binding resolution failed")
    return reply["state"]


def published_binding(status: dict) -> dict:
    """读取扩展保存的已提交版本。"""
    return {
        "browser_origin": status["server"],
        "device_id": status["device_id"],
        "revision": status.get("platform_revision") or 0,
    }


def _snapshot(binding, running: bool, connected=False, active=False) -> dict:
    revoked = bool(binding and binding.get("revoked"))
    if revoked:
        binding = None
    return {
        **({"revoked": True} if revoked else binding or {}),
        "status": ("running" if running else "bound") if binding else "unbound",
        "running": running,
        "bound": bool(binding),
        "connected": connected,
        "active": connected and active,
    }


def status(context, home: Path) -> dict:
    """读取现有绑定和会话占用，不发起授权或修改本地记录。"""
    with connection_page(context) as page:
        return _read_status(page, home)


def _read_status(page, home: Path) -> dict:
    binding = binding_for(home)
    state = profile_status(page, timeout=1)
    if state.get("replacement_pending"):
        return _snapshot(binding, True)
    if state.get("authorizing"):
        return _snapshot(binding, True, state.get("connected") is True, state.get("active") is True)
    if state.get("revoked"):
        return {**_snapshot(None, True), "revoked": True}
    if not state.get("configured"):
        return _snapshot(None, True)
    current = published_binding(state)
    if binding and matches_binding(state, binding, legacy=True):
        current["revision"] = binding["revision"]
    elif not _replaces_revoked(binding, current):
        _check_binding(binding, current)
    return {
        **_snapshot(current, True, state.get("connected") is True, state.get("active") is True),
        "paused": state.get("paused") is True,
    }


def describe(home: Path, context=None) -> dict:
    """CLI 跟踪扩展中的手动绑定，供下一次启动恢复权限。"""
    if context is None:
        return _snapshot(binding_for(home), False)
    return sync_binding(home, status(context, home))


def sync_connection_page(home: Path, context) -> None:
    """有界面运行时，从用户打开的扩展页回读手动授权，不创建标签页。"""
    for page in context.pages:
        if page.url == connection_url():
            with suppress(Error, TimeoutError, BindingConflict):
                sync_binding(home, _read_status(page, home))
            return


def sync_binding(home: Path, result: dict) -> dict:
    """保存已回读的扩展状态，避免再次打开连接页。"""
    binding = binding_for(home)
    if result["bound"]:
        current = {k: result[k] for k in ("browser_origin", "device_id", "revision")}
        if current != binding and (not current["revision"] or result["connected"]):
            save_binding(home, current)
    elif binding and result.get("revoked"):
        if not binding.get("revoked"):
            save_binding(home, {**binding, "revoked": True})
    elif binding:
        (home / "binding.json").unlink(missing_ok=True)
    return result


def validate_handoff(home: Path, data: dict) -> dict:
    """校验私有平台交接，后续只使用已确认的单一来源。"""
    if not isinstance(data, dict):
        raise ValueError("invalid browser registration")
    origin = valid_origin(data.get("browser_origin"), data.get("http_confirmed_origin") == data.get("browser_origin"))
    device_id, revision = data.get("device_id"), data.get("revision")
    if not isinstance(device_id, str) or not device_id or type(revision) is not int or revision < 1:
        raise ValueError("invalid browser registration")
    binding = {"browser_origin": origin, "device_id": device_id, "revision": revision}
    _check_binding(binding_for(home), binding)
    return binding


def _replaces_revoked(prior: dict | None, binding: dict) -> bool:
    return bool(prior and prior.get("revoked") and not prior["revision"] and not binding["revision"]
                and prior["browser_origin"] == binding["browser_origin"])


def _check_binding(prior: dict | None, binding: dict, *, check_revision=True) -> None:
    if prior and (
        prior["browser_origin"] != binding["browser_origin"]
        or prior["device_id"] != binding["device_id"]
        or (check_revision and prior["revision"] > binding["revision"])
    ):
        raise BindingConflict("binding version or identity changed")


def redeem_binding(binding: dict, token) -> dict:
    """为候选版本兑换设备凭据。"""
    if not isinstance(token, str) or not token:
        raise ValueError("browser ticket required")
    device = device_request(
        binding["browser_origin"], "/api/managed-browsers/redeem",
        body={"device_id": binding["device_id"], "bootstrap_token": token},
    )
    if device["device_id"] != binding["device_id"] or device.get("revision") != binding["revision"]:
        raise ValueError("unexpected browser identity")
    return device


def settle_interrupted_binding(page, home: Path, binding: dict, status: dict, token) -> dict:
    """恢复上一轮交接。即使上一次提交回执丢失，也以 Server 生效版本为准。"""
    candidate_revision = status.get("platform_revision")
    if status.get("replacement_pending"):
        if matches_binding(status, binding) and not status.get("revoked"):
            if resolve_binding(page, "resume", candidate_revision) != "invalid":
                return profile_status(page)
            if not token:
                raise ValueError("candidate could not be verified; a fresh ticket is required")
        if resolve_binding(page, "abort", candidate_revision) == "active":
            save_binding(home, published_binding(status))
            if candidate_revision > binding["revision"]:
                raise BindingConflict("a newer browser binding is already active")
        return profile_status(page)
    if type(candidate_revision) is int and candidate_revision > binding["revision"]:
        if status.get("connected"):
            save_binding(home, published_binding(status))
        raise BindingConflict("a newer browser binding already exists")
    return status


def platform_start(page, home: Path, binding: dict, token, status: dict) -> None:
    """只在候选登记已经生效后更新本机发布版本。"""
    status = settle_interrupted_binding(page, home, binding, status, token)
    prior = binding_for(home)
    matches = matches_binding(status, binding, legacy=prior == binding) and not status.get("revoked")
    if matches and not status.get("replacement_pending") and prior == binding:
        if status.get("platform_revision") is None:
            resolve_binding(page, "resume", binding["revision"])
        return
    if not matches and not token:
        raise BindingMissing("browser registration requires a new ticket")
    key = None if matches else redeem_binding(binding, token)["key"]
    try:
        if key is not None:
            bind(page, binding, key)
        verify_binding(page, binding, timeout=12, connected=True)
    except (Error, OSError, ValueError, KeyError):
        status = profile_status(page)
        if status.get("authorizing"):
            extension_request(page, {"type": "authorize_cancel"}, timeout=3)
        if (
            status.get("replacement_pending")
            and matches_binding(status, binding)
            and resolve_binding(page, "abort", binding["revision"]) == "active"
        ):
            save_binding(home, binding)
            return
        raise
    save_binding(home, binding)


def activate_binding(context, home: Path, binding: dict, *, token=None, key=None) -> dict:
    """在已有上下文执行手动或托管绑定。失败保留宿主窗口。"""
    with connection_page(context) as page:
        current = profile_status(page)
        if current.get("authorizing"):
            raise BindingConflict("profile authorization in progress")
        if current.get("configured"):
            prior = {**published_binding(current), "revoked": current.get("revoked")}
            if not _replaces_revoked(prior, binding):
                # 托管换绑的候选版本由 platform_start 核对，不能覆盖上次未完成的交接。
                _check_binding(prior, binding, check_revision=key is not None)
        if key is not None:
            bind(page, binding, key)
            verify_binding(page, binding)
            save_binding(home, binding)
        else:
            prepared = page.evaluate("async () => (await (await fetch('installation.json')).json()).browser_origin")
            if prepared != binding["browser_origin"]:
                raise BindingConflict("loaded extension belongs to another server")
            platform_start(page, home, binding, token, current)
        return _read_status(page, home)


def activate(context, home: Path, handoff: dict) -> dict:
    """使用宿主交接数据激活已经加载本实例扩展的 Chromium。"""
    binding = validate_handoff(home, handoff)
    settings = json.loads((home / "extension/installation.json").read_text())
    if settings["browser_origin"] != binding["browser_origin"]:
        raise BindingConflict("handoff does not match prepared server")
    return activate_binding(context, home, binding, token=handoff.get("bootstrap_token"))
