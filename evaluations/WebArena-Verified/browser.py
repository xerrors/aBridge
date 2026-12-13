"""Launch an isolated task browser and retain its full HAR."""

import base64
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import time
from urllib.parse import urljoin, urlsplit

from playwright.sync_api import Error as PlaywrightError, sync_playwright


LOGIN_HEADERS = {
    "shopping": "X-M2-Customer-Auto-Login",
    "shopping_admin": "X-M2-Admin-Auto-Login",
    "reddit": "X-Postmill-Auto-Login",
}


def origin(url):
    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username is not None:
        raise ValueError("Browser configuration requires an HTTP(S) URL without user information")
    hostname = f"[{parsed.hostname}]" if ":" in parsed.hostname else parsed.hostname
    standard_port = 80 if parsed.scheme == "http" else 443
    port = "" if parsed.port in (None, standard_port) else f":{parsed.port}"
    return f"{parsed.scheme}://{hostname}{port}"


def prepare_extension(source, destination, server_url):
    shutil.copytree(source, destination)
    manifest_path = destination / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    key = base64.b64decode(manifest["key"], validate=True)
    extension_id = sha256(key).hexdigest()[:32].translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))
    # The disposable profile only grants the same Server origin used for binding.
    manifest["host_permissions"] = [origin(server_url) + "/*"]
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    return extension_id


def bind_browser(context, extension_id, slot, key):
    popup = context.new_page()
    try:
        popup.goto(f"chrome-extension://{extension_id}/popup.html", timeout=10000)
        popup.wait_for_function("Boolean(globalThis.chrome?.runtime?.id)", timeout=10000)
        try:
            bound = popup.evaluate(
                """({server, key}) => Promise.race([
                  chrome.runtime.sendMessage({type: "bind_token", server, device_key: key}),
                  new Promise(resolve => setTimeout(() => resolve(null), 15000))
                ])""",
                {"server": slot["server_url"], "key": key},
            )
        except PlaywrightError:
            raise RuntimeError("Browser extension binding did not complete") from None
        if not bound or bound.get("ok") is not True:
            raise RuntimeError("Browser extension rejected the configured device binding")

        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            status = popup.evaluate("chrome.runtime.sendMessage({type: 'status'})")
            if status and status.get("connected") is True:
                if status.get("device_id") != slot["device_id"]:
                    raise RuntimeError("The browser connected under an unexpected device ID")
                return
            popup.wait_for_timeout(100)
        raise RuntimeError("The browser did not connect to its aBridge Server")
    finally:
        popup.close()


def header_login(context, site, base_url, username, password):
    header = LOGIN_HEADERS.get(site)
    if not header:
        raise ValueError(f"Header login is unavailable for WebArena site {site}")
    allowed_origin = origin(base_url)
    url = base_url
    # BrowserContext.request shares the browser's cookies. Keep each redirect on
    # the configured site before sending the login header again.
    for _ in range(6):
        try:
            response = context.request.get(
                url,
                headers={header: f"{username}:{password}"},
                max_redirects=0,
                timeout=60000,
            )
        except PlaywrightError:
            raise RuntimeError(f"Header login for {site} did not complete") from None
        try:
            if response.status in (301, 302, 303, 307, 308):
                location = response.headers.get("location")
                target = urljoin(url, location) if location else ""
                if not target or origin(target) != allowed_origin:
                    raise RuntimeError(f"Header login for {site} left its configured origin")
                url = target
                continue
            if not response.ok:
                raise RuntimeError(f"Header login for {site} returned HTTP {response.status}")
            return
        finally:
            response.dispose()
    raise RuntimeError(f"Header login for {site} exceeded the redirect limit")


def ui_login(context, site, base_url, username, password):
    if site != "gitlab":
        raise ValueError(f"UI login is unavailable for WebArena site {site}")
    page = context.new_page()
    try:
        page.goto(f"{base_url.rstrip('/')}/users/sign_in", wait_until="domcontentloaded")
        if origin(page.url) != origin(base_url):
            raise RuntimeError(f"UI login for {site} left its configured origin")
        page.locator('input[autocomplete="username"], input[name="user[login]"]').first.fill(username)
        password_field = page.locator('input[type="password"]').first
        password_field.fill(password)
        password_field.press("Enter")
        page.wait_for_function(
            "async expected => location.origin === expected && (await fetch('/api/v4/user')).ok",
            arg=origin(base_url),
            polling=500,
            timeout=60000,
        )
    except PlaywrightError:
        raise RuntimeError(f"UI login for WebArena site {site} did not complete") from None
    finally:
        page.close()


def login_required_sites(context, config, required_sites):
    for site in dict.fromkeys(required_sites):
        environment = config.get_environment(site)
        if environment is None or not environment.active_url:
            raise ValueError(f"No active WebArena environment configured for {site}")
        if not environment.use_header_login and not environment.credentials:
            continue
        credentials = environment.credentials or {}
        username = credentials.get("username")
        password = credentials.get("password")
        if not username or not password:
            raise ValueError(f"WebArena site {site} requires username and password in the local config")
        login = header_login if environment.use_header_login else ui_login
        login(context, site.value, environment.active_url, username, password)


@contextmanager
def trial_browser(slot, environment_config, artifact_dir, required_sites):
    """Yield the CDP endpoint for Playwright MCP, or None for the bound extension."""
    artifact_dir = Path(artifact_dir)
    artifact_dir.mkdir(parents=True, exist_ok=True)
    target_har = artifact_dir / "network.har"
    if target_har.exists():
        raise ValueError("This attempt already has a network.har")
    with TemporaryDirectory(prefix=".browser-", dir=artifact_dir) as temp, sync_playwright() as playwright:
        work = Path(temp).resolve()
        profile = work / "profile"
        flags = ["--disable-background-networking", "--disable-component-update"]
        if slot["backend"] == "abridge":
            extension = work / "extension"
            extension_id = prepare_extension(Path(slot["extension"]), extension, slot["server_url"])
            flags.extend([f"--disable-extensions-except={extension}", f"--load-extension={extension}"])
        else:
            flags.append("--remote-debugging-port=0")
        context = playwright.chromium.launch_persistent_context(
            profile,
            executable_path=slot["chrome"],
            headless=True,
            viewport={"width": 1280, "height": 800},
            args=flags,
            timeout=30000,
        )
        scratch_har = work / "network.har"
        recording = False
        try:
            endpoint = None
            if slot["backend"] == "abridge":
                bind_browser(context, extension_id, slot, os.environ[slot["device_key_env"]])
            else:
                port = int((profile / "DevToolsActivePort").read_text().splitlines()[0])
                endpoint = f"http://127.0.0.1:{port}"
            login_required_sites(context, environment_config, required_sites)
            # Start recording after login and binding so setup traffic is outside
            # the task trace. This mode records requests instead of replaying them.
            context.route_from_har(scratch_har, update=True, update_content="embed", update_mode="full")
            recording = True
            yield endpoint
        finally:
            context.close()
            if recording:
                scratch_har.chmod(0o600)
                scratch_har.replace(target_har)
