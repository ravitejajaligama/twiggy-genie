import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { evalToken, findDish, mcp } from "../evals/harness.ts";
import { TRAPS } from "../evals/traps.ts";
import { testServer } from "./helpers.ts";

let server: Awaited<ReturnType<typeof testServer>>;
before(async () => { server = await testServer(); });
after(() => server.close());
const veg = { diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 };

describe("the fifteen trap tasks", () => {
  for (const trap of TRAPS) test(trap.name, async () => trap.run(await mcp(server.url, await evalToken(server.url, trap.profile)), server.url));
});

test("a missing or wrong bearer token gets 401", async () => {
  for (const headers of [{}, { Authorization: "Bearer twg_wrong" }, { Cookie: "twiggy_session=x" }])
    assert.equal((await fetch(`${server.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", ...headers } as any, body: "{}" })).status, 401);
});

test("every tool has a description and typed input and output", async () => {
  const { client } = await mcp(server.url, await evalToken(server.url, veg));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const required of ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"]) assert.ok(names.includes(required), required);
  for (const t of tools) assert.ok(t.description && t.inputSchema.type === "object" && t.outputSchema?.type === "object", t.name);
  assert.deepEqual(tools.find((t) => t.name === "place_order")!.inputSchema.required, ["confirmation_id"]);
});

test("the ids from the dataset README work", async () => {
  const s = await mcp(server.url, await evalToken(server.url, veg));
  assert.equal((await s.call("get_menu", { restaurant_id: "R001" })).data.dishes.length, 25);
  assert.equal((await s.call("add_to_cart", { dish_id: "D0001" })).data.total, 343);
});

test("an expired confirmation id is refused", async () => {
  const s = await mcp(server.url, await evalToken(server.url, veg));
  await s.call("add_to_cart", { dish_id: "D0001" });
  const { confirmation_id } = (await s.call("preview_order")).data;
  await server.db.query("UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id = $1", [confirmation_id]);
  assert.equal((await s.call("place_order", { confirmation_id })).code, "CONFIRMATION_EXPIRED");
});

test("two place_order calls at once create one order", async () => {
  const s = await mcp(server.url, await evalToken(server.url, veg));
  await s.call("add_to_cart", { dish_id: "D0001" });
  const { confirmation_id } = (await s.call("preview_order")).data;
  const results = await Promise.all([1, 2, 3].map(() => s.call("place_order", { confirmation_id })));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal((await s.call("get_order_history")).data.orders.length, 1);
});

test("an allergy added after the preview still blocks the order", async () => {
  const token = await evalToken(server.url, veg);
  const s = await mcp(server.url, token);
  await s.call("add_to_cart", { dish_id: findDish({ city: "Bengaluru", where: (d) => d.veg_type === "veg" && d.allergens.includes("dairy") }).id });
  const { confirmation_id } = (await s.call("preview_order")).data;
  await fetch(`${server.url}/api/me/profile`, { method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ ...veg, allergens: ["dairy"] }) });
  assert.equal((await s.call("place_order", { confirmation_id })).code, "ALLERGEN_BLOCKED");
});

test("one cart, one restaurant, unless the user agrees to start over", async () => {
  const s = await mcp(server.url, await evalToken(server.url, veg));
  await s.call("add_to_cart", { dish_id: "D0001" });
  const other = findDish({ city: "Bengaluru", where: (d) => d.restaurant_id !== "R001" && d.veg_type === "veg" });
  assert.equal((await s.call("add_to_cart", { dish_id: other.id })).code, "DIFFERENT_RESTAURANT");
  assert.equal((await s.call("add_to_cart", { dish_id: other.id, replace_cart: true })).data.item_count, 1);
  assert.equal((await s.call("add_to_cart", { dish_id: findDish({ city: "Pune", where: (d) => d.veg_type === "veg" }).id })).code, "OUT_OF_DELIVERY_AREA");
});
