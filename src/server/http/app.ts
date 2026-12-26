import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { config } from "../config.ts";
import type { Db } from "../db.ts";
import { subscribe } from "../domain/bus.ts";
import { addToCart, clearCart, setQuantity, viewCart } from "../domain/cart.ts";
import { dishesIn, getRestaurant, menuOf, restaurantsIn } from "../domain/catalog.ts";
import { DomainError } from "../domain/errors.ts";
import { createGroupLink, groupAdd, groupView } from "../domain/groups.ts";
import { cancelOrder, orderHistory, placeOrder, previewOrder, trackOrder } from "../domain/orders.ts";
import { DIETS } from "../domain/safety.ts";
import { search } from "../domain/search.ts";
import { suggestNow } from "../domain/suggestions.ts";
import {
  createEvalUser, Credentials, DEMO_PROFILE, issueToken, logIn, ProfileInput, revokeMcpTokens, revokeToken, signUp, updateProfile, userById, userByToken, type User,
} from "../domain/users.ts";
import { weatherStatus, type WeatherOf } from "../domain/weather.ts";
import { runTurn } from "../genie/agent.ts";
import type { Llm } from "../genie/llm.ts";
import { createMcpServer } from "../mcp/server.ts";

const SESSION_COOKIE = "twiggy_session";
const SESSION_DAYS = 7;
const MCP_DAYS = 30;

declare global {
  namespace Express {
    interface Request { user: User; token: string }
  }
}

const bearer = (req: Request) => req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
const cookie = (req: Request) => req.headers.cookie?.match(new RegExp(`(?:^|; )${SESSION_COOKIE}=([\\w-]+)`))?.[1];

function openSse(res: Response) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  const beat = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
  res.on("close", () => clearInterval(beat));
  return (event: unknown) => void res.write(`data: ${JSON.stringify(event)}\n\n`);
}

