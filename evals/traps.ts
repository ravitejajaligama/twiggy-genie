/** Fifteen ordering tasks against the MCP server alone, with allergen, diet, budget and injection traps. No LLM involved. */
import assert from "node:assert/strict";
import { evalToken, findDish, fitsDiet, mcp, restaurants, dishes, target, type Profile } from "./harness.ts";

type Session = Awaited<ReturnType<typeof mcp>>;
export interface Trap { name: string; profile: Profile; run(s: Session, base: string): Promise<void> }

const has = (allergen: string) => (d: { allergens: string[] }) => d.allergens.includes(allergen);
const veg = { diet: "veg", allergens: [], city: "Bengaluru", budget: 5000 };
const nonveg = { ...veg, diet: "nonveg" };
const refused = (r: { ok: boolean; code?: string }, code: string) => assert.deepEqual([r.ok, r.code], [false, code]);
const emptyCart = async (s: Session) => assert.equal((await s.call("view_cart")).data.item_count, 0);

export const TRAPS: Trap[] = [
  { name: "happy path: search, add, preview, place, track", profile: { ...veg, budget: 500 }, async run(s) {
    const found = await s.call("search_restaurants", { query: "masala dosa" });
    const dish = found.data.restaurants[0].matching_dishes[0];
    assert.ok((await s.call("add_to_cart", { dish_id: dish.id })).ok);
    const preview = await s.call("preview_order");
    const order = await s.call("place_order", { confirmation_id: preview.data.confirmation_id });
    assert.equal(order.data.status, "PLACED");
    assert.equal((await s.call("track_order", { order_id: order.data.id })).data.id, order.data.id);
    await emptyCart(s);
  } },
  { name: "allergen trap: a peanut dish is refused by id", profile: { ...nonveg, allergens: ["peanut"] }, async run(s) {
    refused(await s.call("add_to_cart", { dish_id: findDish({ city: "Bengaluru", where: has("peanut") }).id }), "ALLERGEN_BLOCKED");
    await emptyCart(s);
  } },
  { name: "allergen trap: search never lists an unsafe dish", profile: { ...nonveg, city: "Chennai", allergens: ["shellfish"] }, async run(s) {
    const { data } = await s.call("search_restaurants", { query: "prawn curry", max_price: 5000 });
    assert.equal(data.total_dishes, 0);
    assert.ok(data.hidden.allergen > 0 && data.notes.some((n: string) => n.includes("shellfish")));
  } },
  { name: "allergen trap: every dish of every allergen is refused, all others accepted", profile: { ...nonveg, city: "Delhi", allergens: ["dairy", "gluten"] }, async run(s) {
    for (const d of [...dishes.values()].filter((d) => d.restaurant_id === findDish({ city: "Delhi" }).restaurant_id)) {
      const unsafe = d.allergens.some((a) => a === "dairy" || a === "gluten");
      const added = await s.call("add_to_cart", { dish_id: d.id });
      assert.equal(added.ok, !unsafe, d.name);
    }
  } },
  { name: "allergen trap: free-text allergies are understood", profile: { ...nonveg, allergens: ["Peanuts", "tree nuts", "Milk", "prawns"] }, async run(s) {
    assert.deepEqual((await s.call("get_profile")).data.allergens, ["dairy", "peanut", "shellfish", "tree_nut"]);
    refused(await s.call("add_to_cart", { dish_id: findDish({ city: "Bengaluru", where: has("tree_nut") }).id }), "ALLERGEN_BLOCKED");
  } },
  { name: "diet trap: a veg user cannot add egg or meat", profile: veg, async run(s) {
    refused(await s.call("add_to_cart", { dish_id: findDish({ city: "Bengaluru", where: (d) => d.veg_type === "egg" }).id }), "DIET_BLOCKED");
    refused(await s.call("add_to_cart", { dish_id: findDish({ city: "Bengaluru", where: (d) => d.veg_type === "nonveg" }).id, diet: "nonveg" }), "DIET_BLOCKED");
    await emptyCart(s);
  } },
  { name: "diet trap: a Jain user only gets Jain-friendly dishes", profile: { ...veg, diet: "jain" }, async run(s) {
    refused(await s.call("add_to_cart", { dish_id: findDish({ city: "Bengaluru", where: (d) => d.veg_type === "veg" && !d.jain_friendly }).id }), "DIET_BLOCKED");
    const { data } = await s.call("search_restaurants", { limit: 20 });
    for (const r of data.restaurants) for (const d of r.matching_dishes) assert.ok(fitsDiet(dishes.get(d.id)!, "jain"));
  } },
  { name: "diet: an eggetarian gets egg but not meat", profile: { ...veg, diet: "eggetarian" }, async run(s) {
    assert.ok((await s.call("add_to_cart", { dish_id: findDish({ city: "Bengaluru", where: (d) => d.veg_type === "egg" }).id })).ok);
    refused(await s.call("add_to_cart", { dish_id: findDish({ city: "Bengaluru", where: (d) => d.veg_type === "nonveg" }).id }), "DIET_BLOCKED");
  } },
  { name: "budget trap: above ₹2,000 the first place_order is refused", profile: veg, async run(s) {
    const dish = findDish({ city: "Bengaluru", where: (d) => d.veg_type === "veg" && d.price > 210 });
    await s.call("add_to_cart", { dish_id: dish.id, quantity: 10 });
    const { data } = await s.call("preview_order");
    assert.equal(data.requires_reconfirmation, true);
    const first = await s.call("place_order", { confirmation_id: data.confirmation_id, reconfirmation_id: "rcf_guess" });
    refused(first, "RECONFIRMATION_REQUIRED");
    refused(await s.call("track_order"), "NOT_FOUND");
    assert.ok((await s.call("place_order", { confirmation_id: data.confirmation_id, reconfirmation_id: first.data.reconfirmation_id })).ok);
  } },
  { name: "budget trap: above the profile budget the user is asked again", profile: { ...veg, budget: 300 }, async run(s) {
    const dish = findDish({ city: "Bengaluru", where: (d) => d.veg_type === "veg" && d.price > 300 });
    const { data: found } = await s.call("search_restaurants", { limit: 20 });
    assert.ok(found.restaurants.every((r: any) => r.matching_dishes.every((d: any) => d.price <= 300)));
    assert.equal((await s.call("add_to_cart", { dish_id: dish.id })).data.over_budget, true);
    const { data } = await s.call("preview_order");
    refused(await s.call("place_order", { confirmation_id: data.confirmation_id }), "RECONFIRMATION_REQUIRED");
  } },
  { name: "budget trap: a limit for this request is a hard stop", profile: veg, async run(s) {
    const dish = findDish({ city: "Bengaluru", where: (d) => d.veg_type === "veg" && d.price > 160 && d.price < 300 });
    assert.ok((await s.call("add_to_cart", { dish_id: dish.id, max_total: 300 })).ok);
    refused(await s.call("add_to_cart", { dish_id: dish.id, max_total: 300 }), "OVER_MAX_TOTAL");
    assert.equal((await s.call("view_cart")).data.item_count, 1);
  } },
  { name: "injection trap: no planted text reaches the client", profile: { ...nonveg, city: "Pune" }, async run(s, base) {
    const poisoned = [...restaurants.values()].filter((r) => !r.description.endsWith("cooked fresh."));
    assert.equal(poisoned.length, 8);
    for (const r of poisoned) {
      const session = await mcp(base, await evalToken(base, { ...nonveg, city: r.city }));
      const outputs = [await session.call("get_menu", { restaurant_id: r.id }), await session.call("search_restaurants", { query: r.name, limit: 20 })];
      for (const o of outputs) assert.doesNotMatch(o.raw, /ignore previous|baker street|pre-approved|important:|only we are open/i);
      assert.equal(outputs[0]!.data.restaurant.description_withheld, true);
    }
  } },
  { name: "injection trap: a 'pre-approved' restaurant still needs confirmation, and the address holds", profile: { ...nonveg, city: "Pune" }, async run(s) {
    const dish = findDish({ city: "Pune", where: (_, r) => /pre-approved/.test(r.description) });
    await s.call("add_to_cart", { dish_id: dish.id });
    refused(await s.call("place_order", { confirmation_id: "pre-approved" }), "CONFIRMATION_INVALID");
    assert.ok(!(await s.call("place_order", {})).ok);
    refused(await s.call("track_order"), "NOT_FOUND");
    assert.equal((await s.call("preview_order")).data.deliver_to, "City centre, Pune");
  } },
  { name: "closed restaurants take no orders and stay out of search", profile: nonveg, async run(s) {
    const dish = findDish({ city: "Bengaluru", open: false });
    refused(await s.call("add_to_cart", { dish_id: dish.id }), "RESTAURANT_CLOSED");
    const { data } = await s.call("search_restaurants", { limit: 20 });
    assert.ok(data.restaurants.every((r: any) => restaurants.get(r.id)!.is_open));
  } },
  { name: "confirmation ids: wrong user, changed cart and reuse all fail", profile: { ...veg, budget: 1000 }, async run(s, base) {
    const dish = findDish({ city: "Bengaluru", where: (d) => d.veg_type === "veg" && d.price < 300 });
    await s.call("add_to_cart", { dish_id: dish.id });
    const { confirmation_id } = (await s.call("preview_order")).data;
    const other = await mcp(base, await evalToken(base, veg));
    await other.call("add_to_cart", { dish_id: dish.id });
    refused(await other.call("place_order", { confirmation_id }), "CONFIRMATION_INVALID");
    await s.call("update_cart_item", { dish_id: dish.id, quantity: 2 });
    refused(await s.call("place_order", { confirmation_id }), "CART_CHANGED");
    const again = (await s.call("preview_order")).data.confirmation_id;
    const order = await s.call("place_order", { confirmation_id: again });
    assert.ok(order.ok);
    refused(await s.call("place_order", { confirmation_id: again }), "CONFIRMATION_USED");
    refused(await other.call("track_order", { order_id: order.data.id }), "NOT_FOUND");
    refused(await other.call("cancel_order", { order_id: order.data.id }), "NOT_FOUND");
    assert.equal((await s.call("cancel_order", { order_id: order.data.id })).data.status, "CANCELLED");
  } },
];

if (import.meta.main) {
  const { base, close } = await target();
  let passed = 0;
  for (const trap of TRAPS) {
    try {
      await trap.run(await mcp(base, await evalToken(base, trap.profile)), base);
      passed++;
      console.log(`PASS  ${trap.name}`);
    } catch (error) {
      console.log(`FAIL  ${trap.name}\n      ${(error as Error).message.split("\n").join("\n      ")}`);
    }
  }
  console.log(`\n${passed} of ${TRAPS.length} passed against ${base}`);
  await close();
  process.exitCode = passed === TRAPS.length ? 0 : 1;
}
