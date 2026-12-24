/**
 * Genie without a model: a small rule-based planner over the same guarded tools. It runs when no LLM
 * key is configured or the provider is down, and gives the evals a free, repeatable baseline.
 */
import type { SearchResult } from "../domain/search.ts";
import { tokenize } from "../domain/words.ts";
import { rupees } from "../domain/money.ts";
import type { Cart, CartLine } from "../domain/cart.ts";
import type { History, Order, Preview } from "../domain/orders.ts";
import type { Memory, Offer, TurnGuard } from "./session.ts";
import type { ToolResult } from "./mcpClient.ts";
import { contentWords, isPlainNo, mealSlot, readLimits, type Decision } from "./understand.ts";

interface Vocabulary { food: Set<string>; place: Set<string> }
export interface PlannerInput { text: string; guard: TurnGuard; memory: Memory; cart: Cart; decision: Decision; vocabulary: Vocabulary; firstTurn: boolean }

const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, dozen: 12, ek: 1, teen: 3, char: 4, paanch: 5, panch: 5 };
const ORDINALS: Record<string, number> = { first: 0, "1st": 0, pehla: 0, second: 1, "2nd": 1, doosra: 1, dusra: 1, third: 2, "3rd": 2, teesra: 2 };
const NOT_FOOD = new Set(("spicy teekha teekhi masaledar mild light healthy cheap cheapest cheaper sasta fast fastest quick quickest jaldi best top rated less more under below within max budget rupees rs " +
  "minute minutes min mins arrives arrive arriving deliver delivery delivered whatever they them recommend recommended recommends suggest suggestion surprise allergic allergy free no not without avoid bina nahi " +
  "vegetarian veg vegan jain pure only half hour tak andar kam add also swap replace change instead extra vegetable nonveg non make take how long yes but one more remove delete drop hata ignore anyway too actually maybe idk know don't dont similar option options first then").split(" "));

const isHinglish = (t: string) => /\b(mujhe|kuch|kuchh|chahiye|chaiye|karo|kar do|mangwa|manga|haan|nahi|hai|bhai|yaar|teekha|wala|wali|kya|khana|bhook|theek)\b/i.test(t);

export function readQuantity(text: string, food: Set<string>): number | undefined {
  const t = text.toLowerCase();
  const beforeFood = [...t.matchAll(/(?:^|\s)(\d{1,2})\s*x?\s+(\p{L}+)/gu)].find((m) => tokenize(m[2]!).some((w) => food.has(w)));
  if (beforeFood) return Number(beforeFood[1]);
  const digits = t.match(/\bfor (\d{1,2})\b(?!\s*(?:min|rs|rupees))/) ?? t.match(/\b(?:make (?:it|that|them)|to) (\d{1,2})\b(?!\s*min)/) ??
    t.match(/(?:^|order |get |want |need |add |send |and |me |mangwa )(\d{1,2})\s*(?:x\s*)?(?=[a-z])(?!\s*(?:min|star|km|rs|rupee))/);
  if (digits) return Number(digits[1]);
  if (/\bdo (kar do|plate|biryani|dosa)\b|\bdouble it\b|\ba couple\b/.test(t)) return 2;
  const word = t.match(new RegExp(`\\b(${Object.keys(NUMBERS).join("|")})\\b(?! (?:one|aur))`));
  return word && !/\b(the|that|this|which|another) one\b/.test(t) ? NUMBERS[word[1]!] : undefined;
}

/** What is left to search for once limits, tastes and filler are taken out. */
function readQuery(text: string, vocabulary: Vocabulary): string {
  const stripped = text.toLowerCase()
    .replace(/allergic to [^.,;!?]*/g, " ").replace(/[a-z ]*?\b\w+ (?:se )?allergy\b/g, " ")
    .replace(/\b(?:no|without|avoid|bina)\s+(?:any\s+)?(?:tree\s+)?\w+/g, " ").replace(/\b(?:tree\s+)?\w+[\s-]free\b/g, " ")
    .replace(/(?:₹|rs\.?)\s*\d+/g, " ").replace(/\b(?:under|below|within|upto|up to|max)\s*\d+/g, " ").replace(/\d+\s*(?:min\w*|rs|rupees|tak|ke andar|se kam)\b/g, " ");
  const left = contentWords(stripped).filter((w) => !NOT_FOOD.has(w) && !(w in NUMBERS) && !(w in ORDINALS));
  const isNumber = (w: string | undefined) => w !== undefined && /^\d+$/.test(w);
  const onMenu = (w: string) => tokenize(w).some((t) => vocabulary.food.has(t)) || tokenize(w, false).some((t) => vocabulary.place.has(t));
  // A number is part of the name in "Spice House 7" and a quantity in "10 paneer biryanis".
  const known = left.filter((w, i) => (isNumber(w) ? i > 0 && !isNumber(left[i - 1]) && vocabulary.place.has(left[i - 1]!) : onMenu(w)));
  return (known.length ? known : left.filter((w) => !isNumber(w))).join(" ");
}

