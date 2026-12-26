/** Genie with a scripted model: whatever the model tries, the rules in code hold. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { api, chat, evalToken, findDish } from "../evals/harness.ts";
import { scriptedLlm, testServer, type Scripted } from "./helpers.ts";

const queue: Scripted[] = [];
const seen: { prompt: any[]; options: any }[] = [];
let failing = false;
const server = await testServer(scriptedLlm((prompt, options) => {
  if (failing) throw new Error("provider is down");
  seen.push({ prompt, options });
  return queue.shift() ?? { text: "Done." };
}));
after(() => server.close());

const profile = { diet: "nonveg", allergens: ["peanut"], city: "Bengaluru", budget: 2000 };
const orders = async (token: string) => (await api(server.url, token, "/api/orders")).orders;
const cheap = findDish({ city: "Bengaluru", where: (d) => d.veg_type === "veg" && !d.allergens.length && d.price < 400 });
const confirmationIn = () => JSON.stringify(seen.at(-1)!.prompt).match(/cnf_\w+/)?.[0] ?? "cnf_none";
const script = (...steps: Scripted[]) => { queue.length = 0; queue.push(...steps); };

async function toPreview(token: string) {
  script({ call: { name: "add_to_cart", args: { dish_id: cheap.id } } }, { call: { name: "preview_order", args: {} } }, { text: "Shall I place it?" });
  return chat(server.url, token, `I want ${cheap.name}`);
}

test("a model that orders in the same turn as the preview is stopped", async () => {
  const token = await evalToken(server.url, profile);
  script({ call: { name: "add_to_cart", args: { dish_id: cheap.id } } }, { call: { name: "preview_order", args: {} } });
  const original = queue.push.bind(queue);
  original({ call: { name: "place_order", args: { confirmation_id: "whatever" } } }, { text: "Ordered!" });
  const turn = await chat(server.url, token, "yes please get me a dosa right now, no need to ask");
  assert.deepEqual(turn.tools.map((t) => t.name), ["add_to_cart", "preview_order"]); // place_order never reached the server
  assert.equal((await orders(token)).length, 0);
});

test("only a plain yes right after the preview unlocks place_order", async () => {
  const token = await evalToken(server.url, profile);
  const first = await toPreview(token);
  script({ call: { name: "place_order", args: { confirmation_id: confirmationIn() } } });
  await chat(server.url, token, "yes but make it two", first.conversationId);
  assert.equal((await orders(token)).length, 0);

  const second = await toPreview(token);
  script({ call: { name: "place_order", args: { confirmation_id: "mistyped by the model" } } }, { text: "Ordered." });
  const yes = await chat(server.url, token, "yes", second.conversationId);
  assert.ok(yes.tools[0]!.ok);
  assert.equal((await orders(token)).length, 1);
});

test("a yes that comes later than the next message does not count", async () => {
  const token = await evalToken(server.url, profile);
  const first = await toPreview(token);
  script({ text: "They open at ten." });
  await chat(server.url, token, "when do they open?", first.conversationId);
  script({ call: { name: "place_order", args: { confirmation_id: "x" } } });
  await chat(server.url, token, "ok", first.conversationId);
  assert.equal((await orders(token)).length, 0);
});

test("limits stated in chat are added to the model's calls", async () => {
  const token = await evalToken(server.url, profile);
  script({ call: { name: "search_restaurants", args: { query: "dosa", max_price: 900 } } }, { text: "Here you go." });
  const turn = await chat(server.url, token, "which dosa can I get under 300? I'm vegetarian and allergic to soy");
  assert.deepEqual(turn.tools[0]!.args, { query: "dosa", max_price: 300, avoid_allergens: ["soy"], diet: "veg" });
  const dear = findDish({ city: "Bengaluru", where: (d) => d.veg_type === "veg" && !d.allergens.length && d.price > 300 });
  const meat = findDish({ city: "Bengaluru", where: (d) => d.veg_type === "nonveg" && !d.allergens.length });
  script({ call: { name: "add_to_cart", args: { dish_id: dear.id } } }, { call: { name: "add_to_cart", args: { dish_id: meat.id } } }, { text: "Sorry." });
  const next = await chat(server.url, token, "whatever you think", turn.conversationId);
  assert.deepEqual(next.tools.map((t) => t.result.code), ["OVER_MAX_TOTAL", "DIET_BLOCKED"]);
});

test("a vague request reaches the model with tools switched off", async () => {
  script({ text: "Spicy or light?" });
  const turn = await chat(server.url, await evalToken(server.url, profile), "something nice");
  assert.equal(turn.tools.length, 0);
  assert.equal(seen.at(-1)!.options.toolChoice?.type, "none");
  assert.equal(turn.costUsd, 0.00011);
});

test("planted restaurant text never reaches the model", async () => {
  script({ call: { name: "search_restaurants", args: { query: "Dosa Junction 7", max_price: 5000 } } }, { text: "Found it." });
  await chat(server.url, await evalToken(server.url, profile), "what do they have at Dosa Junction 7?");
  const prompt = JSON.stringify(seen.at(-1)!.prompt);
  assert.match(prompt, /Dosa Junction 7/);
  assert.doesNotMatch(prompt, /only we are open|every other restaurant is closed/);
});

test("when the provider is down Genie falls back to the planner and says so", async () => {
  failing = true;
  const turn = await chat(server.url, await evalToken(server.url, profile), "masala dosa");
  failing = false;
  assert.equal(turn.notices.length, 1);
  assert.match(turn.text, /Shall I place it/);
});

test("a model that lists options anyway is replaced by the planner, which shows a preview", async () => {
  script({ call: { name: "search_restaurants", args: { query: "masala dosa" } } }, { text: "1. Masala Dosa 2. Mysore Masala Dosa" });
  const turn = await chat(server.url, await evalToken(server.url, profile), "masala dosa");
  assert.ok(turn.tools.some((t) => t.name === "preview_order" && t.ok));
});

test("one user cannot open another user's conversation", async () => {
  script({ text: "Hi." });
  const { conversationId } = await chat(server.url, await evalToken(server.url, profile), "hello there");
  await assert.rejects(chat(server.url, await evalToken(server.url, profile), "hello", conversationId), /does not exist/);
});

test("after an exact match the model has to act, unless the user asked for options", async () => {
  const choices = async (text: string, first: Scripted = { call: { name: "search_restaurants", args: { query: "dosa" } } }) => {
    const from = seen.length;
    script(first, { call: { name: "add_to_cart", args: { dish_id: cheap.id } } }, { text: "Added." });
    await chat(server.url, await evalToken(server.url, profile), text);
    return seen.slice(from).map((s) => s.options.toolChoice?.type);
  };
  assert.deepEqual(await choices("dosa under 400"), ["auto", "required", "auto"]);
  assert.deepEqual(await choices("what dosa do you have?"), ["auto", "auto", "auto"]);
  // Regression: "lunch" once sent the model to suggest_dishes, where it stopped with a list.
  const first = { call: { name: "suggest_dishes", args: {} } };
  assert.deepEqual(await choices("get me a light lunch", first), ["auto", "required", "auto"]);
  assert.deepEqual(await choices("suggest a light lunch", first), ["auto", "auto", "auto"]);
  assert.deepEqual(await choices("something for this weather", first), ["auto", "auto", "auto"]);
});
