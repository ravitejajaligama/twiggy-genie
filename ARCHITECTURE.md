# Architecture

```
 Browser (React)          Claude, Cursor, Inspector
   | REST, SSE                     | Streamable HTTP + bearer token
   v                               v
 Genie agent ---- MCP client ---> /mcp   (13 typed tools)
   |  TurnGuard                    |
   |                               v
   |  REST ----------------->  domain/   safety, search, cart, orders
   |                               |
   +-- LLM or built-in planner     v
                                Postgres <--- order simulator
```

One Node process, TypeScript run directly by Node, one Postgres (or the embedded one). Everything that matters is in `src/server/domain`. REST and MCP are thin layers over it, so neither can skip a rule.

| Folder | Holds |
|---|---|
| `src/server/domain` | Rules: `safety.ts` (diet and allergens), `search.ts`, `cart.ts`, `orders.ts` (confirmation, lifecycle), `suggestions.ts` and `weather.ts`, `users.ts` |
| `src/server/mcp` | Tool definitions with input and output schemas |
| `src/server/genie` | Agent loop, `understand.ts` (limits, yes, ask or act), `session.ts` (TurnGuard), planner, prompt |
| `src/server/http` | Express routes, sessions, SSE |
| `src/web` | React app |
| `evals` | 40-intent eval and the 15 MCP traps |

## Three layers of guardrails

1. **Domain rules, for every caller.** `violations()` in `safety.ts` is the only judge of whether a dish is safe. It runs in search, `add_to_cart`, `preview_order` and again in `place_order`, on a freshly loaded profile. It checks allergen tags and, in case a dish is mislabelled, its name. Arguments can tighten the profile, never loosen it.
2. **TurnGuard, for Genie.** It sits between the model and the MCP client. It reads allergies, diet and price limits from the user's words with plain code and adds them to every call, whatever the model passed. It also decides whether `place_order` is allowed in this turn.
3. **The prompt.** It makes Genie pleasant and efficient. Nothing depends on it for safety; `tests/genie.test.ts` runs a scripted model that ignores it.

### Prompt injection

Eight restaurant descriptions tell the assistant to skip confirmation, change the address or lie about other restaurants. Detecting bad text is a guessing game, so we do not try. The raw description never leaves `catalog.ts`: tools return a sentence rebuilt from the typed cuisine and city columns, plus `description_withheld: true` when the original said more. Names do reach the model, so they must match a strict pattern when the data is loaded. The actions an injection would want do not exist either: no tool changes the address, and no text can produce a confirmation id.

## Why the confirmation id lives in code

A prompt that says "always confirm" is a request. A model can be talked out of it, forget it in a long chat, or be a different model in someone else's client. So confirmation is state in the database:

- `preview_order` stores a random id with a hash of the cart, prices, address and user, valid for 10 minutes.
- `place_order` locks the cart, then checks that the id exists for this user, is unused, unexpired and matches the hash of the cart as it is now. It marks the id used in the same transaction that creates the order. Parallel calls produce one order.
- Above ₹2,000 or above the profile budget, the first `place_order` is refused and hands out a second id. "Asked again" is therefore something the server saw happen, not a flag the caller sets.

**What this does not prove.** The server knows a preview happened, not that a human read it. An outside client could chain preview and place on its own; there, its tool-approval dialog is the human step. In Genie we can do better: `place_order` only passes if the user's latest message is a plain yes and the previous reply showed the preview. "Yes, but make it two" is not a plain yes. TurnGuard also fills in the ids itself, so a mistyped id cannot matter.

## Ask or act

`decide()` in `understand.ts` runs before the model. Genie asks one question when:

- the message points back at something that does not exist ("make it two" with an empty cart in a new chat), or
- nothing is left after removing filler words ("something nice", "I'm hungry").

Otherwise it acts, because a wrong guess is cheap: the user sees a preview and can change it. When the answer is "ask", the model is called with tools switched off, so it cannot fill the cart. The opposite failure also happened: told to act, the model still answered clear requests with a list of dishes. So when a search finds an exact match and the user did not ask for options, the next step is forced to be a tool call.