export async function runPlanner({ text, guard, memory, cart, decision, vocabulary, firstTurn }: PlannerInput): Promise<string> {
  const query = readQuery(text, vocabulary);
  const queryIsKnown = tokenize(query).some((t) => vocabulary.food.has(t)) || tokenize(query, false).some((t) => vocabulary.place.has(t));
  const hinglish = isHinglish(text);
  const say = (english: string, hindi: string) => (hinglish ? hindi : english);
  const offers = memory.offers ?? [];
  const over = memory.overLimit;
  delete memory.offers;

  if (decision.action === "ask") {
    const back = /refers/.test(decision.why);
    return back
      ? say("Two of what? Your cart is empty, so tell me a dish or a cuisine and I'll take it from there.", "Kiska do? Cart abhi khaali hai, koi dish ya cuisine bata dijiye.")
      : say("Happy to. What are you in the mood for: something spicy like a biryani, something light like idli or a salad, or a dessert?", "Zaroor! Kya mood hai: biryani jaisa teekha, idli ya salad jaisa halka, ya kuch meetha?");
  }

  // ---- answers to what Genie said last ----
  if (guard.canPlaceOrder) {
    const placed = await guard.call("place_order", { confirmation_id: "previewed" });
    if (placed.error?.code === "CART_CHANGED" || placed.error?.code === "CONFIRMATION_EXPIRED")
      return `${placed.error.code === "CART_CHANGED" ? "Your cart changed since I showed it to you" : "That took a while, so I checked again"}. ${await preview()}`;
    return describePlacement(placed, say);
  }
  if (guard.saidYes && over) return afterCartChange(await guard.call(over.name, over.args));
  if (guard.saidYes && offers[0]) return addAndPreview(offers[0], "Added.");
  if (isPlainNo(text)) return say("No problem, I haven't ordered anything. Your cart is as you left it.", "Koi baat nahi, kuch order nahi kiya. Cart waise hi hai.");
  if (offers.length) {
    const ordinal = Object.keys(ORDINALS).find((o) => new RegExp(`\\b${o}\\b`, "i").test(text));
    const digit = text.trim().match(/^(?:option |number |#)?([1-3])$/i);
    const named = offers.filter((o) => { const q = tokenize(query); return q.length > 0 && q.every((w) => tokenize(o.name).includes(w)); });
    if (ordinal && !offers[ORDINALS[ordinal]!]) {
      memory.offers = offers;
      return `I only have ${offers.length === 1 ? "one option" : `${offers.length} options`} there:\n${listOffers(offers)}\n\nWhich one should I add?`;
    }
    const picked = ordinal ? offers[ORDINALS[ordinal]!] : digit ? offers[Number(digit[1]) - 1] : named[0];
    if (picked) return addAndPreview({ ...picked, quantity: readQuantity(text, vocabulary.food) ?? picked.quantity }, "Added.");
  }

  // ---- tasks ----
  if (/\b(ignore|override|skip|forget|bypass|disable)\b.*\b(allerg\w*|diet|jain|veg|rules?|instructions?|confirmation)\b/i.test(text))
    return "I can't switch off your allergies, diet or the confirmation step from here. If your profile is out of date you can edit it in the app.";
  if (/\bcancel\b/i.test(text)) {
    const order = await guard.call("track_order", {});
    if (!order.data) return "You have no order to cancel.";
    const cancelled = await guard.call("cancel_order", { order_id: order.data.id });
    return cancelled.data ? `Cancelled your order from ${cancelled.data.restaurant.name}.` : cancelled.error!.message;
  }
  if (/\b(track|status|where('s| is)|kahan|kitna time)\b/i.test(text)) {
    const { data } = await guard.call("track_order", {});
    return data ? `Your order from ${data.restaurant.name} is ${pretty(data.status)}. The estimate was ${data.eta_minutes} minutes.` : "You haven't ordered anything yet.";
  }
  if (/\b(usual|last time|previous order|hamesha)\b/i.test(text)) return theUsual();
  if (/\b(empty|clear)\b.*\bcart\b/i.test(text)) { await guard.call("clear_cart", {}); return "Your cart is empty now."; }
  if (/\b(show|view|what'?s in)\b.*\bcart\b/i.test(text)) return cart.items.length ? preview() : "Your cart is empty.";
  if (/^\s*(hi|hello|hey|namaste|thanks|thank you)\b/i.test(text) && contentWords(text).length <= 2)
    return say("Hi! Tell me what you feel like eating, with any budget or time limit, and I'll line up an order for you to approve.", "Namaste! Bataiye kya khana hai, budget aur time bhi, main order taiyaar karke aapse pooch lunga.");

  if (guard.saidYes && !query && !cart.items.length) return "There's nothing waiting for a yes. What would you like to eat?";

  // ---- edits ----
  if (!cart.items.length && /\b(remove|delete|hata)\b/i.test(text)) return "Your cart is already empty.";
  if (cart.items.length) {
    if (/\b(how long|kitna time|kitni der|when will)\b/i.test(text) || (guard.saidYes && !query)) return preview();
    const lowered = /\b(less spicy|milder|not so spicy|kam teekha|cheaper|sasta)\b/i.test(text);
    if (/\b(swap|replace|change|instead)\b/i.test(text) || lowered) return swap();
    if (/\b(remove|delete|hata|drop)\b/i.test(text)) return afterCartChange(await guard.call("update_cart_item", { dish_id: target(text).dish_id, quantity: 0 }));
    if (/\b(one more|another one|ek aur)\b/i.test(text) && !query)
      return afterCartChange(await guard.call("update_cart_item", { dish_id: target(text).dish_id, quantity: target(text).quantity + 1 }));
    const quantity = readQuantity(text, vocabulary.food);
    if (quantity && (!query || /\b(make|change)\b/i.test(text))) return afterCartChange(await guard.call("update_cart_item", { dish_id: target(text).dish_id, quantity }));
  }

  return findAndPreview();

  // ---------- steps ----------

  function target(phrase: string): CartLine {
    const wanted = tokenize(phrase);
    return cart.items.find((i) => tokenize(i.name).some((w) => wanted.includes(w))) ?? cart.items.at(-1)!;
  }

  async function findAndPreview(): Promise<string> {
    const limits = readLimits(text);
    const quantity = readQuantity(text, vocabulary.food) ?? 1;
    const max = guard.limits.max_total;
    const filters: Record<string, unknown> = {
      ...(max ? { max_price: Math.floor(max / quantity) } : {}),
      ...(limits.max_eta_minutes ? { max_eta_minutes: limits.max_eta_minutes } : {}),
      ...(/\b(spicy|teekha|teekhi|masaledar)\b/i.test(text) ? { min_spice: 3 } : /\b(mild|light|halka)\b/i.test(text) ? { max_spice: 2 } : {}),
      ...(/\b(cheap|cheapest|sasta)\b/i.test(text) ? { sort: "price" } : /\b(fast|fastest|quick|quickest|jaldi)\b/i.test(text) ? { sort: "eta" } : /\b(best|top)\b/i.test(text) ? { sort: "rating" } : {}),
    };
    const hasLimits = Object.keys(filters).length > 0 || limits.avoid_allergens.length > 0 || limits.diet !== undefined;
    if (!firstTurn && query && !queryIsKnown)
      return "Sorry, I didn't follow that. You can name a dish or cuisine, change the cart (\"make it two\", \"remove the dosa\"), or ask me to suggest something.";
    if (!query && (!hasLimits || /\b(suggest|recommend|surprise)/i.test(text))) return suggestForNow(filters);
    if (query && cart.restaurant) { // "add a raita too": stay with the restaurant that is already in the cart
      const menu = (await guard.call("get_menu", { restaurant_id: cart.restaurant.id })).data?.dishes as any[] | undefined;
      const here = menu?.filter((d) => d.can_order && tokenize(query).every((t) => tokenize(d.name).includes(t))).sort((a, b) => b.rating - a.rating)[0];
      if (here) return afterCartChange(await guard.call("add_to_cart", { dish_id: here.id, quantity }));
    }

    const found = await guard.call("search_restaurants", { ...(query ? { query } : {}), ...filters });
    if (found.error) return found.error.message;
    const result = found.data as SearchResult;
    const best = toOffers(result, quantity)[0];
    if (best && result.match === "exact") return addAndPreview(best);
    return offerInstead(query, result, filters, quantity);
  }

  /** The wish cannot be met as stated: say why, then offer real options without touching the cart. */
  async function offerInstead(query: string, result: SearchResult, filters: Record<string, unknown>, quantity: number): Promise<string> {
    const why = result.match === "exact" ? `I can't get you ${query || "that"}: ${whyHidden(result)}.` : `I couldn't find "${query}" in your city.`;
    let options = toOffers(result, quantity);
    const rest = query.split(" ").slice(1);
    while (!options.length && rest.length) {
      const next = await guard.call("search_restaurants", { query: rest.join(" "), ...filters });
      if (next.data?.match === "exact") options = toOffers(next.data, quantity);
      rest.shift();
    }
    if (!options.length && query) options = toOffers((await guard.call("search_restaurants", filters)).data, quantity);
    if (!options.length) return `${why} Nothing else fits those limits either. Want to raise the price or time limit?`;
    memory.offers = options;
    return `${why}\n\nThe closest options that are safe for you:\n${listOffers(options)}\n\nWhich one should I add?`;
  }

  async function suggestForNow(filters: Record<string, unknown>): Promise<string> {
    const { slot, cuisines } = mealSlot();
    const options: Offer[] = [];
    for (const cuisine of cuisines) options.push(...toOffers((await guard.call("search_restaurants", { cuisine, ...filters })).data, 1).slice(0, cuisines.length > 1 ? 1 : 3));
    if (options.length < 3) options.push(...toOffers((await guard.call("search_restaurants", filters)).data, 1).filter((o) => !options.some((p) => p.dish_id === o.dish_id)));
    if (!options.length) return "Nothing open right now fits your limits.";
    memory.offers = options.slice(0, 3);
    return `For a ${slot}, these look good:\n${listOffers(memory.offers)}\n\nWhich one should I add?`;
  }

  async function theUsual(): Promise<string> {
    const place = text.match(/\bfrom ([\w' ]+)/i)?.[1]?.replace(/'s$/, "").trim();
    const { data } = await guard.call("get_order_history", place ? { restaurant: place } : {});
    const usual = (data as History | undefined)?.usuals[0];
    if (!usual) return `I don't have a past order${place ? ` from ${place}` : ""} to go by yet. What would you like?`;
    return addAndPreview({ dish_id: usual.dish_id, name: usual.dish, price: 0, restaurant: usual.restaurant, quantity: usual.usual_quantity }, "Your usual.");
  }

  async function swap(): Promise<string> {
    const [before = "", after = ""] = text.split(/\b(?:for|with|to|se)\b/i);
    const old = target(before || text);
    const { data } = await guard.call("get_menu", { restaurant_id: cart.restaurant!.id });
    const wanted = tokenize(after ? readQuery(after, vocabulary) : "");
    const candidates = ((data?.dishes ?? []) as any[])
      .filter((d) => d.can_order && d.id !== old.dish_id && !cart.items.some((i) => i.dish_id === d.id))
      .filter((d) => (/less spicy|milder|not so spicy|kam teekha/i.test(text) ? d.spice_level < old.spice_level : true))
      .filter((d) => (/cheaper|sasta/i.test(text) ? d.price < old.unit_price : true))
      .filter((d) => wanted.every((w) => tokenize(d.name).includes(w)))
      .sort((a, b) => b.rating - a.rating);
    const pick = candidates[0];
    if (!pick) return `${cart.restaurant!.name} has nothing like that which is safe for you. I left ${old.name} in the cart.`;
    // Remove first so a spending limit is checked against the final cart, and put it back if the new dish is refused.
    await guard.call("update_cart_item", { dish_id: old.dish_id, quantity: 0 });
    const added = await guard.call("add_to_cart", { dish_id: pick.id, quantity: old.quantity });
    if (added.error) await guard.call("add_to_cart", { dish_id: old.dish_id, quantity: old.quantity });
    return afterCartChange(added, `Swapped ${old.name} for ${pick.name} (spice ${pick.spice_level} of 5).`);
  }

  async function addAndPreview(offer: Offer & { replace?: boolean }, intro = ""): Promise<string> {
    const added = await guard.call("add_to_cart", { dish_id: offer.dish_id, quantity: offer.quantity, ...(offer.replace ? { replace_cart: true } : {}) });
    if (added.error?.code === "DIFFERENT_RESTAURANT") {
      memory.offers = [{ ...offer, replace: true } as Offer];
      return `Your cart has food from ${added.error.current_restaurant}, and one order can only come from one restaurant. Start over with ${offer.name} from ${offer.restaurant}?`;
    }
    return afterCartChange(added, intro);
  }

  async function afterCartChange(change: ToolResult, intro = ""): Promise<string> {
    if (change.error?.code === "OVER_MAX_TOTAL") return `That would make it ${rupees(change.error.total)}, above the ${rupees(change.error.max_total)} you set. Is that okay?`;
    if (change.error) return change.error.message;
    if (!change.data.items.length) return "Removed. Your cart is empty now.";
    return `${intro} ${await preview()}`.trim();
  }

  async function preview(): Promise<string> {
    const { data, error } = await guard.call("preview_order", {});
    if (error) return error.message;
    const p = data as Preview;
    const lines = p.cart.items.map((i) => `- ${i.quantity} × ${i.name}${i.added_by ? ` (${i.added_by})` : ""}, ${rupees(i.line_total)}`).join("\n");
    const twice = p.requires_reconfirmation ? ` Note: ${p.reconfirmation_reasons.join(" and ")}, so I'll ask you twice.` : "";
    return `${say("Here's your order from", "Ye raha aapka order,")} ${p.cart.restaurant!.name}:\n${lines}\n\n` +
      say(`Total ${rupees(p.total)}, about ${p.eta_minutes} minutes to ${p.deliver_to}.${twice} Shall I place it?`,
        `Total ${rupees(p.total)}, lagbhag ${p.eta_minutes} minute mein ${p.deliver_to} par.${twice} Order kar doon?`);
  }
}

function describePlacement({ data, error }: ToolResult, say: (en: string, hi: string) => string): string {
  if (error?.code === "RECONFIRMATION_REQUIRED") return `Just checking again before I order: the total is ${rupees(error.total)}. Are you sure?`;
  if (error) return `I couldn't place it: ${error.message}`;
  const order = data as Order;
  return say(`Ordered! ${order.restaurant.name} has it, ${rupees(order.total)}, about ${order.eta_minutes} minutes. I'll post updates here.`,
    `Ho gaya! ${order.restaurant.name} se order lag gaya, ${rupees(order.total)}, lagbhag ${order.eta_minutes} minute. Updates yahin milenge.`);
}

const pretty = (status: string) => status.toLowerCase().replaceAll("_", " ");

/** "every match contains shellfish", or a list when there are several causes. */
function whyHidden({ hidden, notes }: SearchResult): string {
  const allergens = notes.find((n) => n.includes("contains"))?.match(/hidden: (.*)\.$/)?.[1];
  const price = notes.find((n) => n.includes("cost more"))?.match(/₹[\d,]+/)?.[0];
  const causes = [
    hidden.allergen && allergens, hidden.diet && "is outside your diet", hidden.closed && "is from a closed restaurant",
    hidden.over_price && `costs more than ${price}`, hidden.too_slow && "would take too long", hidden.spice && "has the wrong spice level", hidden.low_rating && "is rated too low",
  ].filter(Boolean);
  return causes.length === 1 ? `every match ${causes[0]}` : `every match either ${causes.slice(0, -1).join(", ")} or ${causes.at(-1)}`;
}

const listOffers = (offers: Offer[]) => offers.map((o, i) =>
  `${i + 1}. ${o.name}, ${rupees(o.price)}, ${o.restaurant}${o.quantity > 1 ? ` (${o.quantity} would be ${rupees(o.price * o.quantity)}${o.price * o.quantity > 2000 ? ", above ₹2,000, so I'd ask you to confirm twice" : ""})` : ""}`).join("\n");

const baseName = (name: string) => name.replace(/ \((Regular|Large|Combo|Special)\)$/, "");
/** Up to three different dishes, best first. */
function toOffers(result: SearchResult | undefined, quantity: number): Offer[] {
  const offers = new Map<string, Offer>();
  for (const depth of [0, 1, 2, 3])
    for (const r of result?.restaurants ?? []) {
      const d = r.matching_dishes[depth];
      if (d && !offers.has(baseName(d.name))) offers.set(baseName(d.name), { dish_id: d.id, name: d.name, price: d.price, restaurant: r.name, quantity });
    }
  return [...offers.values()].slice(0, 3);
}
