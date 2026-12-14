"""Exercise the packaged launcher without a browser or network."""
import errno
from io import BytesIO
import json
import runpy
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from types import ModuleType, SimpleNamespace
from unittest.mock import Mock, patch

api = ModuleType("playwright.sync_api")
api.Error = RuntimeError
api.sync_playwright = nullcontext
sys.modules["playwright"] = ModuleType("playwright")
sys.modules["playwright.sync_api"] = api
cli = runpy.run_path(sys.argv.pop())["main"].__globals__
adapter = cli["adapter"]
remote = cli["abridge_connect"]


class BrowserConnect(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.path = self.home / "connect.json"
        self.data = dict(browser_origin="https://fixture.invalid", profile_dir=str(self.home / "profile"),
                         id="a" * 32, expires_at=1234, code_verifier="private")
        adapter.save_private(self.path, self.data)

    def connect(self, running=False, cancel=False):
        return remote.connect(self.home, self.data["browser_origin"], self.data["profile_dir"], cancel,
                              lambda: adapter._snapshot(adapter.binding_for(self.home), running), nullcontext)

    def test_offline(self):
        with patch.object(adapter, "status", return_value=adapter._snapshot(None, True)), \
             patch("socket.create_connection", side_effect=OSError(errno.ENETUNREACH, "unreachable")):
            self.assertEqual(self.connect()["status"], "offline")
        self.assertEqual(json.loads(self.path.read_text()), self.data)
        with patch.object(adapter, "status", return_value=adapter._snapshot(None, True)), \
             patch.object(adapter, "request_json", side_effect=[{"status": "pending_approval"}, {"ok": True}]):
            self.assertEqual(self.connect(), remote.approval(self.data))
            self.assertEqual(self.connect(cancel=True)["status"], "cancelled")

    def test_lost_response(self):
        self.data["browser_origin"] = "http://localhost"
        with patch("socket.create_connection") as connection, \
             patch("http.client.HTTPConnection.getresponse", side_effect=TimeoutError()):
            self.assertEqual(remote.resume(self.path, self.data, None, False)["status"], "outcome_unknown")
        self.assertIn(b"code_verifier", connection.return_value.sendall.call_args.args[0])
        other = dict(browser_origin=self.data["browser_origin"], revision=0, device_id="B")
        adapter.save_binding(self.home, other)
        with patch.object(adapter, "status", return_value=adapter._snapshot(other, True)):
            for running in (True, False):
                self.assertEqual(self.connect(running)["status"], "outcome_unknown")
                self.assertTrue(self.path.exists())

    def test_recover_only_issued_device(self):
        approved = dict(status="approved", device_id="A", key="private", capabilities=["browser"], kind="browser")
        with patch.object(adapter, "request_json", return_value=approved), \
             patch.object(adapter, "activate_binding", side_effect=TimeoutError()), \
             patch.object(adapter, "status", return_value=adapter._snapshot(None, True)):
            self.assertEqual(remote.resume(self.path, self.data, None, False)["status"], "outcome_unknown")
        self.assertNotIn("key", json.loads(self.path.read_text()))
        for device in ("B", "A"):
            adapter.save_binding(self.home, dict(browser_origin=self.data["browser_origin"], revision=0, device_id=device))
            result = self.connect(True)
            self.assertEqual(result["status"], "outcome_unknown" if device == "B" else "offline")
            self.assertEqual(self.path.exists(), device == "B")

    def test_options(self):
        options = cli["launch_options"](self.home, None)
        for bad in ({"headed": 1}, {"profile_dir": None}, {"extra": 1}, {"executable_path": "relative"}):
            with self.assertRaises(ValueError):
                cli["validate_options"]({**options, **bad})

    def test_ipc_rejects_invalid_options(self):
        options = cli["launch_options"](self.home, None)
        handoff = dict(browser_origin=self.data["browser_origin"], device_id="A", revision=1)
        with patch.dict(cli, open_browser=Mock(side_effect=ValueError("launch"))), \
             ThreadPoolExecutor(max_workers=1) as pool:
            server = pool.submit(cli["serve"], self.home, None)
            try:
                for _ in range(100):
                    if (self.home / "control.sock").exists():
                        break
                    time.sleep(0.01)
                self.assertTrue((self.home / "control.sock").exists())
                stream = BytesIO(json.dumps(handoff).encode())
                with patch.object(sys, "stdin", SimpleNamespace(buffer=stream)):
                    result = cli["request_service"](self.home, "start", {**options, "headed": 1})
                self.assertEqual(result["status"], "failed")
                cli["open_browser"].assert_not_called()
            finally:
                cli["request_service"](self.home, "stop", None)
                server.result()

    def test_unbound_run(self):
        options = cli["launch_options"](self.home, None)
        with patch.dict(cli, open_browser=Mock(side_effect=RuntimeError("launch"))):
            with self.assertRaises(adapter.BindingMissing):
                cli["serve"](self.home, options)
            with self.assertRaisesRegex(RuntimeError, "launch"):
                cli["serve"](self.home, {**options, "headed": True})


unittest.main()
