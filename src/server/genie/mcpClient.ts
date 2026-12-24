import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export interface ToolResult { data?: any; error?: { code: string; message: string; [k: string]: any }; text: string; args?: Record<string, unknown> }
export interface ToolSpec { name: string; description: string; inputSchema: Record<string, unknown> }
export interface ToolClient {
  tools: ToolSpec[];
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

/** Genie is an ordinary MCP client: same endpoint, same bearer token, same tools as Claude or Cursor. */
export async function connectTools(url: string, token: string): Promise<ToolClient> {
  const client = new Client({ name: "genie", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const { tools } = await client.listTools();
  return {
    tools: tools.map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema })),
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
      if (!result.isError) return { data: result.structuredContent, text };
      try {
        return { error: JSON.parse(text).error, text };
      } catch {
        return { error: { code: "INVALID_INPUT", message: text }, text }; // the SDK's own validation errors are plain text
      }
    },
    close: () => client.close(),
  };
}
