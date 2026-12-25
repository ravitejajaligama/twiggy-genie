import { isStepCount, jsonSchema, streamText, tool, type ModelMessage, type ToolSet } from "ai";
import type { Db } from "../db.ts";
import { viewCart } from "../domain/cart.ts";
import { menuVocabulary } from "../domain/catalog.ts";
import type { User } from "../domain/users.ts";
import { connectTools, type ToolClient } from "./mcpClient.ts";
import type { Llm } from "./llm.ts";
import { runPlanner } from "./planner.ts";
import { buildInstructions } from "./prompt.ts";
import { loadConversation, saveConversation, TurnGuard, type Conversation, type Turn } from "./session.ts";
import { decide, replyLanguage, wantsOptions } from "./understand.ts";

export type AgentEvent =
  | { type: "start"; conversation_id: string; engine: string }
  | { type: "text"; delta: string }
  | { type: "tool_start"; id: string; name: string; args: unknown }
  | { type: "tool_end"; id: string; args: unknown; ok: boolean; result: unknown; ms: number }
  | { type: "notice"; text: string }
  | { type: "done"; usage: { input_tokens: number; output_tokens: number; cost_usd: number | null }; tool_calls: number };

const MAX_STEPS = 10;
/** A stalled model is given up on quickly, so the planner can still answer while the user is watching. */
const TIMEOUT = { firstChunkMs: 20_000, chunkMs: 15_000, totalMs: 75_000 };

export async function runTurn(deps: { db: Db; llm: Llm | null; mcpUrl: string }, input: {
  user: User; token: string; text: string; conversationId?: string; emit: (e: AgentEvent) => void; signal?: AbortSignal;
}): Promise<void> {
  const { db, llm } = deps;
  const { user, text, emit } = input;
  const conversation = await loadConversation(db, user.id, input.conversationId);
  const { memory } = conversation;
  const cart = await viewCart(db, user.id);
  const decision = decide(text, { cartEmpty: !cart.items.length, hasHistory: conversation.turns.length > 0 });
  emit({ type: "start", conversation_id: conversation.id, engine: llm?.name ?? "planner" });

  const client = await connectTools(deps.mcpUrl, input.token);
  let toolCalls = 0;
  const traced: ToolClient = {
    ...client,
    async call(name, args) {
      const id = `t${++toolCalls}`;
      const started = performance.now();
      emit({ type: "tool_start", id, name, args });
      const result = await client.call(name, args);
      emit({ type: "tool_end", id, args, ok: !result.error, result: result.data ?? result.error, ms: Math.round(performance.now() - started) });
      return result;
    },
  };
  const guard = new TurnGuard(memory, text, traced);

  const usage = { input_tokens: 0, output_tokens: 0, cost_usd: 0 as number | null };
  let turn: Turn | undefined;
  try {
    if (llm) {
      try {
        const instructions = buildInstructions({ user, cart, memory, decision, saidYes: guard.saidYes, canPlaceOrder: guard.canPlaceOrder,
          language: replyLanguage([text, ...conversation.turns.map((t) => t.user).reverse()]) });
        turn = await runModel({ llm, instructions, conversation, text, guard, tools: client.tools, mayUseTools: decision.action === "act", emit, usage, signal: input.signal });
      } catch (error) {
        if (input.signal?.aborted) return;
        console.error("model failed:", error instanceof Error ? error.message : error);
        // Replaying a half-finished turn could add a dish twice, so only a clean turn falls back.
        if (guard.mutated) {
          const reply = "I lost my connection halfway through. Your cart shows what was saved, and nothing new was ordered without your yes. What should I do next?";
          emit({ type: "text", delta: reply });
          turn = { user: text, messages: [{ role: "assistant", content: reply }], reply };
        } else emit({ type: "notice", text: "The language model is unavailable, so Genie is using its simpler built-in planner." });
      }
    }
    if (!turn) {
      const reply = await runPlanner({ text, guard, memory, cart, decision, vocabulary: await menuVocabulary(db), firstTurn: !conversation.turns.length });
      for (const piece of reply.match(/\S+\s*/g) ?? []) emit({ type: "text", delta: piece });
      turn = { user: text, messages: [{ role: "assistant", content: reply }], reply };
    }
    conversation.turns.push(turn);
    await saveConversation(db, conversation);
    emit({ type: "done", usage, tool_calls: toolCalls });
  } finally {
    await client.close();
  }
}

async function runModel(run: {
  llm: Llm; instructions: string; conversation: Conversation; text: string; guard: TurnGuard; tools: ToolClient["tools"]; mayUseTools: boolean;
  emit: (e: AgentEvent) => void; usage: { input_tokens: number; output_tokens: number; cost_usd: number | null }; signal?: AbortSignal;
}): Promise<Turn> {
  const tools: ToolSet = Object.fromEntries(run.tools.map((t) => [t.name, tool({
    description: t.description,
    inputSchema: jsonSchema<Record<string, unknown>>(t.inputSchema as any),
    execute: async (args) => (await run.guard.call(t.name, args)).text,
  })]));

  // Told to act, the model still sometimes answers an exact match with a list. So the step after that search has to be a tool call.
  let pushed = !run.mayUseTools || wantsOptions(run.text);
  const result = streamText({
    model: run.llm.model,
    instructions: run.instructions,
    messages: [...history(run.conversation.turns), { role: "user", content: run.text }],
    tools, toolChoice: run.mayUseTools ? "auto" : "none",
    toolCallConcurrency: 1, // cart edits have an order
    prepareStep: () => {
      if (pushed || !run.guard.foundExact || run.guard.mutated) return { toolChoice: run.mayUseTools ? "auto" : "none" };
      pushed = true;
      return { toolChoice: "required" };
    },
    stopWhen: isStepCount(MAX_STEPS),
    temperature: 0.2, maxRetries: 2, timeout: TIMEOUT, abortSignal: run.signal,
    onError: () => {}, // surfaced through the stream below
  });

  let reply = "";
  for await (const part of result.stream) {
    if (part.type === "text-delta") {
      reply += part.text;
      run.emit({ type: "text", delta: part.text });
    } else if (part.type === "finish-step" && reply && !/\s$/.test(reply)) {
      reply += "\n\n"; // keep text before and after a tool call apart
      run.emit({ type: "text", delta: "\n\n" });
    } else if (part.type === "error") throw part.error;
    else if (part.type === "abort") throw new Error("aborted or timed out");
  }
  const total = await result.usage;
  run.usage.input_tokens = total.inputTokens ?? 0;
  run.usage.output_tokens = total.outputTokens ?? 0;
  run.usage.cost_usd = run.llm.costUsd(run.usage.input_tokens, run.usage.output_tokens);
  const messages: unknown[] = [...(await result.responseMessages)];
  if (!reply.trim()) {
    reply = "I couldn't finish that. Could you say it another way?";
    run.emit({ type: "text", delta: reply });
    messages.push({ role: "assistant", content: reply });
  }
  return { user: run.text, messages, reply: reply.trim() };
}

/** Tool results are bulky, so only the last three turns keep them; older turns keep the words. */
function history(turns: Turn[]): ModelMessage[] {
  const recent = turns.slice(-10);
  return recent.flatMap((t, i): ModelMessage[] => [
    { role: "user", content: t.user },
    ...(i >= recent.length - 3 ? (t.messages as ModelMessage[]) : [{ role: "assistant" as const, content: t.reply }]),
  ]);
}
