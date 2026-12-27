// A local metadata source. No tool invocation is implemented.
for await (const line of console) {
  const { method, params, id } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize" ? {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" },
  } : method === "tools/list" ? {
    tools: [{ name: "find", description: "Search", inputSchema: { type: "object", properties: {} } }],
  } : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
export {};
