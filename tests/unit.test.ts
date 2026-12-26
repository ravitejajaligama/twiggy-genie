import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { distanceKm, etaMinutes, travelMinutes } from "../src/server/domain/geo.ts";
import { normalizeAllergens, normalizeDiet, tighten, violations, type SafetyDish } from "../src/server/domain/safety.ts";
import { mealSlot } from "../src/server/domain/suggestions.ts";
import { codeOf, readWeather } from "../src/server/domain/weather.ts";
import { decide, isPlainYes, readLimits, replyLanguage, weatherIn } from "../src/server/genie/understand.ts";

const dish = (d: Partial<SafetyDish>): SafetyDish => ({ name: "Plain Rice", veg_type: "veg", jain_friendly: true, allergens: [], ...d });

describe("safety", () => {
  test("diets", () => {
    const allowed = (diet: any, d: Partial<SafetyDish>) => violations(dish(d), { diet, allergens: [] }).length === 0;
    assert.deepEqual(["jain", "veg", "eggetarian", "nonveg"].map((x) => allowed(x, { jain_friendly: false })), [false, true, true, true]);
    assert.deepEqual(["jain", "veg", "eggetarian", "nonveg"].map((x) => allowed(x, { veg_type: "egg", jain_friendly: false })), [false, false, true, true]);
    assert.deepEqual(["jain", "veg", "eggetarian", "nonveg"].map((x) => allowed(x, { veg_type: "nonveg", jain_friendly: false })), [false, false, false, true]);
  });
  test("a mislabelled dish is caught by its name", () => {
    assert.equal(violations(dish({ name: "Peanut Chikki" }), { diet: "nonveg", allergens: ["peanut"] }).length, 1);
    assert.equal(violations(dish({ name: "Prawn Curry" }), { diet: "nonveg", allergens: ["shellfish"] }).length, 1);
    assert.equal(violations(dish({ name: "Eggless Cake" }), { diet: "nonveg", allergens: ["egg"] }).length, 0);
    assert.equal(violations(dish({ name: "Mushroom Fry" }), { diet: "nonveg", allergens: ["mushroom"] }).length, 1);
  });
  test("names people use for allergens and diets", () => {
    assert.deepEqual(normalizeAllergens(["Nuts"]), ["peanut", "tree_nut"]);
    assert.deepEqual(normalizeAllergens(["tree nuts", "Lactose", "eggs", "none", ""]), ["dairy", "egg", "tree_nut"]);
    assert.equal(normalizeDiet("Non-Veg"), "nonveg");
    assert.equal(normalizeDiet("keto"), undefined);
  });
  test("a request can tighten the profile but not loosen it", () => {
    assert.equal(tighten({ diet: "veg", allergens: ["soy"] }, { diet: "nonveg", avoid_allergens: ["egg"] }).diet, "veg");
    assert.deepEqual(tighten({ diet: "veg", allergens: ["soy"] }, { avoid_allergens: ["egg"] }).allergens, ["egg", "soy"]);
    assert.equal(tighten({ diet: "nonveg", allergens: [] }, { diet: "jain" }).diet, "jain");
  });
});

test("delivery time is the slowest dish plus travel", () => {
  const mgRoad = { lat: 12.9756, lng: 77.6068 }, whitefield = { lat: 12.9698, lng: 77.75 };
  const km = distanceKm(mgRoad, whitefield);
  assert.ok(km > 15 && km < 16);
  assert.equal(travelMinutes(5), 16);
  assert.equal(etaMinutes([10, 25, 15], 5), 41);
});

