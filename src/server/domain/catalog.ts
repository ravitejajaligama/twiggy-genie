import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { Db, Queryable } from "../db.ts";
import { DomainError } from "./errors.ts";
import { tokenize } from "./words.ts";

/** Names reach the model, so anything that is not a plain name is rejected when the data is loaded. */
const PlainName = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N} &()'.,-]{0,59}$/u);

const RestaurantSeed = z.object({
  id: z.string().regex(/^R\d+$/), name: PlainName, city: PlainName, cuisine: PlainName, description: z.string(),
  lat: z.number(), lng: z.number(), rating: z.number(), open_hours: z.string().regex(/^\d\d:\d\d-\d\d:\d\d$/),
  is_open: z.boolean(), price_band: z.int(),
});
const DishSeed = z.object({
  id: z.string().regex(/^D\d+$/), restaurant_id: z.string(), name: PlainName, veg_type: z.enum(["veg", "egg", "nonveg"]),
  jain_friendly: z.boolean(), spice_level: z.int(), allergens: z.array(z.string().regex(/^[a-z_]+$/)),
  price: z.int().positive(), prep_minutes: z.int(), rating: z.number(),
});

export type Dish = z.infer<typeof DishSeed>;
/** `about` replaces the raw description everywhere outside this file. */
export type Restaurant = Omit<z.infer<typeof RestaurantSeed>, "description"> & { about: string; description_withheld: boolean };

export async function seedCatalog(db: Db) {
  const [existing] = await db.query("SELECT count(*)::int AS n FROM dishes");
  if (existing!.n > 0) return;
  const load = async (file: string) => JSON.parse(await readFile(new URL(`../../../data/${file}`, import.meta.url), "utf8"));
  const restaurants = z.array(RestaurantSeed).parse(await load("restaurants.json"));
  const dishes = z.array(DishSeed).parse(await load("dishes.json"));
  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO restaurants SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(id text, name text, city text, cuisine text,
         description text, lat float8, lng float8, rating float8, open_hours text, is_open bool, price_band int)
       ON CONFLICT DO NOTHING`, [JSON.stringify(restaurants)]);
    await q.query(
      `INSERT INTO dishes SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level,
         ARRAY(SELECT jsonb_array_elements_text(allergens)), price, prep_minutes, rating
       FROM jsonb_to_recordset($1::jsonb) AS d(id text, restaurant_id text, name text, veg_type text, jain_friendly bool,
         spice_level int, allergens jsonb, price int, prep_minutes int, rating float8)
       ON CONFLICT DO NOTHING`, [JSON.stringify(dishes)]);
  });
}

/**
 * Restaurant descriptions are free text written by third parties, and some carry prompt injections.
 * Instead of trying to detect bad text we rebuild the sentence from typed columns, so no
 * restaurant-authored prose can reach a model. `description_withheld` records that the original said more.
 */
function toRestaurant({ description, ...row }: any): Restaurant {
  const about = `${row.cuisine} favourites in ${row.city}, cooked fresh.`;
  return { ...row, about, description_withheld: description.trim() !== about };
}

export async function restaurantsIn(q: Queryable, city: string): Promise<Restaurant[]> {
  return (await q.query("SELECT * FROM restaurants WHERE city = $1 ORDER BY id", [city])).map(toRestaurant);
}
export async function dishesIn(q: Queryable, city: string): Promise<Dish[]> {
  return q.query<Dish>("SELECT d.* FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = $1 ORDER BY d.id", [city]);
}
let vocabulary: { food: Set<string>; place: Set<string> } | undefined;
/** Every word used in dish names and cuisines, and in restaurant names. The catalogue never changes at runtime. */
export async function menuVocabulary(q: Queryable) {
  if (vocabulary) return vocabulary;
  const food = await q.query("SELECT DISTINCT regexp_replace(name, ' \\((Regular|Large|Combo|Special)\\)$', '') AS name FROM dishes UNION SELECT DISTINCT cuisine FROM restaurants");
  const places = await q.query("SELECT name FROM restaurants");
  return (vocabulary = { food: new Set(food.flatMap((r) => tokenize(r.name))), place: new Set(places.flatMap((r) => tokenize(r.name, false))) });
}

export async function getRestaurant(q: Queryable, id: string): Promise<Restaurant> {
  const [row] = await q.query("SELECT * FROM restaurants WHERE id = $1", [id.trim().toUpperCase()]);
  if (!row) throw new DomainError("NOT_FOUND", `No restaurant has the id ${id.slice(0, 20)}.`);
  return toRestaurant(row);
}
export async function menuOf(q: Queryable, restaurantId: string): Promise<Dish[]> {
  return q.query<Dish>("SELECT * FROM dishes WHERE restaurant_id = $1 ORDER BY id", [restaurantId]);
}
export async function getDish(q: Queryable, id: string): Promise<Dish> {
  const [row] = await q.query<Dish>("SELECT * FROM dishes WHERE id = $1", [id.trim().toUpperCase()]);
  if (!row) throw new DomainError("NOT_FOUND", `No dish has the id ${id.slice(0, 20)}.`);
  return row;
}
