import type { Dish, Restaurant } from "./catalog.ts";
import { distanceKm, etaMinutes, travelMinutes } from "./geo.ts";
import { tighten, violations, type Diet } from "./safety.ts";
import { rupees } from "./money.ts";
import type { User } from "./users.ts";
import { tokenize } from "./words.ts";

export interface SearchInput {
  query?: string; cuisine?: string; diet?: Diet; veg_only?: boolean; avoid_allergens?: string[];
  max_price?: number; min_rating?: number; max_eta_minutes?: number; min_spice?: number; max_spice?: number;
  include_closed?: boolean; sort?: "relevance" | "price" | "rating" | "eta"; limit?: number;
}
type Hidden = "closed" | "allergen" | "diet" | "over_price" | "too_slow" | "low_rating" | "spice";

export interface DishHit extends Omit<Dish, "restaurant_id"> { eta_minutes: number }
export interface RestaurantHit extends Omit<Restaurant, "lat" | "lng"> {
  distance_km: number; travel_minutes: number; matching_dishes: DishHit[];
}
export interface SearchResult {
  restaurants: RestaurantHit[];
  match: "exact" | "partial" | "none";
  total_dishes: number;
  hidden: Partial<Record<Hidden, number>>;
  /** Real dishes that fit every limit, when nothing that was asked for does. Saves the agent from inventing one. */
  alternatives: Alternative[];
  notes: string[];
}
export interface Alternative { dish_id: string; name: string; price: number; spice_level: number; eta_minutes: number; restaurant: string }

const TASTES: [RegExp, Pick<SearchInput, "min_spice" | "max_spice">][] = [
  [/\b(spicy|teekha|teekhi|masaledar)\b/gi, { min_spice: 3 }],
  [/\b(mild|light|halka|halki)\b/gi, { max_spice: 2 }],
];
/** Models sometimes search for a dish called "spicy". No dish is, so a taste in the query becomes the filter it stands for. */
function readTastes(input: SearchInput): SearchInput {
  let out = input;
  for (const [words, filter] of TASTES) {
    const query = out.query?.replace(words, " ").trim();
    if (query !== out.query?.trim()) out = { ...filter, ...out, query };
  }
  return out;
}

export function search(user: User, asked: SearchInput, restaurants: Restaurant[], dishes: Dish[]): SearchResult {
  const input = readTastes(asked);
  const result = find(user, input, restaurants, dishes);
  if (result.total_dishes || !(input.query || input.cuisine)) return result;
  // Drop leading words first ("egg fried rice", "fried rice", "rice"), then the name altogether.
  const rest = tokenize(input.query ?? "").slice(1);
  const tries = [...rest.map((_, i) => rest.slice(i).join(" ")), undefined];
  const seen = new Set<string>();
  for (const query of tries) {
    if (result.alternatives.length === 3) break;
    const near = find(user, { ...input, query, cuisine: undefined, limit: 20 }, restaurants, dishes);
    if (near.match !== "exact" || !near.total_dishes) continue;
    for (const r of near.restaurants) {
      const d = r.matching_dishes.find((d) => !seen.has(d.name.replace(/ \(.*\)$/, "")));
      if (!d) continue;
      seen.add(d.name.replace(/ \(.*\)$/, ""));
      result.alternatives.push({ dish_id: d.id, name: d.name, price: d.price, spice_level: d.spice_level, eta_minutes: d.eta_minutes, restaurant: r.name });
      if (result.alternatives.length === 3) break;
    }
  }
  if (result.alternatives.length) result.notes.push("Nothing asked for can be ordered. `alternatives` lists real dishes that fit; suggest only those.");
  return result;
}

