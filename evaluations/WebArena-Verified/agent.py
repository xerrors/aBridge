"""Run one Responses episode with aBridge or Playwright MCP."""

from contextlib import ExitStack
from datetime import timedelta
import json
import os
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener


TOOLS = frozenset(
    (
        "browser_open", "browser_observe", "browser_act", "browser_read",
        "browser_wait", "browser_state", "browser_exec", "operation_status", "operation_cancel",
    )
)
TOOL_HINTS = {
    "browser_act": " For select, pass native option values. A visible label can differ from its value.",
    "browser_exec": " sdk.keep returns a handle. Use handle.slice(start,end).rows for indexed entries, or store a plain array for concat.",
}
LOST_SESSION = {"session_expired", "session_connection_lost", "session_connection_replaced",
                "session_server_restarted", "connection_lost", "device_offline"}
UNCERTAIN = ("The action may already have succeeded. Verify with a read-only check. "
             "A missing item in a partial list does not prove failure. Do not repeat a write "
             "through another tool or script while its outcome is unknown.")
MAX_MODEL_CALLS = 50
MAX_TOOL_CALLS = 80
TIMEOUT_SECONDS = 1200
MAX_CONTEXT_IMAGE_BYTES = 12 * 1024 * 1024


class AgentError(Exception):
    """A classified failure that can be recorded without credentials or raw replies."""

    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code


class _NoRedirect(HTTPRedirectHandler):
    # Authorization belongs to the configured endpoint.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise AgentError("timeout", "Episode deadline elapsed")
    return remaining


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _events(response, deadline):
    data = []
    for raw in response:
        _remaining(deadline)
        line = raw.rstrip(b"\r\n")
        if line.startswith(b"data:"):
            data.append(line[5:].lstrip(b" "))
        elif not line and data:
            event = b"\n".join(data)
            data.clear()
            if event != b"[DONE]":
                yield json.loads(event)
    if data and data != [b"[DONE]"]:
        yield json.loads(b"\n".join(data))


def _post(url, headers, payload, deadline, error_code, *, responses=False):
    request = Request(url, data=_json(payload).encode(), headers=headers, method="POST")
    opener = build_opener(_NoRedirect())
    try:
        with opener.open(request, timeout=_remaining(deadline)) as response:
            session = response.headers.get("Mcp-Session-Id")
            if response.headers.get_content_type() == "text/event-stream":
                for event in _events(response, deadline):
                    if responses:
                        if event.get("type") in {
                            "response.completed", "response.incomplete", "response.failed",
                        }:
                            return event.get("response"), session
                        if event.get("type") == "error":
                            raise AgentError(error_code, "Responses stream returned an error")
                    elif event.get("id") == payload.get("id"):
                        return event, session
                raise AgentError(error_code, "Event stream ended before the response")
            raw = response.read()
            _remaining(deadline)
            return json.loads(raw) if raw else None, session
    except HTTPError as error:
        error.close()
        raise AgentError(error_code, f"HTTP {error.code}") from None
    except (URLError, TimeoutError, OSError, ValueError) as error:
        _remaining(deadline)
        raise AgentError(error_code, type(error).__name__) from None


class PlaywrightMcp:
    """Attach the pinned MCP server to this episode's logged-in Chrome profile."""

    def __init__(self, cli, endpoint, artifacts, deadline):
        self.cli = cli
        self.endpoint = endpoint
        self.artifacts = artifacts
        self.deadline = deadline
        self.stack = ExitStack()

    def open(self):
        from anyio.from_thread import start_blocking_portal
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        server = StdioServerParameters(
            command="node", args=[str(self.cli), "--cdp-endpoint", self.endpoint],
            cwd=str(self.artifacts.resolve()),
        )
        # Playwright's synchronous API owns an event loop in the episode thread.
        self.portal = self.stack.enter_context(start_blocking_portal())
        streams = self.stack.enter_context(self.portal.wrap_async_context_manager(stdio_client(server)))
        session = ClientSession(*streams, read_timeout_seconds=timedelta(seconds=180))
        self.session = self.stack.enter_context(self.portal.wrap_async_context_manager(session))
        self.portal.call(self.session.initialize)

    def tools(self):
        listed = self.portal.call(self.session.list_tools)
        # Exclude server-side code execution, as in the benchmark.
        self.allowed = {t.name for t in listed.tools if t.name != "browser_run_code_unsafe"}
        if listed.nextCursor or "browser_navigate" not in self.allowed:
            raise AgentError("mcp_error", "Incomplete Playwright MCP tool list")
        return [
            {"type": "function", "name": t.name, "description": t.description or "", "parameters": t.inputSchema}
            for t in listed.tools if t.name in self.allowed
        ]

    def call(self, name, args):
        if name not in self.allowed:
            raise AgentError("invalid_tool_call", "Tool unavailable in this episode")
        timeout = timedelta(seconds=min(180, _remaining(self.deadline)))
        reply = self.portal.call(self.session.call_tool, name, args, timeout)
        return reply.model_dump(mode="json", by_alias=True, exclude_none=True)

    def close(self):
        self.stack.close()


