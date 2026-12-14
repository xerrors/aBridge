"""由 identity.test.ts 提供临时 Server 和一次性登记信息。"""

import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.error import HTTPError

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(sys.argv[1]).resolve().parent))
import abridge_browser as bridge

assert bridge.adapter_api == 1
handoff = json.load(sys.stdin)
with TemporaryDirectory() as directory, sync_playwright() as playwright:
    home = Path(directory)
    extension = bridge.prepare(home, handoff["browser_origin"], foreground_tabs=True)
    context = playwright.chromium.launch_persistent_context(
        home / "profile", channel="chromium", chromium_sandbox=True,
        args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
    )
    try:
        page = context.pages[0]
        page.set_content("<title>Host window</title>")
        try:
            bridge.activate(context, home, {**handoff, "bootstrap_token": "x" * len(handoff["bootstrap_token"])})
        except HTTPError as error:
            assert error.code == 400
        else:
            raise AssertionError("invalid ticket accepted")
        assert page.title() == "Host window"
        assert not bridge.status(context, home)["bound"]
        assert not (home / "binding.json").exists()

        try:
            bridge.activate(context, home, {k: v for k, v in handoff.items() if k != "bootstrap_token"})
        except bridge.BindingMissing:
            pass
        else:
            raise AssertionError("missing registration not reported")
        state = bridge.activate(context, home, handoff)
        assert state["device_id"] == handoff["device_id"] and state["connected"]
        assert not state["active"]
        try:
            bridge.activate(context, home, {**handoff, "device_id": "different-device"})
        except bridge.BindingConflict:
            pass
        else:
            raise AssertionError("conflicting handoff accepted")
        assert bridge.status(context, home) == state
        assert context.pages == [page] and page.evaluate("document.visibilityState") == "visible"
    finally:
        context.close()
