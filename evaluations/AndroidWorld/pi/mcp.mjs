const allowed = ["computer_observe", "computer_act"];

export async function episodeTools({ url, token, sessionId, signal, onBudgetExceeded }) {
  let nextId = 0;
  let mcpSessionId;
  let protocolVersion = "2025-03-26";
  const rpc = async (method, params, { notification = false, toolSignal } = {}) => {
    const id = ++nextId;
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": protocolVersion,
        ...(mcpSessionId ? { "mcp-session-id": mcpSessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(!notification ? { id } : {}), method, params }),
      signal: toolSignal ? AbortSignal.any([signal, toolSignal]) : signal,
    });
    if (response.status === 429) onBudgetExceeded();
    if (!response.ok) throw Error(`MCP ${method} returned HTTP ${response.status}`);
    if (notification) {
      await response.body?.cancel();
      return;
    }
    if (method === "initialize") mcpSessionId = response.headers.get("mcp-session-id");
    const body = await response.json();
    if (body?.error) throw Error(`MCP ${method} returned JSON-RPC error ${Number(body.error.code)}`);
    if (body?.id !== id || !body.result) throw Error(`Invalid MCP ${method} response`);
    return body.result;
  };

  const initial = await rpc("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "abridge-androidworld-pi", version: "1.0.0" },
  });
  protocolVersion = initial.protocolVersion ?? protocolVersion;
  await rpc("notifications/initialized", {}, { notification: true });
  const listed = await rpc("tools/list", {});
  if (
    !Array.isArray(listed.tools) ||
    listed.tools.length !== allowed.length ||
    allowed.some((name) => !listed.tools.some((item) => item.name === name))
  ) {
    throw Error("Episode gateway must expose exactly computer_observe and computer_act");
  }

  return allowed.map((name) => {
    const { description, inputSchema } = listed.tools.find((item) => item.name === name);
    const parameters = structuredClone(inputSchema);
    if (parameters?.type !== "object") throw Error(`Invalid schema for ${name}`);
    delete parameters.properties?.session_id;
    if (Array.isArray(parameters.required)) {
      parameters.required = parameters.required.filter((property) => property !== "session_id");
    }
    return {
      name,
      label: name,
      description,
      parameters,
      execute: async (_id, params, toolSignal) => {
        const result = await rpc(
          "tools/call",
          { name, arguments: { ...params, session_id: sessionId } },
          { toolSignal },
        );
        const content = result.content?.flatMap((block) => {
          if (block?.type === "text" && typeof block.text === "string")
            return [{ type: "text", text: block.text }];
          if (
            block?.type === "image" &&
            ["image/png", "image/jpeg", "image/webp"].includes(block.mimeType) &&
            typeof block.data === "string" &&
            block.data
          ) {
            return [{ type: "image", mimeType: block.mimeType, data: block.data }];
          }
          return [];
        });
        if (!content?.length) throw Error(`MCP ${name} returned no usable content`);
        return { content, details: undefined, isError: result.isError === true };
      },
    };
  });
}