class _Mcp:
    def __init__(self, url, key, deadline, device_id):
        self.device_id = device_id
        self.session_id = None
        self.operations = set()
        self.url = url
        self.deadline = deadline
        self.request_id = 0
        self.headers = {
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }

    def request(self, method, params=None, *, notification=False):
        self.request_id += 1
        message = {"jsonrpc": "2.0", "method": method}
        if not notification:
            message["id"] = self.request_id
        if params is not None:
            message["params"] = params
        reply, session = _post(self.url, self.headers, message, self.deadline, "mcp_error")
        if session:
            self.headers["Mcp-Session-Id"] = session
        if notification:
            return None
        if not isinstance(reply, dict) or reply.get("id") != self.request_id or "result" not in reply:
            raise AgentError("mcp_error", "MCP returned an invalid reply or RPC error")
        return reply["result"]

    def tools(self):
        initialized = self.request("initialize", {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "abridge-webarena-verified", "version": "1.0.0"},
        })
        if not isinstance(initialized, dict) or not isinstance(initialized.get("protocolVersion"), str):
            raise AgentError("mcp_error", "MCP negotiation did not return a protocol version")
        self.headers["MCP-Protocol-Version"] = initialized["protocolVersion"]
        self.request("notifications/initialized", notification=True)
        tools = []
        params = None
        cursors = set()
        while True:
            page = self.request("tools/list", params)
            if not isinstance(page, dict) or not isinstance(page.get("tools"), list):
                raise AgentError("mcp_error", "Invalid MCP tools list")
            for tool in page["tools"]:
                if tool["name"] in TOOLS:
                    schema = tool["inputSchema"]
                    if tool["name"].startswith("browser_"):
                        schema["properties"].pop("session_id", None)
                        schema["required"] = [k for k in schema.get("required", []) if k != "session_id"]
                    tools.append({
                        "type": "function",
                        "name": tool["name"],
                        "description": tool.get("description", "") + TOOL_HINTS.get(tool["name"], ""),
                        "parameters": schema,
                    })
            cursor = page.get("nextCursor")
            if not cursor:
                break
            if cursor in cursors:
                raise AgentError("mcp_error", "MCP tools list repeated its cursor")
            cursors.add(cursor)
            params = {"cursor": cursor}
        if len(tools) != len(TOOLS) or {tool["name"] for tool in tools} != TOOLS:
            raise AgentError("mcp_error", "MCP did not expose the benchmark's nine tools")
        return tools

    def _invoke(self, name, args):
        reply = self.request("tools/call", {"name": name, "arguments": args})
        if not isinstance(reply, dict) or not isinstance(reply.get("content"), list):
            raise AgentError("mcp_error", "MCP tool returned an invalid content list")
        return reply

    def open(self):
        if self.session_id:
            return
        reply = self._invoke("session_open", {"device_id": self.device_id, "capabilities": ["browser"]})
        session = _receipt(reply)
        if (reply.get("isError") or not session.get("id") or session.get("device_id") != self.device_id
                or session.get("capabilities") != ["browser"] or session.get("status") != "active"):
            raise AgentError("mcp_error", "Cannot open the assigned browser session")
        self.session_id = session["id"]

    def close(self):
        if not self.session_id:
            return
        # Cleanup has its own short deadline even if the episode timed out.
        deadline = self.deadline
        try:
            self.deadline = time.monotonic() + 15
            reply = self._invoke("session_close", {"session_id": self.session_id})
            data = _receipt(reply)
            if data.get("status") != "stopped" and data.get("error", {}).get("code") not in LOST_SESSION:
                raise AgentError("mcp_error", "Browser session cleanup failed")
            self.session_id = None
        finally:
            self.deadline = deadline

    def call(self, name, args):
        if name not in TOOLS or "session_id" in args or "device_id" in args:
            raise AgentError("invalid_tool_call", "Only the assigned browser is available")
        if name.startswith("operation_") and (
            not isinstance(args.get("operation_id"), str) or args["operation_id"] not in self.operations
        ):
            raise AgentError("invalid_tool_call", "Use an operation_id from this episode")
        if name.startswith("browser_"):
            self.open()
            args = {**args, "session_id": self.session_id}
        reply = self._invoke(name, args)
        try:
            data = _receipt(reply)
        except AgentError:
            if reply.get("isError"):
                return reply
            raise
        if data.get("operation_id"):
            self.operations.add(data["operation_id"])
        data.pop("session", None)
        data.pop("session_id", None)
        error = data.get("error") or {}
        error.pop("session", None)
        error.pop("session_id", None)
        if data.get("status") == "outcome_unknown":
            error["hint"] = UNCERTAIN
            data["error"] = error
            if name in {"browser_act", "browser_exec"} and error.get("code") == "result_timeout":
                # Inspect the current page once. A URL alone cannot confirm a write.
                try:
                    state = _receipt(self._invoke("browser_state", {"session_id": self.session_id}))
                    if state.get("status") == "executed":
                        page = state["result"]
                        error["page"] = {k: page[k] for k in ("url", "title", "navigation_state") if k in page}
                except AgentError:
                    pass  # Preserve the original receipt even if the read fails.
        if name.startswith("browser_") and error.get("code") in LOST_SESSION:
            # Report the original error; never dispatch the failed operation twice.
            self.close()
            error["recovery"] = ("The next browser call will reconnect. Previous refs and script state are gone. "
                                 "Use browser_open to verify the page. " + UNCERTAIN)
        reply["content"][0]["text"] = _json(data)
        return reply


