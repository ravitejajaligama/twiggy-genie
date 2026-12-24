import { createHash } from "node:crypto";
import type { Db, Queryable } from "../db.ts";
import { publish } from "./bus.ts";
import { getDish, getRestaurant, type Dish, type Restaurant } from "./catalog.ts";
import { DomainError } from "./errors.ts";
import { distanceKm, etaMinutes } from "./geo.ts";
import { rupees } from "./money.ts";
import { tighten, violations, type Diet, type SafetyRules } from "./safety.ts";
import { userById, type User } from "./users.ts";

/** Limits for one request, on top of the profile. They can only tighten it. */
export interface Limits { diet?: Diet; avoid_allergens?: string[]; max_total?: number }

export interface CartLine {
  dish_id: string; name: string; quantity: number; unit_price: number; line_total: number;
  spice_level: number; allergens: string[]; added_by: string;
}
export interface Cart {
  restaurant: { id: string; name: string; is_open: boolean } | null;
  items: CartLine[];
  item_count: number;
  /** Rupees, all-inclusive: the dataset has no taxes or fees, so we do not invent any. */
  total: number;
  eta_minutes: number | null;
  budget: number | null;
  over_budget: boolean;
}

const MAX_QUANTITY = 50;

/** Serialises everything that touches one user's cart, including place_order. */
export async function lockCart(q: Queryable, userId: string) {
  await q.query("INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
  await q.query("SELECT 1 FROM carts WHERE user_id = $1 FOR UPDATE", [userId]);
}

export async function loadCart(q: Queryable, user: User): Promise<{ cart: Cart; dishes: Dish[]; restaurant: Restaurant | null }> {
  const rows = await q.query<Dish & { quantity: number; added_by: string }>(
    `SELECT d.*, i.quantity, i.added_by FROM cart_items i JOIN dishes d ON d.id = i.dish_id
     WHERE i.user_id = $1 ORDER BY i.added_at, d.id`, [user.id]);
  const restaurant = rows[0] ? await getRestaurant(q, rows[0].restaurant_id) : null;
  const items = rows.map((r): CartLine => ({
    dish_id: r.id, name: r.name, quantity: r.quantity, unit_price: r.price, line_total: r.price * r.quantity,
    spice_level: r.spice_level, allergens: r.allergens, added_by: r.added_by,
  }));
  const total = items.reduce((sum, i) => sum + i.line_total, 0);
  return {
    dishes: rows, restaurant,
    cart: {
      restaurant: restaurant && { id: restaurant.id, name: restaurant.name, is_open: restaurant.is_open },
      items, total,
      item_count: items.reduce((sum, i) => sum + i.quantity, 0),
      eta_minutes: restaurant ? etaMinutes(rows.map((r) => r.prep_minutes), distanceKm(user, restaurant)) : null,
      budget: user.budget,
      over_budget: user.budget !== null && total > user.budget,
    },
  };
}

function assertSafe(dish: Dish, rules: SafetyRules) {
  const found = violations(dish, rules);
  if (!found.length) return;
  throw new DomainError(found[0]!.code, `${dish.name} (${dish.id}) is blocked: ${found.map((v) => v.reason).join("; ")}. This cannot be overridden.`,
    { dish_id: dish.id, reasons: found.map((v) => v.reason) });
}

function assertServes(restaurant: Restaurant, user: User) {
  if (restaurant.city !== user.city)
    throw new DomainError("OUT_OF_DELIVERY_AREA", `${restaurant.name} is in ${restaurant.city}; the delivery address is in ${user.city}.`);
  if (!restaurant.is_open)
    throw new DomainError("RESTAURANT_CLOSED", `${restaurant.name} is closed and is not taking orders.`, { restaurant_id: restaurant.id });
}

function assertWithin(total: number, maxTotal: number | undefined) {
  if (maxTotal !== undefined && total > maxTotal)
    throw new DomainError("OVER_MAX_TOTAL", `That makes the cart ${rupees(total)}, above the ${rupees(maxTotal)} limit for this request.`, { total, max_total: maxTotal });
}

/** Re-checks every line. Runs at preview and again at place_order, so nothing stale slips through. */
export function assertOrderable(user: User, loaded: Awaited<ReturnType<typeof loadCart>>, limits: Limits = {}) {
  if (!loaded.restaurant) throw new DomainError("CART_EMPTY", "The cart is empty.");
  assertServes(loaded.restaurant, user);
  for (const dish of loaded.dishes) assertSafe(dish, tighten(user, limits));
  assertWithin(loaded.cart.total, limits.max_total);
}

export interface AddInput extends Limits { dish_id: string; quantity?: number; replace_cart?: boolean; added_by?: string }

export async function addToCart(db: Db, userId: string, input: AddInput): Promise<Cart> {
  const quantity = input.quantity ?? 1;
  const cart = await db.tx(async (q) => {
    await lockCart(q, userId);
    const user = await userById(q, userId);
    const dish = await getDish(q, input.dish_id);
    const restaurant = await getRestaurant(q, dish.restaurant_id);
    assertSafe(dish, tighten(user, input)); // safety first: it is the most important thing to report
    assertServes(restaurant, user);

    const before = await loadCart(q, user);
    if (before.restaurant && before.restaurant.id !== restaurant.id) {
      if (!input.replace_cart)
        throw new DomainError("DIFFERENT_RESTAURANT",
          `The cart has items from ${before.restaurant.name}. One order is one restaurant: ask the user, then retry with replace_cart to start over with ${restaurant.name}.`,
          { current_restaurant: before.restaurant.name });
      await q.query("DELETE FROM cart_items WHERE user_id = $1", [userId]);
    }
    const addedBy = input.added_by ?? "";
    const [line] = await q.query(
      `INSERT INTO cart_items AS c (user_id, dish_id, added_by, quantity) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, dish_id, added_by) DO UPDATE SET quantity = c.quantity + $4
       WHERE c.quantity + $4 <= ${MAX_QUANTITY} RETURNING quantity`, [userId, dish.id, addedBy, quantity]);
    if (!line) throw new DomainError("QUANTITY_LIMIT", `At most ${MAX_QUANTITY} of one dish per order.`);
    await q.query("UPDATE carts SET restaurant_id = $2 WHERE user_id = $1", [userId, restaurant.id]);
    const after = (await loadCart(q, user)).cart;
    assertWithin(after.total, input.max_total); // rolls the insert back
    return after;
  });
  publish(userId, { type: "cart" });
  return cart;
}

/** Sets the exact quantity of a dish already in the cart. 0 removes it. */
export async function setQuantity(db: Db, userId: string, input: Limits & { dish_id: string; quantity: number; added_by?: string }): Promise<Cart> {
  const cart = await db.tx(async (q) => {
    await lockCart(q, userId);
    const user = await userById(q, userId);
    const dish = await getDish(q, input.dish_id);
    const key = [userId, dish.id, input.added_by ?? ""];
    const where = "WHERE user_id = $1 AND dish_id = $2 AND added_by = $3";
    if (input.quantity > 0) assertSafe(dish, tighten(user, input));
    const changed = input.quantity > 0
      ? await q.query(`UPDATE cart_items SET quantity = $4 ${where} RETURNING dish_id`, [...key, input.quantity])
      : await q.query(`DELETE FROM cart_items ${where} RETURNING dish_id`, key);
    if (!changed.length) throw new DomainError("NOT_FOUND", `${dish.name} is not in the cart.`);
    const after = (await loadCart(q, user)).cart;
    if (input.quantity > 0) assertWithin(after.total, input.max_total);
    return after;
  });
  publish(userId, { type: "cart" });
  return cart;
}

export async function clearCart(db: Db, userId: string): Promise<Cart> {
  await db.query("DELETE FROM cart_items WHERE user_id = $1", [userId]);
  publish(userId, { type: "cart" });
  return viewCart(db, userId);
}

export const viewCart = async (q: Queryable, userId: string) => (await loadCart(q, await userById(q, userId))).cart;

/** Fingerprint of everything the user agreed to when they saw the preview. */
export function cartHash(user: User, cart: Cart): string {
  const lines = cart.items.map((i) => [i.dish_id, i.added_by, i.quantity, i.unit_price].join("|")).sort();
  return createHash("sha256").update(JSON.stringify([cart.restaurant?.id, lines, user.address_line, user.lat, user.lng])).digest("hex");
}
