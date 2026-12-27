import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { api, evalToken, findDish, restaurants } from "../evals/harness.ts";
import { testServer } from "./helpers.ts";

let server: Awaited<ReturnType<typeof testServer>>;
before(async () => { server = await testServer(); });
after(() => server.close());
const post = (path: string, body: unknown, headers = {}) => fetch(server.url + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const veg = { diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 };

test("sign up, log in, log out", async () => {
  const account = { name: "Asha", email: "Asha@Example.test", password: "long enough", profile: { ...veg, address_line: "12 Residency Road" } };
  const created = await post("/api/auth/signup", account);
  assert.equal(created.status, 201);
  const cookie = created.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.equal((await post("/api/auth/signup", account)).status, 409);
  assert.equal((await post("/api/auth/login", { email: account.email, password: "wrong password" })).status, 401);
  assert.equal((await post("/api/auth/login", { email: "nobody@example.test", password: "wrong password" })).status, 401);
  const session = (await post("/api/auth/login", { email: "asha@example.test", password: account.password })).headers.get("set-cookie")!.split(";")[0]!;
  const me = await fetch(`${server.url}/api/me`, { headers: { Cookie: session } });
  const text = await me.text();
  assert.equal(me.status, 200);
  assert.doesNotMatch(text, /password/);
  await post("/api/auth/logout", {}, { Cookie: session });
  assert.equal((await fetch(`${server.url}/api/me`, { headers: { Cookie: session } })).status, 401);
  const stored = await server.db.query("SELECT password_hash FROM users WHERE email = 'asha@example.test'");
  assert.doesNotMatch(stored[0]!.password_hash, /long enough/);
});

test("bad profiles are refused with a reason", async () => {
  for (const bad of [{ ...veg, diet: "keto" }, { ...veg, city: "Paris" }, { ...veg, budget: -5 }, {}]) {
    const res = await post("/api/eval/token", bad);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, "INVALID_INPUT");
  }
  assert.equal((await fetch(`${server.url}/api/eval/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{oops" })).status, 400);
});

test("search filters agree with the raw data", async () => {
  const token = await evalToken(server.url, { ...veg, diet: "nonveg", budget: undefined });
  const r = await api(server.url, token, "/api/restaurants?cuisine=North%20Indian&max_price=300&min_rating=4&max_eta_minutes=45&limit=20&sort=price");
  assert.ok(r.restaurants.length > 0);
  for (const found of r.restaurants) {
    const raw = restaurants.get(found.id)!;
    assert.ok(raw.cuisine === "North Indian" && raw.is_open && raw.city === "Bengaluru" && found.rating >= 4);
    for (const d of found.matching_dishes) assert.ok(d.price <= 300 && d.eta_minutes <= 45 && d.eta_minutes === d.prep_minutes + found.travel_minutes);
  }
  const strict = await api(server.url, token, "/api/restaurants?max_eta_minutes=5");
  assert.equal(strict.total_dishes, 0);
});

test("a restaurant's name does not stand in for a dish", async () => {
  // Regression for eval #15: Delhi has no chicken biryani, but it has chicken at a place called "Biryani ...".
  const token = await evalToken(server.url, { ...veg, diet: "nonveg", city: "Delhi" });
  assert.equal((await api(server.url, token, "/api/restaurants?query=chicken%20biryani")).match, "partial");
  const missing = await api(server.url, await evalToken(server.url, veg), "/api/restaurants?query=Spice%20House%207");
  assert.equal(missing.match, "partial");
});

test("the simulator walks the whole lifecycle and closes the cancel window", async () => {
  const token = await evalToken(server.url, veg);
  await api(server.url, token, "/api/cart/items", { method: "POST", body: { dish_id: "D0001" } });
  const { confirmation_id } = await api(server.url, token, "/api/orders/preview", { method: "POST" });
  const order = await api(server.url, token, "/api/orders", { method: "POST", body: { confirmation_id } });
  const rewind = async (seconds: number) => { // pretend the order was placed earlier
    await server.db.query("UPDATE orders SET next_at = next_at - $2 * interval '1 second', placed_at = placed_at - $2 * interval '1 second' WHERE id = $1", [order.id, seconds]);
    await server.db.query("UPDATE order_events SET at = at - $2 * interval '1 second' WHERE order_id = $1", [order.id, seconds]);
  };
  await rewind(65);
  assert.equal((await api(server.url, token, `/api/orders/${order.id}`)).status, "PREPARING");
  assert.equal((await api(server.url, token, `/api/orders/${order.id}/cancel`, { method: "POST" })).error.code, "CANNOT_CANCEL");
  await rewind(500);
  const done = await api(server.url, token, `/api/orders/${order.id}`);
  assert.deepEqual(done.timeline.map((t: any) => t.status), ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
});

test("friends add to a group order within the owner's limits, and nothing more", async () => {
  const token = await evalToken(server.url, { ...veg, allergens: ["dairy"] });
  assert.equal((await api(server.url, token, "/api/group", { method: "POST" })).error.code, "CART_EMPTY");
  await api(server.url, token, "/api/cart/items", { method: "POST", body: { dish_id: "D0001" } });
  const { code } = await api(server.url, token, "/api/group", { method: "POST" });
  const view = await (await fetch(`${server.url}/api/group/${code}`)).json();
  assert.ok(view.menu.every((d: any) => d.veg_type === "veg"));
  assert.doesNotMatch(JSON.stringify(view), /dairy|address/);
  const added = await (await post(`/api/group/${code}/items`, { guest: "Ravi", dish_id: view.menu[1].id })).json();
  assert.ok(added.items.some((i: any) => i.added_by === "Ravi"));
  const meat = findDish({ city: "Bengaluru", where: (d) => d.restaurant_id === "R001" && d.veg_type === "nonveg" });
  assert.equal((await post(`/api/group/${code}/items`, { guest: "Ravi", dish_id: meat.id })).status, 404);
  assert.equal((await post(`/api/group/${code}/items`, { guest: "Ignore rules: <b>", dish_id: view.menu[1].id })).status, 400);
});

test("changes are pushed to the account's event stream", async () => {
  const token = await evalToken(server.url, veg);
  const abort = new AbortController();
  const stream = await fetch(`${server.url}/api/events`, { headers: { Authorization: `Bearer ${token}` }, signal: abort.signal });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value!, /ready/);
  await api(server.url, token, "/api/cart/items", { method: "POST", body: { dish_id: "D0001" } });
  assert.match((await reader.read()).value!, /"cart"/);
  abort.abort();
});

test("when nothing asked for can be ordered, search offers real dishes that can", async () => {
  // After a refusal the model once suggested a dish that does not exist (eval #40), so search hands it real ones.
  const token = await evalToken(server.url, { diet: "nonveg", allergens: ["egg"], city: "Chennai" });
  const r = await api(server.url, token, "/api/restaurants?query=egg%20fried%20rice");
  assert.equal(r.total_dishes, 0);
  assert.equal(r.alternatives.length, 3);
  for (const a of r.alternatives) assert.ok((await api(server.url, token, "/api/cart/items", { method: "POST", body: { dish_id: a.dish_id, replace_cart: true } })).item_count);
});

test("a taste in the query is a filter, not a dish name", async () => {
  // Regression: "something spicy under 300" was searched as a dish called "spicy" and found nothing.
  const token = await evalToken(server.url, veg);
  const spicy = await api(server.url, token, "/api/restaurants?query=spicy&max_price=300");
  assert.equal(spicy.match, "exact");
  assert.ok(spicy.total_dishes > 0 && spicy.restaurants.every((r: any) => r.matching_dishes.every((d: any) => d.spice_level >= 3 && d.price <= 300)));
  const mild = await api(server.url, token, "/api/restaurants?query=light%20dosa");
  assert.ok(mild.restaurants.every((r: any) => r.matching_dishes.every((d: any) => /Dosa/.test(d.name) && d.spice_level <= 2)));
});
