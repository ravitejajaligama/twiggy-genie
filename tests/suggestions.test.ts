import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { api, chat, dishes, evalToken, fitsDiet, mcp, restaurants } from "../evals/harness.ts";
import { config } from "../src/server/config.ts";
import { DEMO_LOGIN } from "../src/server/domain/users.ts";
import { readWeather, type Weather } from "../src/server/domain/weather.ts";
import { testServer } from "./helpers.ts";

let sky: Weather | null = null;
let server: Awaited<ReturnType<typeof testServer>>;
before(async () => { config.simulatorSpeed = 100; server = await testServer(null, async () => sky); });
after(() => server.close());
const veg = { diet: "veg", allergens: ["dairy"], city: "Bengaluru", budget: 400 };

// No "Healthy" restaurant is open in Bengaluru, so a hot day falls through to desserts.
test("suggestions follow the weather and stay inside the user's limits", async () => {
  const s = await mcp(server.url, await evalToken(server.url, veg));
  for (const [weather, cuisine, reason] of [[readWeather(63, 24), "Street Food", /rainy/], [readWeather(0, 36), "Desserts", /hot day/], [readWeather(0, 12), "North Indian", /cold/]] as const) {
    sky = weather;
    const { data } = await s.call("suggest_dishes");
    assert.match(data.reason, reason);
    assert.equal(data.picks[0].cuisine, cuisine);
    assert.equal(data.picks.length, 3);
    for (const p of data.picks) {
      const raw = dishes.get(p.dish_id)!;
      assert.ok(fitsDiet(raw, "veg") && !raw.allergens.includes("dairy") && raw.price <= 400 && restaurants.get(raw.restaurant_id)!.is_open, raw.name);
    }
  }
});

test("without a weather service, suggestions go by the time of day", async () => {
  sky = null;
  const { data } = await (await mcp(server.url, await evalToken(server.url, veg))).call("suggest_dishes");
  assert.equal(data.weather, null);
  assert.match(data.reason, /^It is time for/);
  assert.equal(data.picks.length, 3);
});

test("Genie answers a weather request with options, and the cart stays empty until one is picked", async () => {
  sky = readWeather(0, 27);
  const token = await evalToken(server.url, veg);
  const first = await chat(server.url, token, "baarish ho rahi hai, kuch accha khila do under 300");
  assert.deepEqual(first.tools.map((t) => t.name), ["suggest_dishes"]);
  assert.equal(first.tools[0]!.args.weather, "rain"); // what the user says beats the forecast
  assert.equal(first.tools[0]!.args.max_price, 300);
  assert.equal((await api(server.url, token, "/api/cart")).item_count, 0);
  const second = await chat(server.url, token, "the first one", first.conversationId);
  assert.ok(second.tools.some((t) => t.name === "preview_order" && t.ok));
});

test("the simulator delivers an order without being asked, then leaves the database alone", async () => {
  const token = await evalToken(server.url, { ...veg, allergens: [] });
  await api(server.url, token, "/api/cart/items", { method: "POST", body: { dish_id: "D0001" } });
  const { confirmation_id } = await api(server.url, token, "/api/orders/preview", { method: "POST" });
  const { id } = await api(server.url, token, "/api/orders", { method: "POST", body: { confirmation_id } });
  const status = async () => (await server.db.query("SELECT status FROM orders WHERE id = $1", [id]))[0]!.status;
  for (let i = 0; i < 100 && (await status()) !== "DELIVERED"; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(await status(), "DELIVERED");
  await fetch(`${server.url}/api/health`);
  await new Promise((r) => setTimeout(r, 200));
  let queries = 0;
  const { query } = server.db;
  server.db.query = (...args: any[]) => { queries++; return (query as any)(...args); };
  await fetch(`${server.url}/api/health`);
  await new Promise((r) => setTimeout(r, 1200));
  server.db.query = query;
  assert.equal(queries, 0);
});

test("reviewers can use the demo login, and each guest gets an account of their own", async () => {
  const post = (path: string, body: unknown = {}) => fetch(server.url + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post("/api/auth/login", DEMO_LOGIN)).status, 200);
  const [a, b] = await Promise.all([post("/api/auth/guest"), post("/api/auth/guest")].map(async (r) => (await (await r).json()).user));
  assert.equal(a.name, "Guest");
  assert.notEqual(a.id, b.id);
});
