# Twiggy Genie

**Live:** https://twiggy-genie-34ix.onrender.com, MCP endpoint `https://twiggy-genie-34ix.onrender.com/mcp`. It runs on a free host that sleeps when idle, so the first request can take a minute.

Food ordering for AI assistants. Three pieces in one Node service:

- **Commerce API**: 120 restaurants, 3,000 dishes, carts, orders and a delivery simulator.
- **MCP server** at `/mcp`: the same shop as typed tools for Claude, Cursor or any MCP client, one bearer token per user.
- **Genie**: a web chat that orders through that MCP server, with visible tool calls, a live cart and live tracking.

The model proposes; the server decides. Allergies, diet, budgets and confirmation are enforced in code, on every path. [ARCHITECTURE.md](ARCHITECTURE.md) explains how and why.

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

MCP Inspector, from the command line:

```bash
npx -y @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --header "Authorization: Bearer TOKEN" --method tools/list
```

| Tool | What it does |
|---|---|
| `search_restaurants` | Filters by dish, cuisine, diet, price, rating, spice and delivery time. Says what it hid and why |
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

52 tests: safety rules, message reading, REST, MCP, and Genie driven by a scripted model that tries to misbehave.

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
| First reply, median / p95 | 51 ms / 211 ms |
| Tokens per task | 0 |
| Cost per task | $0 (no model) |

No failures.

Run on 2026-12-24.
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

The first full run scored 35 of 40, also with no constraint violations. Both transcripts are in `evals/results/`. What failed then, and what changed:

- #6, #15: Genie answered English messages in Hinglish. Code now names the reply language each turn (`replyLanguage()` in `understand.ts`). The checker also did not know "nahi" as a no.
- #16, #37: it listed options for a clear request instead of showing a preview. Asking for this in the prompt was not enough, so after an exact match the next step now has to be a tool call.
- #1: the free tier's request limit cut the turn short. The eval now paces itself with `--rpm`.

These are the same 40 intents the fixes were made on, so expect a lower score on requests Genie has not seen. To repeat it: `npm run eval -- --readme`, plus `--rpm 14` on a free Gemini key.

## Deploy

`render.yaml` is a Render blueprint. Create a free Postgres on Neon or Supabase, then in Render choose New, Blueprint, this repository, and fill in `DATABASE_URL` and `GEMINI_API_KEY`. Any host that runs a Dockerfile works. Tables and seed data are created on first boot. The blueprint uses Singapore; keep the database in the same region, because every request makes several queries. Run a single instance: live updates are held in memory.

## Beyond the core brief

- Streaming replies with an expandable tool trace
- "My usual from ...", from order history
- Order updates pushed into the chat, also for orders placed from another MCP client
- Voice in and out, in browsers with speech recognition (Chrome, Edge, Safari)
- Hinglish: "kuch teekha chahiye, 300 ke andar"
- Group orders: friends add dishes from a shared link, inside the host's limits
- Suggestions for the time of day in India

## Choices the brief left open

- **Prices are all-inclusive.** The dataset has no fees or taxes, so none are invented. "Under ₹300" means the total.
- **`is_open` decides whether a restaurant takes orders**, as the dataset notes say. `open_hours` is only shown.
- **The profile budget is a default.** It filters search, and going over it needs a second yes. A limit stated for one request (`max_total`) is a hard stop.
- **Travel time** is straight-line distance × 1.3 at 25 km/h. An address without coordinates counts as the city centre.