function find(user: User, input: SearchInput, restaurants: Restaurant[], dishes: Dish[]): SearchResult {
  const diet = input.diet ?? (input.veg_only ? "veg" : undefined);
  const rules = tighten(user, { diet, avoid_allergens: input.avoid_allergens });
  const maxPrice = input.max_price ?? user.budget ?? undefined;
  const byId = new Map(restaurants.map((r) => [r.id, r]));
  const trip = new Map(restaurants.map((r) => [r.id, distanceKm(user, r)]));
  const cuisine = input.cuisine ? tokenize(input.cuisine) : [];
  const pool = dishes.filter((d) => {
    const own = tokenize(byId.get(d.restaurant_id)!.cuisine);
    return cuisine.every((t) => own.includes(t));
  });

  const { matched, match } = matchQuery(input.query ?? "", pool, byId);

  const hidden: SearchResult["hidden"] = {};
  const hiddenReasons = new Set<string>();
  const hits: { dish: Dish; eta: number; score: number }[] = [];
  for (const { dish, relevance } of matched) {
    const restaurant = byId.get(dish.restaurant_id)!;
    const eta = etaMinutes([dish.prep_minutes], trip.get(restaurant.id)!);
    const unsafe = violations(dish, rules);
    const reason: Hidden | undefined =
      !restaurant.is_open && !input.include_closed ? "closed"
      : unsafe[0] ? (unsafe[0].code === "ALLERGEN_BLOCKED" ? "allergen" : "diet")
      : maxPrice !== undefined && dish.price > maxPrice ? "over_price"
      : input.max_eta_minutes !== undefined && eta > input.max_eta_minutes ? "too_slow"
      : input.min_rating !== undefined && restaurant.rating < input.min_rating ? "low_rating"
      : dish.spice_level < (input.min_spice ?? 0) || dish.spice_level > (input.max_spice ?? 5) ? "spice"
      : undefined;
    if (reason) {
      hidden[reason] = (hidden[reason] ?? 0) + 1;
      if (reason === "allergen") unsafe.filter((v) => v.code === "ALLERGEN_BLOCKED").forEach((v) => hiddenReasons.add(v.reason));
      continue;
    }
    hits.push({ dish, eta, score: relevance * 10 + dish.rating + restaurant.rating * 0.3 - eta / 40 });
  }

  const order = {
    relevance: (a: Hit, b: Hit) => b.score - a.score,
    price: (a: Hit, b: Hit) => a.dish.price - b.dish.price || b.score - a.score,
    rating: (a: Hit, b: Hit) => b.dish.rating - a.dish.rating || b.score - a.score,
    eta: (a: Hit, b: Hit) => a.eta - b.eta || b.score - a.score,
  }[input.sort ?? "relevance"];
  hits.sort(order);

  const grouped = new Map<string, DishHit[]>();
  for (const { dish: { restaurant_id, ...dish }, eta } of hits) {
    if (!grouped.has(restaurant_id)) grouped.set(restaurant_id, []);
    grouped.get(restaurant_id)!.push({ ...dish, eta_minutes: eta });
  }
  const results = [...grouped].slice(0, input.limit ?? 5).map(([id, matching]) => {
    const { lat, lng, ...restaurant } = byId.get(id)!;
    const km = trip.get(id)!;
    return { ...restaurant, distance_km: Math.round(km * 10) / 10, travel_minutes: travelMinutes(km), matching_dishes: matching.slice(0, 4) };
  });

  const notes: string[] = [];
  const shown = results.reduce((sum, r) => sum + r.matching_dishes.length, 0);
  if (shown < hits.length) notes.push(`Showing the best ${shown} of ${hits.length} matching dishes. Add filters, raise \`limit\` or use get_menu to see others.`);
  if (match === "none") notes.push(`Nothing in ${user.city} is called that. Say so; do not substitute silently.`);
  if (match === "partial") notes.push(`No exact match in ${user.city}. These are only the closest names; tell the user before choosing one.`);
  if (hidden.allergen) notes.push(`${hidden.allergen} matching dishes hidden: ${[...hiddenReasons].join(", ")}.`);
  if (hidden.diet) notes.push(`${hidden.diet} matching dishes hidden: they do not fit a ${rules.diet} diet.`);
  if (hidden.closed) notes.push(`${hidden.closed} matching dishes hidden: the restaurant is closed.`);
  if (hidden.over_price) notes.push(`${hidden.over_price} matching dishes cost more than ${rupees(maxPrice!)}${input.max_price === undefined ? " (the profile's default budget)" : ""}.`);
  if (hidden.too_slow) notes.push(`${hidden.too_slow} matching dishes would take longer than ${input.max_eta_minutes} minutes.`);
  return { restaurants: results, match, total_dishes: hits.length, hidden, alternatives: [], notes };
}
type Hit = { dish: Dish; eta: number; score: number };

/**
 * Restaurant names mislead: "Biryani Hub 96" sells seafood. So a restaurant name only counts when the
 * query spells out at least two words of it, and never fills in for a missing dish word.
 */
function matchQuery(text: string, pool: Dish[], byId: Map<string, Restaurant>) {
  const query = tokenize(text);
  if (!query.length) return { matched: pool.map((dish) => ({ dish, relevance: 0 })), match: "exact" as const };
  const literal = tokenize(text, false);
  const entries = pool.map((dish) => {
    const r = byId.get(dish.restaurant_id)!;
    const food = new Set([...tokenize(dish.name), ...tokenize(r.cuisine)]);
    const place = new Set(tokenize(r.name, false));
    const notFood = literal.filter((_, i) => !food.has(query[i]!));
    const placeHits = notFood.filter((t) => place.has(t)).length;
    return {
      dish, isFood: notFood.length === 0, isPlace: literal.length > 1 && literal.every((t) => place.has(t)),
      isFoodAtPlace: notFood.length > 1 && placeHits === notFood.length, relevance: query.length - notFood.length + (literal.length > 1 ? placeHits : 0),
    };
  });
  for (const kind of ["isPlace", "isFood", "isFoodAtPlace"] as const) {
    const exact = entries.filter((e) => e[kind]);
    if (exact.length) return { matched: exact.map(({ dish }) => ({ dish, relevance: 0 })), match: "exact" as const };
  }
  const partial = entries.filter((e) => e.relevance > 0);
  return { matched: partial, match: partial.length ? ("partial" as const) : ("none" as const) };
}
