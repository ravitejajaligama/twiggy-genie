import type { Db, Queryable } from "../db.ts";
import { addToCart, viewCart } from "./cart.ts";
import { getRestaurant, menuOf } from "./catalog.ts";
import { DomainError } from "./errors.ts";
import { violations } from "./safety.ts";
import { newId, userById } from "./users.ts";

/** A share link lets friends add to the owner's cart. They can never preview, order or see the profile. */
export async function createGroupLink(db: Db, userId: string) {
  const cart = await viewCart(db, userId);
  if (!cart.restaurant) throw new DomainError("CART_EMPTY", "Add at least one dish first: it decides which restaurant your friends order from.");
  const code = newId("grp", 16);
  await db.query("DELETE FROM group_links WHERE user_id = $1 OR expires_at < now()", [userId]);
  await db.query("INSERT INTO group_links (code, user_id, expires_at) VALUES ($1, $2, now() + interval '2 hours')", [code, userId]);
  return { code };
}

async function ownerOf(q: Queryable, code: string) {
  const [link] = await q.query("SELECT user_id FROM group_links WHERE code = $1 AND expires_at > now()", [code]);
  if (!link) throw new DomainError("NOT_FOUND", "This group link has expired.");
  return userById(q, link.user_id);
}

export async function groupView(db: Db, code: string) {
  const owner = await ownerOf(db, code);
  const cart = await viewCart(db, owner.id);
  if (!cart.restaurant) throw new DomainError("CART_EMPTY", "This group order is finished or its cart was emptied.");
  const restaurant = await getRestaurant(db, cart.restaurant.id);
  const menu = await menuOf(db, restaurant.id);
  return {
    host: owner.name.split(" ")[0], restaurant: { name: restaurant.name, cuisine: restaurant.cuisine },
    items: cart.items.map(({ name, quantity, added_by }) => ({ name, quantity, added_by })),
    // The owner's limits apply to every item. Friends see what is available, not why the rest is missing.
    menu: menu.filter((d) => !violations(d, owner).length).map(({ id, name, price, veg_type, spice_level }) => ({ id, name, price, veg_type, spice_level })),
  };
}

export async function groupAdd(db: Db, code: string, input: { guest: string; dish_id: string; quantity: number }) {
  const owner = await ownerOf(db, code);
  const cart = await viewCart(db, owner.id);
  if (!cart.restaurant) throw new DomainError("CART_EMPTY", "This group order is finished or its cart was emptied.");
  const menu = await menuOf(db, cart.restaurant.id);
  const dish = menu.find((d) => d.id === input.dish_id);
  if (!dish || violations(dish, owner).length) throw new DomainError("NOT_FOUND", "That dish is not available in this group order.");
  await addToCart(db, owner.id, { dish_id: dish.id, quantity: input.quantity, added_by: input.guest });
  return groupView(db, code);
}
