import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";

export interface Llm { model: LanguageModel; name: string; costUsd(inputTokens: number, outputTokens: number): number | null }

const PROVIDERS = [
  { key: "GEMINI_API_KEY", id: "gemini", fallback: "gemini-3.5-flash-lite", create: (apiKey: string, m: string): LanguageModel => createGoogle({ apiKey })(m) },
  { key: "GROQ_API_KEY", id: "groq", fallback: "openai/gpt-oss-120b", create: (apiKey: string, m: string): LanguageModel => createGroq({ apiKey })(m) },
  { key: "OPENROUTER_API_KEY", id: "openrouter", fallback: "openai/gpt-oss-120b", create: (apiKey: string, m: string): LanguageModel => createOpenRouter({ apiKey })(m) },
  { key: "ANTHROPIC_API_KEY", id: "anthropic", fallback: "claude-haiku-5-5", create: (apiKey: string, m: string): LanguageModel => createAnthropic({ apiKey })(m) },
];

/** First provider with a key wins; LLM_PROVIDER and LLM_MODEL override. Null means Genie runs on its built-in planner. */
export function pickLlm(env = process.env): Llm | null {
  if (env.LLM_PROVIDER === "none") return null;
  const provider = PROVIDERS.find((p) => env[p.key] && (!env.LLM_PROVIDER || env.LLM_PROVIDER === p.id));
  if (!provider) return null;
  const modelId = env.LLM_MODEL || provider.fallback;
  // Prices change, so they come from the environment. Without them cost is reported as unknown, not as zero.
  const [inPrice, outPrice] = [Number(env.LLM_INPUT_USD_PER_M || NaN), Number(env.LLM_OUTPUT_USD_PER_M || NaN)];
  return {
    model: provider.create(env[provider.key]!, modelId), name: `${provider.id}/${modelId}`,
    costUsd: (i, o) => (Number.isFinite(inPrice) && Number.isFinite(outPrice) ? (i * inPrice + o * outPrice) / 1e6 : null),
  };
}