def _receipt(reply):
    try:
        value = json.loads(reply["content"][0]["text"])
    except (IndexError, KeyError, TypeError, ValueError):
        value = None
    if not isinstance(value, dict):
        raise AgentError("mcp_error", "Invalid aBridge receipt")
    return value


def budget_note(remaining):
    if remaining == 1:
        return "Final turn. No tools are available. Give your final answer now in the requested format using the evidence collected."
    if remaining <= 5:
        return f"{remaining} model calls left including this one. The final call is for the answer only. Finish now if you have enough evidence."
    return ""


def _tool_output(result):
    parts = []
    has_images = False
    for block in result["content"]:
        if block.get("type") == "text" and isinstance(block.get("text"), str):
            parts.append({"type": "input_text", "text": block["text"]})
        elif block.get("type") == "image" and isinstance(block.get("data"), str):
            mime = block.get("mimeType", "image/png")
            parts.append({"type": "input_image", "image_url": f"data:{mime};base64,{block['data']}"})
            has_images = True
    if has_images:
        return parts
    return "\n".join(part["text"] for part in parts)


def _context(history):
    budget = MAX_CONTEXT_IMAGE_BYTES
    keep_newest = True
    context = []
    for item in reversed(history):
        if item.get("type") != "function_call_output" or not isinstance(item["output"], list):
            context.append(item)
            continue
        parts = []
        for part in reversed(item["output"]):
            if part["type"] == "input_image":
                size = len(part["image_url"].partition(",")[2])
                if not keep_newest and size > budget:
                    parts.append({"type": "input_text", "text": "[Earlier screenshot omitted from context]"})
                    continue
                keep_newest = False
                budget -= size
            parts.append(part)
        context.append({**item, "output": list(reversed(parts))})
    return list(reversed(context))


