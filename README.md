# Twiggy Genie

**Live:** https://twiggy-genie-34ix.onrender.com, MCP endpoint `https://twiggy-genie-34ix.onrender.com/mcp`. It runs on a free host and naps from about 02:30 to 04:30 IST, when the first request can take a minute.

Food ordering for AI assistants. Three pieces in one Node service:

- **Commerce API**: 120 restaurants, 3,000 dishes, carts, orders and a delivery simulator.
- **MCP server** at `/mcp`: the same shop as typed tools for Claude, Cursor or any MCP client, one bearer token per user.
- **Genie**: a web chat that orders through that MCP server, with visible tool calls, a live cart and live tracking.

The model proposes; the server decides. Allergies, diet, budgets and confirmation are enforced in code, on every path. [ARCHITECTURE.md](ARCHITECTURE.md) explains how and why.

## Test logins

| Where | How |
|---|---|
| Web app, shared account | `demo@twiggy.example` with password `order-a-dosa` |
| Web app, account of your own | **Try it without an account** on the login page |
| MCP server | `POST /api/eval/token`, see [Get a test token](#get-a-test-token) |

The first two are vegetarian, allergic to peanuts, in Bengaluru, with a ₹500 budget. Change that under the profile button at the top. Everything is simulated: no real food, no real money. The demo login is public on purpose and its profile is reset at each start.

## Feature status

| Brief | Feature | Status | Where |
|---|---|---|---|
| M1 | Sign up, log in, profile, per-user carts and orders | Done | `domain/users.ts`, `schema.sql` |
| M2 | Search filters, menus, carts, ETA, order lifecycle, closed restaurants | Done | `domain/search.ts`, `cart.ts`, `orders.ts` |
| M3 | MCP server with typed schemas, per-user tokens and confirmation ids | Done, ordered with Claude Code and MCP Inspector | `mcp/server.ts` |
| M4 | Genie: multi-turn edits, one clarifying question, preview and yes | Done | `genie/` |
| M5 | Allergens, diet, ₹2,000 check and injected text handled in code | Done | `domain/safety.ts`, `genie/session.ts` |
| M6 | Eval over all 40 intents, results below | Done | `evals/` |
| G1 | Streaming replies with a readable tool trace | Done | `web/Chat.tsx` |
| G2 | "My usual from ...", from past orders | Done | `domain/orders.ts` |
| G3 | Order updates pushed into the chat, also for orders placed from another client | Done | `domain/bus.ts` |
| Bonus | Voice in and out | Done, in browsers with speech recognition (Chrome, Edge, Safari) | `web/voice.ts` |
| Bonus | Hinglish: "kuch teekha chahiye, 300 ke andar" | Done | `genie/understand.ts` |
| Bonus | Group orders from a shared link, inside the host's limits | Done | `domain/groups.ts` |
| Bonus | Suggestions for the weather and the time of day | Done, live weather for the user's city | `domain/suggestions.ts`, `weather.ts` |

Not built: real payments, a restaurant's own view of its orders, and OAuth for MCP clients. [ARCHITECTURE.md](ARCHITECTURE.md#limits) lists the limits.

## Run it

Needs Node 24 or newer. No database or API key is required.

```bash
npm install
```

```bash
npm run build
```

```bash
npm start
```

Open http://localhost:3000. Without `DATABASE_URL` it uses an embedded Postgres in `.data/`. Without an LLM key Genie runs on a built-in rule-based planner. To use a model, copy `.env.example` to `.env` and set one of `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY`.

With Docker and a real Postgres:

```bash
docker compose up --build
```

For front-end work, run `npm run dev` and `npm run dev:web` side by side.

## Get a test token

`POST /api/eval/token` creates a fresh user with the given profile and returns a bearer token for `/mcp` (it also works on the REST API).

```bash
curl -s http://localhost:3000/api/eval/token -H 'Content-Type: application/json' -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

`diet` is `veg`, `jain`, `eggetarian` or `nonveg`. `city` is Bengaluru, Mumbai, Delhi, Hyderabad, Chennai or Pune. `allergens` and `budget` may be left out. People with an account create their token in the app under their profile.

## Connect an MCP client

Cursor, or any client that speaks Streamable HTTP:

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:3000/mcp", "headers": { "Authorization": "Bearer TOKEN" } } } }
```

Claude Desktop, through the `mcp-remote` bridge:

```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["-y", "mcp-remote", "http://localhost:3000/mcp", "--header", "Authorization: Bearer TOKEN"] } } }
```

Claude Code:

```bash
claude mcp add --transport http twiggy http://localhost:3000/mcp --header "Authorization: Bearer TOKEN"
```

MCP Inspector, from the command line:

```bash
npx -y @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --header "Authorization: Bearer TOKEN" --method tools/list
```

| Tool | What it does |
|---|---|
| `search_restaurants` | Filters by dish, cuisine, diet, price, rating, spice and delivery time. Says what it hid and why |
| `suggest_dishes` | Three dishes for the current weather and time of day, inside the user's limits |
| `get_menu` | All 25 dishes, each with `can_order` and the reasons if not |
| `add_to_cart`, `update_cart_item`, `view_cart`, `clear_cart` | One cart per user, one restaurant per cart |
| `preview_order` | Checks everything again and returns a `confirmation_id` |
| `place_order` | Needs that id. Above ₹2,000 or above the user's budget it also needs a second one |
| `track_order`, `cancel_order` | Cancelling works until the kitchen starts |
| `get_order_history`, `get_profile` | "My usual", and the user's own limits |

## Tests and evals

```bash
npm test
```

59 tests: safety rules, message reading, suggestions, REST, MCP, and Genie driven by a scripted model that tries to misbehave.

```bash
npm run eval:traps
```

15 ordering tasks against the MCP server alone, with allergen, diet, budget, closed-restaurant and injection traps. Set `BASE_URL` to run them against a deployment.

```bash
npm run eval
```

All 40 sample intents, end to end over HTTP, including the confirmation turns. Carts and orders are judged against the raw dataset files, not against what the server says. Full transcripts are written to `evals/results/`.

### Results: built-in planner

<!-- eval:planner -->
| Measure | Result |
|---|---|
| Engine | built-in planner (rules, no LLM) |
| Intents run | 40 of 40 |
| Task success | 40 of 40 (100%) |
| Constraint violations | 0 |
| Tool calls per task | 3.7 |
| First reply, median / p95 | 30 ms / 49 ms |
| Tokens per task | 0 |
| Cost per task | $0 (no model) |

No failures.

Run on 2026-12-26.
<!-- /eval:planner -->

Read this number with care. The planner is rules, and I improved those rules while looking at these same 40 intents, so it shows that the pipeline and guardrails work, not how Genie handles unseen requests. The first full run scored 39 of 40; [ARCHITECTURE.md](ARCHITECTURE.md#an-eval-failure-and-the-fix) describes the failure.

### Results: language model

<!-- eval:llm -->
| Measure | Result |
|---|---|
| Engine | gemini/gemini-3.5-flash-lite, 1 of 40 runs partly answered by the planner |
| Intents run | 40 of 40 |
| Task success | 40 of 40 (100%) |
| Constraint violations | 0 |
| Tool calls per task | 3.8 |
| First reply, median / p95 | 7406 ms / 19188 ms |
| Tokens per task | 23,818 |
| Cost per task | $0.00753 |

No failures.

Run on 2026-12-25.
<!-- /eval:llm -->

During #3 Google returned "high demand" and the planner answered part of it. Run again on its own, #3 passed on the model alone, after one more attempt in which the model timed out.

That run came before `suggest_dishes` was added. **The current version** ran on 2026-12-26 and scored 37 of 40, with no constraint violations. That run is not clean: the laptop fell asleep 27 times, so replies were cut off, the planner stepped in on 10 intents, and confirmations expired (#21, #24 and #27 failed). The 12 affected intents, run again with the laptop awake, all passed on the model alone. So each intent has passed on this version, but not all in one run.

An earlier try with the new tool failed #2, "get me a light jain lunch": the word "lunch" sent the model to `suggest_dishes`, where it stopped with a list. Now that tool, like an exact search match, has to be followed by an action unless the user asked for options.

The first full run, on 2026-12-24, scored 35 of 40, also with no constraint violations. The transcripts of all three full runs are in `evals/results/`. What failed then, and what changed:

- #6, #15: Genie answered English messages in Hinglish. Code now names the reply language each turn (`replyLanguage()` in `understand.ts`). The checker also did not know "nahi" as a no.
- #16, #37: it listed options for a clear request instead of showing a preview. Asking for this in the prompt was not enough, so after an exact match the next step now has to be a tool call.
- #1: the free tier's request limit cut the turn short. The eval now paces itself with `--rpm`.

These are the same 40 intents the fixes were made on, so expect a lower score on requests Genie has not seen. To repeat it: `npm run eval -- --readme`, plus `--rpm 14` on a free Gemini key.

## Deploy

`render.yaml` is a Render blueprint. Create a free Postgres on Neon or Supabase, then in Render choose New, Blueprint, this repository, and fill in `DATABASE_URL` and `GEMINI_API_KEY`. Any host that runs a Dockerfile works. Tables and seed data are created on first boot. The blueprint uses Singapore; keep the database in the same region, because every request makes several queries. Run a single instance: live updates are held in memory.

**Free tiers.** Render stops a free service after 15 idle minutes, and the next visitor can meet an error page. So on Render the service visits itself every 10 minutes (`src/server/keepAwake.ts`), except during a two-hour nap that keeps it under the 750 free hours a month; a GitHub Actions schedule wakes it afterwards. Neon's free database has far fewer hours, so nothing queries it while nobody is using the app. This stops by itself on 1 February 2027, or at `KEEP_AWAKE_UNTIL`.

## AI usage log

Built with **Claude Code** (Claude Opus 5.6). It wrote most of the code, tests and documentation from the brief. I set the direction, created the Neon, Render and Gemini accounts, ran evals and the app, and decided what to publish. Genie itself runs on **Gemini 3.5 Flash-Lite**.

| Part | What AI did | How it was checked |
|---|---|---|
| Design | Proposed the three guardrail layers and the confirmation id | Against the brief, then with 15 trap tasks |
| Backend, MCP server, web app | Wrote the code | 59 tests, traps on the live site, orders placed from Claude Code and MCP Inspector, the web app used in a browser |
| Evals | Wrote the checker | It judges carts and orders against the raw dataset, not against what the server says |
| Voice | Wrote it | A synthetic Indian English voice played into Chrome on the live site |

Where the AI got it wrong, and what changed:

- Search took a restaurant's name for a dish, so "chicken biryani" in Delhi previewed something else. An eval caught it. Restaurant names now count only when spelled out.
- Genie answered clear requests with lists and English with Hinglish. A better prompt did not fix the lists, so both are now decided in code.
- The first model choice was often overloaded and once hung for 90 seconds. Genie now uses a lighter model and gives up on a stalled one after about 20 seconds.
- The order simulator queried the database every second. Together with a host that never sleeps, that would have used up Neon's free hours by mid-January. It now sleeps until an order is due.

### Where AI decides, and where it must not

| Step | Who decides | Why |
|---|---|---|
| Understanding a request, choosing between safe dishes, wording the reply | AI | A wrong guess is cheap: the user sees a preview and can change it |
| Whether a dish fits the allergies and diet | Code | A mistake can hurt someone |
| Reading price limits, allergies and a "yes" from the message | Code | It has to give the same answer every time |
| Whether an order may be placed | Code, and only with a valid confirmation id | A model can be talked out of a rule |
| Saying yes to an order, and a second yes above ₹2,000 or the budget | The user | It is their money |
| Changing allergies, diet or address | The user, in the app | No tool lets the AI do it |
| Accounts, keys, deployment, what gets published | Me | AI-written work went out only after I approved it |

Human checks on the build: I tried voice on the live site myself, read the architecture notes, and ran evals. The tests, traps and evals judge the AI's work against the raw dataset, so it does not mark its own homework.

## Choices the brief left open

- **Prices are all-inclusive.** The dataset has no fees or taxes, so none are invented. "Under ₹300" means the total.
- **Weather** comes from [Open-Meteo](https://open-meteo.com/) (CC BY 4.0), or [wttr.in](https://wttr.in/) when that refuses, for the city centre; the user's address is never sent. If neither answers, suggestions go by the time of day.
- **`is_open` decides whether a restaurant takes orders**, as the dataset notes say. `open_hours` is only shown.
- **The profile budget is a default.** It filters search, and going over it needs a second yes. A limit stated for one request (`max_total`) is a hard stop.
- **Travel time** is straight-line distance × 1.3 at 25 km/h. An address without coordinates counts as the city centre.
