import type { LanguageModel } from "ai";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { openDb } from "../src/server/db.ts";
import type { Llm } from "../src/server/genie/llm.ts";
import { startServer } from "../src/server/index.ts";
import type { WeatherOf } from "../src/server/domain/weather.ts";

export async function testServer(llm: Llm | null = null, weather: WeatherOf = async () => null) {
  const db = await openDb();
  return { db, ...(await startServer({ db, llm, port: 0, weather })) };
}

export type Scripted = { text?: string; call?: { name: string; args: Record<string, unknown> } };

/** A model that says exactly what the test tells it to, so we can check that the guards hold against a misbehaving one. */
export function scriptedLlm(next: (prompt: any[], options: any) => Scripted): Llm {
  let id = 0;
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      const { text, call } = next(options.prompt, options);
      const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 10, text: 10, reasoning: undefined } };
      return { stream: simulateReadableStream({ chunks: [
        ...(text ? [{ type: "text-start" as const, id: "a" }, { type: "text-delta" as const, id: "a", delta: text }, { type: "text-end" as const, id: "a" }] : []),
        ...(call ? [{ type: "tool-call" as const, toolCallId: `c${++id}`, toolName: call.name, input: JSON.stringify(call.args) }] : []),
        { type: "finish" as const, finishReason: { unified: call ? "tool-calls" as const : "stop" as const, raw: undefined }, usage },
      ] }) };
    },
  });
  return { model: model as LanguageModel, name: "mock/scripted", costUsd: (i, o) => (i + o) / 1e6 };
}