def _write_private(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
        stream.write(text)


def run_agent(intent, prompt, model_config, slot, artifacts, cdp_endpoint=None):
    """Return call counts and keep prompts, requests and answers in private artifacts."""
    artifacts = Path(artifacts)
    artifacts.mkdir(mode=0o700, parents=True, exist_ok=True)
    started = time.monotonic()
    deadline = started + TIMEOUT_SECONDS
    result = {
        "model_calls": 0,
        "tool_calls": 0,
        "tool_errors": 0,
        "input_tokens": 0,
        "cache_read_tokens": 0,
        "output_tokens": 0,
    }
    history = [
        {"role": "developer", "content": prompt},
        {"role": "user", "content": [{"type": "input_text", "text": intent}]},
    ]
    final = ""
    trace_path = artifacts / "trajectory.jsonl"
    fd = os.open(trace_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as trace:
        def record(event, **fields):
            trace.write(_json({"type": event, **fields}) + "\n")
            trace.flush()

        mcp = None
        try:
            key = os.environ.get(model_config["apiKeyEnv"])
            if not key or model_config.get("api", "openai-responses") != "openai-responses":
                raise AgentError("model_config", "Configure a Responses endpoint and model API key")
            url = model_config["baseUrl"].rstrip("/") + "/responses"
            headers = {
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream, application/json",
            }
            if cdp_endpoint:
                mcp = PlaywrightMcp(slot["playwright_mcp"], cdp_endpoint, artifacts, deadline)
                mcp.open()
                tools = mcp.tools()
            else:
                mcp = _Mcp(slot["server_url"].rstrip("/") + "/mcp", os.environ[slot["agent_key_env"]],
                           deadline, slot["device_id"])
                tools = mcp.tools()
                mcp.open()
            while True:
                _remaining(deadline)
                if result["model_calls"] >= MAX_MODEL_CALLS:
                    raise AgentError("max_model_calls", "Model call budget reached")
                remaining = MAX_MODEL_CALLS - result["model_calls"]
                if result["tool_calls"] >= MAX_TOOL_CALLS:
                    remaining = 1
                note = budget_note(remaining)
                context = _context(history)
                if note:
                    context.append({"role": "developer", "content": note})
                payload = {
                    "model": model_config["id"],
                    "input": context,
                    "stream": True,
                    "store": False,
                    "max_output_tokens": model_config.get("maxTokens", 32768),
                    "temperature": model_config.get("temperature", 0),
                    "tools": tools if remaining > 1 else [],
                    "reasoning": {"effort": model_config.get("thinkingLevel", "high"), "summary": "auto"},
                    "include": ["reasoning.encrypted_content"],
                }
                result["model_calls"] += 1
                record("model_request", payload=payload)
                response, _ = _post(url, headers, payload, deadline, "model_error", responses=True)
                if not isinstance(response, dict) or response.get("status") == "failed":
                    raise AgentError("model_error", "Responses API did not return a usable response")
                output = response.get("output")
                if not isinstance(output, list):
                    raise AgentError("model_error", "Responses API did not return output items")
                record("model_response", response=response)
                usage = response.get("usage") or {}
                cached = (usage.get("input_tokens_details") or {}).get("cached_tokens") or 0
                result["cache_read_tokens"] += cached
                result["input_tokens"] += (usage.get("input_tokens") or 0) - cached
                result["output_tokens"] += usage.get("output_tokens") or 0
                final = "\n".join(
                    content["text"]
                    for item in output if item.get("type") == "message"
                    for content in item.get("content", []) if content.get("type") == "output_text"
                )
                calls = [item for item in output if item.get("type") == "function_call"]
                if response.get("status") == "incomplete":
                    raise AgentError("max_output_tokens", "Model output stopped at its token limit")
                if not calls:
                    result["termination"] = "agent_finished"
                    break
                if remaining == 1:
                    raise AgentError("max_model_calls", "Unexpected tool request on the answer-only turn")
                history.extend(
                    {key: value for key, value in item.items() if key != "id"}
                    if item.get("type") == "function_call" else item
                    for item in output
                    if item.get("type") in {"reasoning", "message", "function_call"}
                )
                for item in calls:
                    if result["tool_calls"] >= MAX_TOOL_CALLS:
                        history.append({"type": "function_call_output", "call_id": item["call_id"],
                                        "output": "Tool budget exhausted. Action not executed."})
                        continue
                    _remaining(deadline)
                    name, call_id = item["name"], item["call_id"]
                    result["tool_calls"] += 1
                    record("tool_call_start", tool=name, call_id=call_id, arguments=item["arguments"])
                    try:
                        args = json.loads(item["arguments"])
                        if not isinstance(args, dict):
                            raise ValueError("Tool arguments must be an object")
                        receipt = mcp.call(name, args)
                    except ValueError:
                        receipt = {"isError": True, "content": [
                            {"type": "text", "text": "Tool arguments must be a JSON object"},
                        ]}
                    except AgentError as error:
                        if error.code != "invalid_tool_call":
                            raise
                        receipt = {"isError": True, "content": [{"type": "text", "text": str(error)}]}
                    result["tool_errors"] += bool(receipt.get("isError"))
                    record("tool_call_end", tool=name, call_id=call_id, receipt=receipt)
                    history.append({"type": "function_call_output", "call_id": call_id, "output": _tool_output(receipt)})
        except AgentError as error:
            if error.code not in {"max_model_calls", "max_tool_calls", "max_output_tokens", "timeout"}:
                record("run_error", code=error.code, detail=str(error))
                raise
            result["termination"] = error.code
            result["termination_detail"] = str(error)
        finally:
            if mcp:
                try:
                    mcp.close()
                except AgentError as error:
                    record("cleanup_error", code=error.code)
                    result["cleanup_error"] = error.code
        result["duration_seconds"] = round(time.monotonic() - started, 3)
        # WebArena's scorer accepts raw text from this conventionally named path.
        response_path = artifacts / "agent_response.json"
        _write_private(response_path, final)
        record("run_end", result=result)
    return result