describe("reading a message", () => {
  const allergens = (t: string) => readLimits(t).avoid_allergens;
  test("allergies", () => {
    assert.deepEqual(allergens("spicy, no peanuts, I am vegetarian"), ["peanut"]);
    assert.deepEqual(allergens("I'm allergic to soy and eggs"), ["egg", "soy"]);
    assert.deepEqual(allergens("without dairy or gluten please"), ["dairy", "gluten"]);
    assert.deepEqual(allergens("jain food, gluten free"), ["gluten"]);
    assert.deepEqual(allergens("no tree nuts"), ["tree_nut"]);
    assert.deepEqual(allergens("mujhe peanut se allergy hai"), ["peanut"]);
    assert.deepEqual(allergens("peanut nahi chahiye"), ["peanut"]);
    assert.deepEqual(allergens("no paneer, something else"), []); // a taste, not an allergy
    assert.deepEqual(allergens("egg fried rice please"), []);
  });
  test("money and time", () => {
    assert.equal(readLimits("under ₹300 in 30 minutes").max_total, 300);
    assert.equal(readLimits("under 30 minutes").max_total, undefined);
    assert.equal(readLimits("under 30 minutes").max_eta_minutes, 30);
    assert.equal(readLimits("300 ke andar").max_total, 300);
    assert.equal(readLimits("budget is 1,500").max_total, 1500);
    assert.equal(readLimits("under 200 each").max_total, undefined);
    assert.equal(readLimits("order 10 biryanis").max_total, undefined);
  });
  test("diet, and whether it is about the person", () => {
    assert.deepEqual([readLimits("I'm vegetarian").diet, readLimits("I'm vegetarian").dietIsPersonal], ["veg", true]);
    assert.deepEqual([readLimits("a veg thali").diet, readLimits("a veg thali").dietIsPersonal], ["veg", false]);
    assert.equal(readLimits("non-veg thali").diet, undefined);
    assert.deepEqual([readLimits("something vegan").diet, allergens("something vegan")], ["veg", ["dairy"]]);
  });
  test("a plain yes", () => {
    for (const t of ["yes", "Yes!", "ok", "haan kar do", "go ahead", "Yes, order it", "theek hai", "sure, place the order"]) assert.ok(isPlainYes(t), t);
    for (const t of ["yes but make it two", "no", "yes?", "ok add a dosa", "don't order", "yesterday's order", "yes and swap the rice", "haan lekin kam teekha", "is it ok", "yes 2 more"]) assert.ok(!isPlainYes(t), t);
  });
  test("ask or act", () => {
    const fresh = { cartEmpty: true, hasHistory: false };
    for (const t of ["something nice", "make it two", "I'm hungry", "order food", "kuch accha khana hai", "the second one"]) assert.equal(decide(t, fresh).action, "ask", t);
    for (const t of ["something spicy", "pizza", "a dessert under 150", "I want prawn curry", "order from Spice House 7"]) assert.equal(decide(t, fresh).action, "act", t);
    assert.equal(decide("make it two", { cartEmpty: false, hasHistory: true }).action, "act");
  });
  test("the reply language follows the user, not the food", () => {
    assert.match(replyLanguage(["chicken biryani for two"]), /^English/);
    assert.match(replyLanguage(["kuch teekha chahiye"]), /^Hinglish/);
    assert.match(replyLanguage(["yes", "kuch teekha chahiye"]), /^Hinglish/); // a bare yes keeps the language
    assert.match(replyLanguage(["yes", "a dessert under 150"]), /^English/);
    assert.match(replyLanguage(["मुझे डोसा चाहिए"]), /^Hindi/);
  });
  test("meal times use Indian time", () => {
    assert.equal(mealSlot(new Date("2026-12-25T03:00:00Z")).slot, "breakfast"); // 08:30 IST
    assert.equal(mealSlot(new Date("2026-12-25T15:00:00Z")).slot, "dinner"); // 20:30 IST
  });
});

test("weather codes and weather words", () => {
  assert.deepEqual(readWeather(63, 24.4), { condition: "rain", temperature_c: 24, mood: "rain", source: "Open-Meteo" });
  assert.deepEqual(["Light Rain Shower", "Thundery outbreaks", "Haze", "Partly cloudy", "Sunny"].map(codeOf), [63, 95, 45, 3, 0]);
  assert.equal(readWeather(95, 30).mood, "rain");
  assert.equal(readWeather(0, 35).mood, "hot");
  assert.equal(readWeather(3, 15).mood, "cold");
  assert.equal(readWeather(1, 26).mood, null);
  assert.equal(weatherIn("it's raining, suggest something"), "rain");
  assert.equal(weatherIn("bahut garmi hai yaar"), "hot");
  assert.equal(weatherIn("hot and spicy noodles"), undefined);
});