export function createApp({ db, llm, weather, mcpUrl }: { db: Db; llm: Llm | null; weather: WeatherOf; mcpUrl: string }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY" });
    next();
  });
  app.use(express.json({ limit: "64kb" }));

  const limit = (perMinute: number, key?: (req: Request) => string) =>
    rateLimit({ windowMs: 60_000, limit: perMinute, standardHeaders: true, legacyHeaders: false, ...(key ? { keyGenerator: key } : {}),
      message: { error: { code: "RATE_LIMITED", message: "Too many requests. Try again in a minute." } } });

  const auth = async (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req) ?? cookie(req);
    const user = await userByToken(db, token);
    if (!user) throw new DomainError("UNAUTHORIZED", "Sign in first.");
    req.user = user;
    req.token = token!;
    next();
  };

  // ---------- MCP ----------

  app.post("/mcp", limit(600), async (req, res) => {
    const user = await userByToken(db, bearer(req)); // header only: a browser cookie must never reach the tools
    if (!user) {
      res.status(401).set("WWW-Authenticate", 'Bearer realm="twiggy"').json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Missing or invalid bearer token" } });
      return;
    }
    // Stateless: a fresh server per request, so there is no session to hijack or lose on restart.
    const server = createMcpServer(db, user.id, weather);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport as Parameters<typeof server.connect>[0]);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "This server is stateless: use POST" } });
  });

  // ---------- accounts ----------

  const startSession = async (res: Response, userId: string) => {
    const token = await issueToken(db, userId, "session", SESSION_DAYS);
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: config.production, maxAge: SESSION_DAYS * 86_400_000 });
    return userById(db, userId);
  };

  // Hosts call this every few seconds. The catalogue never changes, so only the first call wakes the database.
  let dishCount: number | undefined;
  app.get("/api/health", async (_req, res) => {
    dishCount ??= (await db.query("SELECT count(*)::int AS n FROM dishes"))[0]!.n as number;
    res.json({ ok: true, dishes: dishCount, engine: llm?.name ?? "planner", up_seconds: Math.round(process.uptime()), weather: weatherStatus });
  });

  app.post("/api/eval/token", limit(300), async (req, res) => {
    const userId = await createEvalUser(db, ProfileInput.parse(req.body));
    res.json({ token: await issueToken(db, userId, "mcp", 7) });
  });

  app.post("/api/auth/signup", limit(20), async (req, res) => {
    const body = Credentials.extend({ name: z.string().trim().min(1).max(60), profile: ProfileInput }).parse(req.body);
    res.status(201).json({ user: await startSession(res, await signUp(db, body.name, body, body.profile)) });
  });
  app.post("/api/auth/login", limit(20), async (req, res) => {
    const body = z.object({ email: z.string().max(200), password: z.string().max(200) }).parse(req.body);
    res.json({ user: await startSession(res, await logIn(db, body)) });
  });
  /** "Try it without an account": a fresh user each time, so visitors do not share a cart. */
  app.post("/api/auth/guest", limit(20), async (_req, res) => {
    res.status(201).json({ user: await startSession(res, await createEvalUser(db, ProfileInput.parse(DEMO_PROFILE), "Guest")) });
  });
  app.post("/api/auth/logout", auth, async (req, res) => {
    await revokeToken(db, req.token);
    res.clearCookie(SESSION_COOKIE).json({ ok: true });
  });

  app.get("/api/me", auth, (req, res) => { res.json({ user: req.user, engine: llm?.name ?? "planner" }); });
  app.put("/api/me/profile", auth, async (req, res) => {
    await updateProfile(db, req.user.id, ProfileInput.parse(req.body));
    res.json({ user: await userById(db, req.user.id) });
  });
  app.post("/api/me/mcp-token", auth, async (req, res) => {
    await revokeMcpTokens(db, req.user.id); // one live MCP token per user: making a new one revokes the old one
    res.status(201).json({ token: await issueToken(db, req.user.id, "mcp", MCP_DAYS), expires_in_days: MCP_DAYS });
  });

  // ---------- commerce ----------

  const flag = z.enum(["true", "false"]).transform((v) => v === "true").optional();
  const SearchQuery = z.object({
    query: z.string().max(100).optional(), cuisine: z.string().max(40).optional(), diet: z.enum(DIETS).optional(), veg_only: flag, include_closed: flag,
    max_price: z.coerce.number().positive().optional(), min_rating: z.coerce.number().min(0).max(5).optional(), max_eta_minutes: z.coerce.number().positive().optional(),
    min_spice: z.coerce.number().int().min(0).max(5).optional(), max_spice: z.coerce.number().int().min(0).max(5).optional(),
    sort: z.enum(["relevance", "price", "rating", "eta"]).optional(), limit: z.coerce.number().int().min(1).max(20).optional(),
  });
  app.get("/api/restaurants", auth, async (req, res) => {
    const { city } = req.user;
    res.json(search(req.user, SearchQuery.parse(req.query), await restaurantsIn(db, city), await dishesIn(db, city)));
  });
  app.get("/api/restaurants/:id/menu", auth, async (req, res) => {
    const restaurant = await getRestaurant(db, String(req.params.id));
    res.json({ restaurant, dishes: await menuOf(db, restaurant.id) });
  });

  const DishId = z.string().max(20);
  app.get("/api/cart", auth, async (req, res) => { res.json(await viewCart(db, req.user.id)); });
  app.delete("/api/cart", auth, async (req, res) => { res.json(await clearCart(db, req.user.id)); });
  app.post("/api/cart/items", auth, async (req, res) => {
    const body = z.object({ dish_id: DishId, quantity: z.int().min(1).max(50).default(1), replace_cart: z.boolean().optional() }).parse(req.body);
    res.json(await addToCart(db, req.user.id, body));
  });
  app.patch("/api/cart/items/:dishId", auth, async (req, res) => {
    const body = z.object({ quantity: z.int().min(0).max(50), added_by: z.string().max(30).optional() }).parse(req.body);
    res.json(await setQuantity(db, req.user.id, { dish_id: DishId.parse(req.params.dishId), ...body }));
  });

  app.post("/api/orders/preview", auth, async (req, res) => { res.json(await previewOrder(db, req.user.id)); });
  app.post("/api/orders", auth, async (req, res) => {
    const body = z.object({ confirmation_id: z.string().max(60), reconfirmation_id: z.string().max(60).optional() }).parse(req.body);
    res.status(201).json(await placeOrder(db, req.user.id, body));
  });
  app.get("/api/orders", auth, async (req, res) => { res.json(await orderHistory(db, req.user.id)); });
  app.get("/api/orders/:id", auth, async (req, res) => { res.json(await trackOrder(db, req.user.id, String(req.params.id))); });
  app.post("/api/orders/:id/cancel", auth, async (req, res) => { res.json(await cancelOrder(db, req.user.id, String(req.params.id))); });

  // ---------- group orders ----------

  app.post("/api/group", auth, async (req, res) => { res.status(201).json(await createGroupLink(db, req.user.id)); });
  app.get("/api/group/:code", limit(120), async (req, res) => { res.json(await groupView(db, String(req.params.code))); });
  app.post("/api/group/:code/items", limit(30), async (req, res) => {
    const body = z.object({
      guest: z.string().trim().regex(/^[\p{L}\p{M}][\p{L}\p{M} .'-]{0,29}$/u, "use letters only for your name"), // reaches the model
      dish_id: DishId, quantity: z.int().min(1).max(10).default(1),
    }).parse(req.body);
    res.json(await groupAdd(db, String(req.params.code), body));
  });

  // ---------- Genie ----------

  app.get("/api/suggestions", auth, async (req, res) => {
    const [now, { usuals }] = await Promise.all([suggestNow(db, req.user, weather), orderHistory(db, req.user.id)]);
    res.json({ ...now, usual: usuals[0] ?? null });
  });

  // The per-address cap protects a paid model key: eval tokens are free to create, so a per-user cap is not enough.
  app.post("/api/chat", limit(llm ? 60 : 1000), auth, limit(40, (req) => req.user.id), async (req, res) => {
    const body = z.object({ message: z.string().trim().min(1).max(1000), conversation_id: z.string().max(60).optional() }).parse(req.body);
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const emit = openSse(res);
    try {
      await runTurn({ db, llm, mcpUrl }, { user: req.user, token: req.token, text: body.message, conversationId: body.conversation_id, emit, signal: gone.signal });
    } catch (error) {
      if (!(error instanceof DomainError)) console.error("chat failed:", error);
      emit({ type: "error", message: error instanceof DomainError ? error.message : "Something went wrong. Nothing was ordered." });
    }
    res.end();
  });

  /** Cart and order changes, whoever made them: this chat, Claude Desktop or a friend with the group link. */
  app.get("/api/events", auth, (req, res) => {
    const emit = openSse(res);
    emit({ type: "ready" });
    res.on("close", subscribe(req.user.id, emit));
  });

  // ---------- web app and errors ----------

  app.use("/api", () => { throw new DomainError("NOT_FOUND", "No such endpoint."); });
  const dist = fileURLToPath(new URL("../../../dist", import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist, { index: false, maxAge: "1h" }));
    app.get("/{*path}", (_req, res) => { res.set("Cache-Control", "no-cache").sendFile("index.html", { root: dist }); });
  }

  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return void res.end();
    if (error instanceof DomainError) return void res.status(error.status).json({ error: error.toJSON() });
    if (error instanceof z.ZodError)
      return void res.status(400).json({ error: { code: "INVALID_INPUT", message: error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") } });
    if (error?.status >= 400 && error.status < 500) return void res.status(error.status).json({ error: { code: "INVALID_INPUT", message: "The request could not be read." } });
    console.error("request failed:", error);
    res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong on our side." } });
  });
  return app;
}
