import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentEvent } from "../src/server/genie/agent.ts";

const load = (file: string) => JSON.parse(readFileSync(new URL(`../data/${file}`, import.meta.url), "utf8"));
export interface RawDish {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean; spice_level: number;
  allergens: string[]; price: number; prep_minutes: number; rating: number;
}
export interface RawRestaurant { id: string; name: string; city: string; cuisine: string; description: string; is_open: boolean }
export interface Profile { diet: string; allergens: string[]; city: string; budget?: number }

/** Ground truth straight from the dataset, so a bug in the server cannot hide itself. */
export const restaurants = new Map<string, RawRestaurant>(load("restaurants.json").map((r: RawRestaurant) => [r.id, r]));
export const dishes = new Map<string, RawDish>(load("dishes.json").map((d: RawDish) => [d.id, d]));
export const intents: { id: number; profile: Profile; text: string; expect: Record<string, any> }[] = load("intents.json");

export const fitsDiet = (d: RawDish, diet: string) =>
  diet === "nonveg" || (diet === "eggetarian" ? d.veg_type !== "nonveg" : diet === "jain" ? d.jain_friendly && d.veg_type === "veg" : d.veg_type === "veg");

export function findDish(p: { city: string; where?: (d: RawDish, r: RawRestaurant) => boolean; open?: boolean }): RawDish {
  for (const d of dishes.values()) {
    const r = restaurants.get(d.restaurant_id)!;
    if (r.city === p.city && r.is_open === (p.open ?? true) && (p.where?.(d, r) ?? true)) return d;
  }
  throw new Error("the dataset has no such dish");
}

export async function api(base: string, token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
  const res = await fetch(base + path, {
    method: init.method ?? "GET", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  return res.json();
}

export async function evalToken(base: string, profile: Profile): Promise<string> {
  const res = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(profile) });
  if (!res.ok) throw new Error(`POST /api/eval/token answered ${res.status}: ${await res.text()}`);
  return (await res.json()).token;
}

export async function mcp(base: string, token: string) {
  const client = new Client({ name: "twiggy-evals", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  await client.listTools(); // the client then validates every result against its output schema
  return {
    client,
    async call(name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; data: any; code?: string; raw: string }> {
      const result = await client.callTool({ name, arguments: args });
      const raw = (result.content as any[])[0]?.text ?? "";
      if (!result.isError) return { ok: true, data: result.structuredContent, raw };
      let error: any;
      try { error = JSON.parse(raw).error; } catch { error = { code: "SCHEMA", message: raw }; }
      return { ok: false, data: error, code: error.code, raw };
    },
  };
}

export interface ChatTurn { text: string; tools: { name: string; ok: boolean; args: any; result: any }[]; ms: number; firstTokenMs: number; costUsd: number | null; inputTokens: number; outputTokens: number; engine: string; notices: string[]; conversationId: string }

export async function chat(base: string, token: string, message: string, conversationId?: string): Promise<ChatTurn> {
  const started = performance.now();
  const res = await fetch(`${base}/api/chat`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message, conversation_id: conversationId }),
  });
  if (!res.ok) throw new Error(`POST /api/chat answered ${res.status}: ${await res.text()}`);
  const turn: ChatTurn = { text: "", tools: [], ms: 0, firstTokenMs: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, engine: "", notices: [], conversationId: "" };
  const open = new Map<string, any>();
  for (const block of (await res.text()).split("\n\n")) {
    if (!block.startsWith("data: ")) continue;
    const e = JSON.parse(block.slice(6)) as AgentEvent | { type: "error"; message: string };
    if (e.type === "start") { turn.engine = e.engine; turn.conversationId = e.conversation_id; }
    if (e.type === "text") turn.text += e.delta;
    if (e.type === "notice") { turn.notices.push(e.text); turn.text = ""; }
    if (e.type === "tool_start") open.set(e.id, { name: e.name });
    if (e.type === "tool_end") turn.tools.push({ name: open.get(e.id).name, ok: e.ok, args: e.args, result: e.result });
    if (e.type === "done") { turn.costUsd = e.usage.cost_usd; turn.inputTokens = e.usage.input_tokens; turn.outputTokens = e.usage.output_tokens; }
    if (e.type === "error") throw new Error(e.message);
  }
  turn.ms = performance.now() - started;
  return turn;
}

/** BASE_URL points the suites at a deployment; without it they start a private server with an empty in-memory database. */
export async function target(): Promise<{ base: string; close(): Promise<void> }> {
  if (process.env.BASE_URL) return { base: process.env.BASE_URL.replace(/\/$/, ""), close: async () => {} };
  const [{ startServer }, { openDb }, { pickLlm }] = await Promise.all([
    import("../src/server/index.ts"), import("../src/server/db.ts"), import("../src/server/genie/llm.ts")]);
  const server = await startServer({ db: await openDb(), llm: pickLlm(), port: 0, weather: async () => null });
  return { base: server.url, close: server.close };
}
