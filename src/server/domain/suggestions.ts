import type { Queryable } from "../db.ts";
import { dishesIn, restaurantsIn } from "./catalog.ts";
import { search, type SearchInput } from "./search.ts";
import type { User } from "./users.ts";
import type { Mood, Weather, WeatherOf } from "./weather.ts";

export interface Suggestion { dish_id: string; name: string; price: number; spice_level: number; eta_minutes: number; restaurant: string; cuisine: string }
export interface Suggestions { meal_time: string; weather: Omit<Weather, "mood"> | null; reason: string; picks: Suggestion[] }
export type SuggestInput = Pick<SearchInput, "diet" | "avoid_allergens" | "max_price" | "max_eta_minutes" | "min_spice" | "max_spice"> & { weather?: Mood };

export function mealSlot(now = new Date()): { slot: string; cuisines: string[] } {
  const hour = Number(new Intl.DateTimeFormat("en-IN", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(now));
  if (hour >= 5 && hour < 11) return { slot: "breakfast", cuisines: ["South Indian"] };
  if (hour >= 11 && hour < 16) return { slot: "lunch", cuisines: ["Healthy", "North Indian", "South Indian"] };
  if (hour >= 16 && hour < 19) return { slot: "evening snack", cuisines: ["Street Food"] };
  if (hour >= 19 && hour < 23) return { slot: "dinner", cuisines: ["Biryani", "North Indian", "Chinese"] };
  return { slot: "late-night bite", cuisines: ["Desserts", "Street Food"] };
}

/** Not every city has every cuisine open, so each list goes on a little. */
const WEATHER_FOOD: Record<Mood, { cuisines: string[]; reason: string }> = {
  rain: { cuisines: ["Street Food", "Chinese", "South Indian", "Biryani"], reason: "rainy weather, so hot food first" },
  hot: { cuisines: ["Healthy", "Desserts"], reason: "a hot day, so light and cool food first" },
  cold: { cuisines: ["North Indian", "Biryani", "South Indian"], reason: "cold weather, so warm and hearty food first" },
};

/** Three different dishes for this moment: weather first, then time of day, always inside the user's limits. */
export async function suggestNow(q: Queryable, user: User, weatherOf: WeatherOf, input: SuggestInput = {}): Promise<Suggestions> {
  const { weather: stated, ...limits } = input;
  const [weather, restaurants, dishes] = await Promise.all([weatherOf(user.city), restaurantsIn(q, user.city), dishesIn(q, user.city)]);
  const { slot, cuisines } = mealSlot();
  const mood = stated ?? weather?.mood; // what the user sees out of the window beats the forecast
  const forWeather = mood ? WEATHER_FOOD[mood] : undefined;

  const picks: Suggestion[] = [];
  const add = (cuisine: string | undefined, atMost: number) => {
    let added = 0;
    for (const r of search(user, { ...limits, cuisine, limit: 20 }, restaurants, dishes).restaurants)
      for (const d of r.matching_dishes) {
        if (added === atMost || picks.length === 3) return;
        if (picks.some((p) => baseName(p.name) === baseName(d.name))) continue;
        picks.push({ dish_id: d.id, name: d.name, price: d.price, spice_level: d.spice_level, eta_minutes: d.eta_minutes, restaurant: r.name, cuisine: r.cuisine });
        added++;
      }
  };
  const wanted = [...new Set([...(forWeather?.cuisines ?? []), ...cuisines])];
  for (const cuisine of wanted) add(cuisine, 1);
  for (const cuisine of wanted) add(cuisine, 3);
  add(undefined, 3);

  return {
    meal_time: slot, weather: weather && { condition: weather.condition, temperature_c: weather.temperature_c, source: weather.source },
    reason: [`It is time for ${slot === "breakfast" || slot === "lunch" || slot === "dinner" ? slot : `${/^[aeiou]/.test(slot) ? "an" : "a"} ${slot}`}`, forWeather?.reason].filter(Boolean).join(", with "),
    picks,
  };
}
const baseName = (name: string) => name.replace(/ \(.*\)$/, "");
