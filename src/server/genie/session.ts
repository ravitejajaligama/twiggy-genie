import type { Db } from "../db.ts";
import type { Limits } from "../domain/cart.ts";
import { DomainError } from "../domain/errors.ts";
import { DIETS, normalizeAllergens, type Diet } from "../domain/safety.ts";
import { newId } from "../domain/users.ts";
import type { ToolClient, ToolResult } from "./mcpClient.ts";
import { isPlainYes, readLimits } from "./understand.ts";

export interface Offer { dish_id: string; name: string; price: number; restaurant: string; quantity: number }

/** What a conversation remembers besides its messages. Stored as JSON on the conversation row. */
export interface Memory {
  avoid_allergens: string[];
  diet?: Diet;
  max_total?: number;
  /** Set when the previous reply showed a preview (or a second-yes request). Only the next message can use it. */
  awaitingYes?: { confirmation_id: string; reconfirmation_id?: string };
  /** The user's own limit stopped this call. A yes in the next message lifts the limit. */
  overLimit?: { total: number; name: string; args: Record<string, unknown> };
  offers?: Offer[];
}

export interface Conversation { id: string; memory: Memory; turns: Turn[] }
export interface Turn { user: string; messages: unknown[]; reply: string }

export async function loadConversation(db: Db, userId: string, id?: string): Promise<Conversation> {
  if (id) {
    const [row] = await db.query("SELECT constraints, messages FROM conversations WHERE id = $1 AND user_id = $2", [id, userId]);
    if (!row) throw new DomainError("NOT_FOUND", "This conversation does not exist.");
    return { id, memory: { avoid_allergens: [], ...row.constraints }, turns: row.messages };
  }
  const fresh = newId("chat");
  await db.query("INSERT INTO conversations (id, user_id) VALUES ($1, $2)", [fresh, userId]);
  return { id: fresh, memory: { avoid_allergens: [] }, turns: [] };
}
export const saveConversation = (db: Db, c: Conversation) =>
  db.query("UPDATE conversations SET constraints = $2::jsonb, messages = $3::jsonb WHERE id = $1",
    [c.id, JSON.stringify(c.memory), JSON.stringify(c.turns.slice(-20))]);

const CART_TOOLS = new Set(["add_to_cart", "update_cart_item", "preview_order"]);
const MUTATING = new Set([...CART_TOOLS, "clear_cart", "place_order", "cancel_order"]);
const SAFE_TOOLS = new Set(["search_restaurants", "suggest_dishes", "get_menu"]);

/**
 * Sits between the agent (model or planner) and the MCP server for one user message. It adds the
 * limits the user stated in this chat to every call and only lets place_order through when this
 * very message is a plain yes to a preview shown in the previous reply.
 */
export class TurnGuard {
  readonly saidYes: boolean;
  readonly limits: Limits;
  readonly maxEta?: number;
  mutated = false;
  /** This turn found something that can be ordered as asked. */
  foundExact = false;
  private readonly awaiting: Memory["awaitingYes"];
  private readonly memory: Memory;
  private readonly client: ToolClient;

  constructor(memory: Memory, text: string, client: ToolClient) {
    this.memory = memory;
    this.client = client;
    this.saidYes = isPlainYes(text);
    this.awaiting = memory.awaitingYes;
    delete memory.awaitingYes; // a yes is only valid for the reply right before it

    const stated = readLimits(text);
    memory.avoid_allergens = normalizeAllergens([...memory.avoid_allergens, ...stated.avoid_allergens]);
    if (stated.diet && stated.dietIsPersonal) memory.diet = stated.diet;
    if (stated.max_total) memory.max_total = stated.max_total;
    else if (memory.overLimit && this.saidYes) memory.max_total = memory.overLimit.total;
    this.maxEta = stated.max_eta_minutes;
    const diets = [memory.diet, stated.diet].filter((d) => d !== undefined).sort((a, b) => DIETS.indexOf(a) - DIETS.indexOf(b));
    this.limits = { avoid_allergens: memory.avoid_allergens, diet: diets[0], max_total: memory.max_total };
  }

  get canPlaceOrder() {
    return this.saidYes && this.awaiting !== undefined;
  }

  async call(name: string, input: Record<string, unknown>): Promise<ToolResult> {
    const args = this.applyLimits(name, input);
    if (name === "place_order") {
      if (!this.canPlaceOrder)
        return refuse("NEEDS_USER_YES", "Blocked: the user's latest message is not a plain yes to a preview shown in your previous reply. Call preview_order, show it, and stop.");
      Object.assign(args, this.awaiting); // the ids the user actually saw, whatever the model typed
    }
    if (MUTATING.has(name)) this.mutated = true;
    const result = await this.client.call(name, args);
    this.remember(name, args, result);
    return { ...result, args };
  }

  private applyLimits(name: string, input: Record<string, unknown>) {
    const args: Record<string, unknown> = { ...input };
    if (!CART_TOOLS.has(name) && !SAFE_TOOLS.has(name)) return args;
    const asked = Array.isArray(args.avoid_allergens) ? (args.avoid_allergens as string[]) : [];
    const avoid = normalizeAllergens([...asked, ...(this.limits.avoid_allergens ?? [])]);
    if (avoid.length) args.avoid_allergens = avoid;
    if (this.limits.diet) args.diet = this.limits.diet;
    const max = this.limits.max_total;
    if (max && CART_TOOLS.has(name)) args.max_total = max;
    const finds = name === "search_restaurants" || name === "suggest_dishes";
    if (max && finds) args.max_price = Math.min(Number(args.max_price ?? max), max);
    if (this.maxEta && finds) args.max_eta_minutes ??= this.maxEta;
    return args;
  }

  private remember(name: string, args: Record<string, unknown>, { data, error }: ToolResult) {
    if (name === "search_restaurants" && data?.match === "exact" && data.total_dishes > 0) this.foundExact = true;
    if (name === "suggest_dishes" && data?.picks.length) this.foundExact = true; // the agent loop lets it stop here if the user wanted options
    if (name === "preview_order" && data) this.memory.awaitingYes = { confirmation_id: data.confirmation_id };
    if (name === "place_order" && error?.code === "RECONFIRMATION_REQUIRED")
      this.memory.awaitingYes = { confirmation_id: String(args.confirmation_id), reconfirmation_id: error.reconfirmation_id };
    if (name === "place_order" && data) delete this.memory.max_total; // that limit was for the order just placed
    if (["add_to_cart", "update_cart_item", "clear_cart"].includes(name) && data) delete this.memory.awaitingYes;
    if (error?.code === "OVER_MAX_TOTAL") this.memory.overLimit = { total: error.total, name, args };
    else if (MUTATING.has(name)) delete this.memory.overLimit;
  }
}

const refuse = (code: string, message: string): ToolResult => ({ error: { code, message }, text: JSON.stringify({ error: { code, message } }) });