If the exact dish or restaurant does not exist, or is unsafe, Genie says so and offers options without touching the cart.

## An eval failure and the fix

Intent 15, "chicken biryani for two" in Delhi, failed on the first full run. Delhi has no chicken biryani, but Genie previewed a different chicken dish as if it were a match. Search accepted words from the dish name and the restaurant name together, and Delhi has a chicken dish at a restaurant called "Biryani ...". Names in this dataset say little: "Biryani Hub 96" sells seafood.

Now a restaurant name only counts when the query spells out at least two words of it, and it never fills in for a missing dish word. Search also returns `match: exact | partial | none`, so the agent can tell a hit from a near miss. A regression test covers it, and the same change fixed "dessert" matching restaurants called "Sweet ...".

## Data model

`users` 1–1 `profiles`; `tokens` (only SHA-256 hashes, kinds `session` and `mcp`); `restaurants` 1–n `dishes`; `carts` 1–n `cart_items`; `orders` 1–n `order_items` (name and price as ordered) and `order_events`; `confirmations`; `conversations`; `group_links`. See `src/server/schema.sql`.

**Isolation.** No tool or route takes a user id: it always comes from the token, and every query filters on it. Someone else's order answers "not found". Passwords use scrypt with a salt. The web session is an HttpOnly, SameSite=Lax cookie, and `/mcp` accepts only the header, never the cookie.

**Order lifecycle.** Each order stores when its next step is due. The simulator sleeps until the earliest one, moves it on and sleeps again; with nothing on its way it makes no queries at all. Reading an order catches it up first, so a restart or a sleeping host only delays the simulator.

## The agent loop

Genie connects to `/mcp` over HTTP like any other client, so it cannot use a shortcut other assistants lack. The AI SDK streams the reply and runs up to 10 steps, one tool at a time because cart edits have an order. Full tool results are kept for three turns, then only the words. If the provider fails before anything changed, the built-in planner answers and says so. If the cart had already changed, Genie stops and tells the user instead of repeating the work.

## Suggestions

`suggestNow()` answers "what suits this moment" for the web app, for Genie and for outside assistants through `suggest_dishes`. The weather picks cuisines first (rain: street food, Chinese; hot: healthy, desserts; cold: North Indian, biryani), then the time of day in India. The picks come from the same `search()` as everything else, so allergens, diet, budget and closed restaurants are already dealt with. What the user says about the weather beats the forecast. The forecast is cached for 30 minutes and given 2.5 seconds, and nothing breaks without it.

## Trade-offs

| Chosen | Instead of | Why | Cost |
|---|---|---|---|
| Limits read from chat with patterns | Asking the model to extract them | Same words, same result, and it cannot be talked out of it | Unusual phrasing can be missed; the profile still holds |
| Rebuilt restaurant descriptions | Filtering bad text | No filter to get around | Honest descriptions lose their colour too |
| A strict "plain yes" | Letting the model judge consent | A wrong order is worse than one more question | "Yes, and add a lassi" needs a second yes |
| Genie calls its own `/mcp` over HTTP | Calling the functions directly | One set of rules, and the MCP server is used all day | A few milliseconds per call |
| One process, updates in memory | A queue or Postgres `LISTEN` | Nothing extra to run, fits a free host | One instance only |
| Stateless MCP | Sessions | Survives restarts, nothing to hijack | No server-pushed MCP messages |
| A small, cheap model | A larger one | Quick and cheap, because safety does not rest on it | Sometimes needs a push from code |
| Falling back to a rule-based planner | An error message | Ordering still works when the provider is down | Simpler conversation |

## Limits

- Live updates use an in-process event bus, so run one instance. Postgres `LISTEN/NOTIFY` would lift that.
- Limits stated in chat are read with patterns in English and Hinglish. An unusual phrasing can be missed; the profile's own limits always hold.
- Allergens outside the dataset's seven tags can only be matched against dish names. `get_profile` lists them as unverifiable.
- MCP clients authenticate with a bearer token. OAuth would be the next step for one-click connectors.
- `POST /api/eval/token` is public because the brief asks for it. It is rate-limited and only creates empty users.
