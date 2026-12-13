"""Offline checks for the WebArena-Verified runner. No Chrome, service or model required."""

import json
import os
import tempfile
import time
import unittest
from unittest.mock import Mock, call, patch

import agent
from run import metrics, slot_environment


class EnvironmentTests(unittest.TestCase):
    def test_admin_placeholder_includes_the_dashboard_path(self):
        template = {"environments": {"__SHOPPING_ADMIN__": {}, "__SHOPPING__": {}}}
        slot = {"site_options": {"shopping_admin": {"port": 7780}, "shopping": {"port": 7770}}}
        env = slot_environment(template, slot)["environments"]
        self.assertEqual(env["__SHOPPING_ADMIN__"]["urls"], ["http://127.0.0.1:7780/admin"])
        self.assertEqual(env["__SHOPPING__"]["urls"], ["http://127.0.0.1:7770"])


def receipt(**data):
    return {"content": [{"type": "text", "text": json.dumps(data)}]}


def opened(name):
    return receipt(id=name, device_id="slot", capabilities=["browser"], status="active")


class SessionTests(unittest.TestCase):
    def setUp(self):
        self.client = agent._Mcp("http://example.invalid", "test", time.monotonic() + 60, "slot")
        self.invoke = self.client._invoke = Mock()

    def test_only_episode_operations_and_no_device_override(self):
        self.invoke.side_effect = [
            opened("s"), receipt(status="pending", operation_id="op", session={"id": "s"}),
            receipt(status="executed", operation_id="op"),
        ]
        result = self.client.call("browser_open", {"url": "about:blank"})
        self.assertNotIn("session", agent._receipt(result))
        self.client.call("operation_status", {"operation_id": "op"})
        self.invoke.assert_called_with("operation_status", {"operation_id": "op"})
        for name, args in [
            ("session_close", {}), ("browser_state", {"session_id": "s"}),
            ("browser_open", {"device_id": "other"}), ("operation_cancel", {"operation_id": "foreign"}),
            ("operation_status", {"operation_id": []}),
        ]:
            with self.assertRaises(agent.AgentError):
                self.client.call(name, args)
        self.assertEqual(self.invoke.call_count, 3)

    def test_unknown_write_only_checks_page(self):
        self.invoke.side_effect = [
            opened("s"), receipt(status="outcome_unknown", error={"code": "result_timeout"}),
            receipt(status="executed", result={"url": "about:blank", "title": "Received"}),
        ]
        result = agent._receipt(self.client.call("browser_act", {"steps": []}))
        self.assertEqual(result["status"], "outcome_unknown")
        self.assertEqual(result["error"]["page"]["title"], "Received")
        self.assertEqual([c.args[0] for c in self.invoke.call_args_list],
                         ["session_open", "browser_act", "browser_state"])

    def test_disconnect_is_reported_and_reconnect_waits_for_next_call(self):
        lost = receipt(error={"code": "session_connection_lost"})
        self.invoke.side_effect = [opened("s"), lost, lost, opened("new"), receipt(status="executed")]
        result = agent._receipt(self.client.call("browser_exec", {"script": "return 1"}))
        self.assertIn("recovery", result["error"])
        self.assertIsNone(self.client.session_id)
        self.client.call("browser_state", {})
        self.assertEqual(self.invoke.call_args_list[1:], [
            call("browser_exec", {"script": "return 1", "session_id": "s"}),
            call("session_close", {"session_id": "s"}),
            call("session_open", {"device_id": "slot", "capabilities": ["browser"]}),
            call("browser_state", {"session_id": "new"}),
        ])

    def test_model_failure_still_closes_session(self):
        with patch.object(agent._Mcp, "tools", return_value=[]), \
             patch.object(agent._Mcp, "_invoke", self.invoke), \
             patch.object(agent, "_post", side_effect=agent.AgentError("model_error", "offline")):
            self.invoke.side_effect = [opened("s"), receipt(status="stopped")]
            with self.assertRaisesRegex(agent.AgentError, "offline"):
                self.run_episode()
            self.invoke.assert_called_with("session_close", {"session_id": "s"})

    def run_episode(self):
        config = {"id": "test", "baseUrl": "http://example.invalid", "apiKeyEnv": "TEST_MODEL_KEY"}
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"TEST_MODEL_KEY": "test"}):
            slot = {"server_url": "http://example.invalid", "agent_key_env": "TEST_MODEL_KEY", "device_id": "slot"}
            return agent.run_agent("task", "instructions", config, slot, folder)

    @patch.object(agent, "MAX_MODEL_CALLS", 2)
    def test_last_call_has_no_tools(self):
        schema = {"properties": {"session_id": {}, "url": {}}, "required": ["session_id", "url"]}
        tools = [{"name": t, "inputSchema": json.loads(json.dumps(schema))}
                 for t in [*agent.TOOLS, "session_open", "devices_list"]]
        action = {"type": "function_call", "name": "browser_state", "arguments": "{}", "call_id": "c"}
        replies = [{"protocolVersion": "test"}, None, {"tools": tools},
                   opened("s"), receipt(status="executed"), receipt(status="stopped")]
        usage = {"input_tokens": 100, "input_tokens_details": {"cached_tokens": 80}, "output_tokens": 5}
        responses = [({"output": [action], "usage": usage}, None), ({"output": [], "usage": usage}, None)]
        with patch.object(agent._Mcp, "request", side_effect=replies) as rpc, \
             patch.object(agent, "_post", side_effect=responses) as model:
            stats = self.run_episode()
        first, last = (c.args[2] for c in model.call_args_list)
        self.assertEqual({t["name"] for t in first["tools"]}, agent.TOOLS)
        for t in first["tools"]:
            if t["name"].startswith("browser_"):
                self.assertNotIn("session_id", json.dumps(t["parameters"]))
        self.assertEqual(last["tools"], [])
        self.assertEqual(stats["termination"], "agent_finished")
        self.assertEqual((stats["model_calls"], stats["tool_calls"]), (2, 1))
        totals = metrics([dict(stats, score=0, elapsed_seconds=1), {"status": "infrastructure_error"}])
        self.assertEqual((totals["total_tokens"], totals["input_tokens"], totals["cache_read_tokens"]), (210, 40, 160))
        self.assertEqual(rpc.call_args_list[-1].args[1]["name"], "session_close")
