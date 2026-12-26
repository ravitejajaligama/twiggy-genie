import type { AgentEvent } from "../server/genie/agent.ts";
import type { Cart } from "../server/domain/cart.ts";
import type { History, Order, Preview } from "../server/domain/orders.ts";
import type { Suggestions as Now } from "../server/domain/suggestions.ts";
import type { User } from "../server/domain/users.ts";

export type { AgentEvent, Cart, History, Order, Preview, User };
export type Suggestions = Now & { usual: History["usuals"][number] | null };
export interface GroupView {
  host: string; restaurant: { name: string; cuisine: string };
  items: { name: string; quantity: number; added_by: string }[];
  menu: { id: string; name: string; price: number; veg_type: "veg" | "egg" | "nonveg"; spice_level: number }[];
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error?.message ?? "Twiggy did not answer. Try again.");
  return data as T;
}

export type ChatEvent = AgentEvent | { type: "error"; message: string };

export async function streamChat(message: string, conversationId: string | undefined, onEvent: (e: ChatEvent) => void, signal: AbortSignal) {
  const res = await fetch("/api/chat", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message, conversation_id: conversationId }), signal,
  });
  if (!res.ok || !res.body) throw new ApiError(res.status, (await res.json().catch(() => null))?.error?.message ?? "Genie did not answer. Try again.");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const blocks = (buffer + value).split("\n\n");
    buffer = blocks.pop()!;
    for (const block of blocks) if (block.startsWith("data: ")) onEvent(JSON.parse(block.slice(6)));
  }
}

export const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;
export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
export const DIETS: [string, string][] = [["veg", "Vegetarian"], ["jain", "Jain"], ["eggetarian", "Eggetarian"], ["nonveg", "Non-vegetarian"]];
export const ALLERGENS: [string, string][] = [["peanut", "Peanut"], ["tree_nut", "Tree nuts"], ["dairy", "Dairy"], ["gluten", "Gluten"], ["soy", "Soy"], ["egg", "Egg"], ["shellfish", "Shellfish"]];
export const label = (pairs: [string, string][], key: string) => pairs.find(([k]) => k === key)?.[1] ?? key.replaceAll("_", " ");
