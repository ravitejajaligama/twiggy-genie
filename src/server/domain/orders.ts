import type { Db, Queryable } from "../db.ts";
import { config } from "../config.ts";
import { publish } from "./bus.ts";
import { assertOrderable, cartHash, loadCart, lockCart, type Cart, type Limits } from "./cart.ts";
import { DomainError } from "./errors.ts";
import { rupees } from "./money.ts";
import { newId, userById } from "./users.ts";

// ---------- preview and confirmation ----------

export interface Preview {
  confirmation_id: string; expires_at: string;
  requires_reconfirmation: boolean; reconfirmation_reasons: string[];
  cart: Cart; total: number; eta_minutes: number; deliver_to: string;
}

export async function previewOrder(db: Db, userId: string, limits: Limits = {}): Promise<Preview> {
  return db.tx(async (q) => {
    await lockCart(q, userId);
    const user = await userById(q, userId);
    const loaded = await loadCart(q, user);
    assertOrderable(user, loaded, limits);
    const { cart } = loaded;
    const reasons: string[] = [];
    if (cart.total > config.reconfirmAbove) reasons.push(`${rupees(cart.total)} is above ${rupees(config.reconfirmAbove)}`);
    if (cart.over_budget) reasons.push(`${rupees(cart.total)} is above the default budget of ${rupees(cart.budget!)}`);
    const id = newId("cnf");
    const [row] = await q.query(
      `INSERT INTO confirmations (id, user_id, cart_hash, total, reasons, expires_at)
       VALUES ($1,$2,$3,$4,$5, now() + $6 * interval '1 minute') RETURNING expires_at`,
      [id, userId, cartHash(user, cart), cart.total, reasons, config.confirmationTtlMinutes]);
    return {
      confirmation_id: id, expires_at: new Date(row!.expires_at).toISOString(),
      requires_reconfirmation: reasons.length > 0, reconfirmation_reasons: reasons,
      cart, total: cart.total, eta_minutes: cart.eta_minutes!, deliver_to: `${user.address_line}, ${user.city}`,
    };
  });
}

/**
 * The only way an order is created. The confirmation id has to be this user's, unexpired, unused and
 * issued for exactly the cart that exists now. Expensive orders need a second id that is only handed
 * out by the first attempt, so "asked again" is a state the server can see, not a claim by the caller.
 */
export async function placeOrder(db: Db, userId: string, input: { confirmation_id: string; reconfirmation_id?: string }): Promise<Order> {
  const outcome = await db.tx(async (q) => {
    await lockCart(q, userId);
    const [conf] = await q.query(
      "SELECT *, expires_at <= now() AS expired FROM confirmations WHERE id = $1 AND user_id = $2 FOR UPDATE", [input.confirmation_id, userId]);
    if (!conf) throw new DomainError("CONFIRMATION_INVALID", "That confirmation id was not issued to this user. Call preview_order and show the user the result.");
    if (conf.order_id) throw new DomainError("CONFIRMATION_USED", `That confirmation id already placed order ${conf.order_id}.`, { order_id: conf.order_id });
    if (conf.expired) throw new DomainError("CONFIRMATION_EXPIRED", "That confirmation id has expired. Call preview_order again.");

    const user = await userById(q, userId);
    const loaded = await loadCart(q, user);
    assertOrderable(user, loaded);
    if (cartHash(user, loaded.cart) !== conf.cart_hash)
      throw new DomainError("CART_CHANGED", "The cart or address changed after the preview. Call preview_order again.");

    if (conf.reasons.length && (!conf.reconfirmation_id || conf.reconfirmation_id !== input.reconfirmation_id)) {
      const reconfirmation = conf.reconfirmation_id ?? newId("rcf");
      await q.query("UPDATE confirmations SET reconfirmation_id = $2 WHERE id = $1", [conf.id, reconfirmation]);
      return { reconfirmation, reasons: conf.reasons as string[], total: conf.total as number }; // committed, then thrown below
    }

    const orderId = newId("ord");
    await q.query(
      `INSERT INTO orders (id, user_id, restaurant_id, status, total, address_line, eta_minutes, next_at)
       VALUES ($1,$2,$3,'PLACED',$4,$5,$6, now() + $7 * interval '1 second')`,
      [orderId, userId, loaded.restaurant!.id, loaded.cart.total, `${user.address_line}, ${user.city}`, loaded.cart.eta_minutes, stageSeconds("PLACED")]);
    for (const i of loaded.cart.items)
      await q.query("INSERT INTO order_items (order_id, dish_id, added_by, name, unit_price, quantity) VALUES ($1,$2,$3,$4,$5,$6)",
        [orderId, i.dish_id, i.added_by, i.name, i.unit_price, i.quantity]);
    await q.query("INSERT INTO order_events (order_id, status, at) SELECT id, status, placed_at FROM orders WHERE id = $1", [orderId]);
    await q.query("UPDATE confirmations SET order_id = $2 WHERE id = $1", [conf.id, orderId]);
    await q.query("DELETE FROM cart_items WHERE user_id = $1", [userId]);
    return { order: await loadOrder(q, userId, orderId) };
  });
  if (!outcome.order)
    throw new DomainError("RECONFIRMATION_REQUIRED",
      `Not placed yet: ${outcome.reasons!.join(" and ")}. Ask the user again, and only after a second yes call place_order with this reconfirmation_id too.`,
      { reconfirmation_id: outcome.reconfirmation, total: outcome.total });
  publish(userId, { type: "cart" });
  announce(userId, outcome.order);
  wakeSimulator();
  return outcome.order;
}

// ---------- lifecycle ----------

export const LIFECYCLE = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type OrderStatus = (typeof LIFECYCLE)[number] | "CANCELLED";
const STAGE_SECONDS: Partial<Record<OrderStatus, number>> = { PLACED: 20, ACCEPTED: 40, PREPARING: 60, OUT_FOR_DELIVERY: 60 };
const stageSeconds = (status: OrderStatus) => (STAGE_SECONDS[status] ?? 0) / config.simulatorSpeed;
const CANCELLABLE: OrderStatus[] = ["PLACED", "ACCEPTED"];

export interface Order {
  id: string; status: OrderStatus; restaurant: { id: string; name: string };
  items: { dish_id: string; name: string; quantity: number; unit_price: number; added_by: string }[];
  total: number; deliver_to: string; eta_minutes: number; placed_at: string; can_cancel: boolean;
  timeline: { status: OrderStatus; at: string }[];
}

async function loadOrder(q: Queryable, userId: string, orderId: string): Promise<Order> {
  const [o] = await q.query(
    "SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1 AND o.user_id = $2",
    [orderId, userId]);
  if (!o) throw new DomainError("NOT_FOUND", "This user has no order with that id.");
  const items = await q.query<Order["items"][number]>(
    "SELECT dish_id, name, quantity, unit_price, added_by FROM order_items WHERE order_id = $1 ORDER BY dish_id, added_by", [orderId]);
  const events = await q.query("SELECT status, at FROM order_events WHERE order_id = $1 ORDER BY at", [orderId]);
  return {
    id: o.id, status: o.status, restaurant: { id: o.restaurant_id, name: o.restaurant_name }, items, total: o.total,
    deliver_to: o.address_line, eta_minutes: o.eta_minutes, placed_at: new Date(o.placed_at).toISOString(),
    can_cancel: CANCELLABLE.includes(o.status),
    timeline: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
  };
}

const announce = (userId: string, order: Order) =>
  publish(userId, { type: "order", order_id: order.id, status: order.status, restaurant: order.restaurant.name });

/**
 * Moves due orders one stage on. `next_at` is stored, so a restart or a sleeping host only delays the
 * simulator, and the WHERE on the old status makes concurrent runs harmless.
 */
export async function advanceOrders(db: Db, userId?: string) {
  for (let pass = 0; pass < LIFECYCLE.length; pass++) {
    const due = await db.query(
      `SELECT o.id, o.user_id, o.status, o.next_at, r.name AS restaurant FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.next_at <= now() AND ($1::text IS NULL OR o.user_id = $1) LIMIT 200`, [userId ?? null]);
    if (!due.length) return;
    for (const o of due) {
      const next = LIFECYCLE[LIFECYCLE.indexOf(o.status) + 1]!;
      const nextAt = next === "DELIVERED" ? null : new Date(new Date(o.next_at).getTime() + stageSeconds(next) * 1000);
      const moved = await db.tx(async (q) => {
        const rows = await q.query("UPDATE orders SET status = $3, next_at = $4 WHERE id = $1 AND status = $2 RETURNING id", [o.id, o.status, next, nextAt]);
        if (rows.length) await q.query("INSERT INTO order_events (order_id, status, at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [o.id, next, o.next_at]);
        return rows.length > 0;
      });
      if (moved) publish(o.user_id, { type: "order", order_id: o.id, status: next, restaurant: o.restaurant });
    }
  }
}

const RETRY_SECONDS = 30;
const simulators = new Set<() => void>();
/** Tells the simulator that there is a new order to move along. */
const wakeSimulator = () => simulators.forEach((wake) => wake());

/**
 * Sleeps until the next order is due, and does not touch the database while nothing is on its way.
 * Free Postgres hosts bill the hours a database is awake, so polling would use up the month.
 */
export function startSimulator(db: Db): () => Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let again = false;
  let stopped = false;

  const step = async () => {
    let seconds: number | null = RETRY_SECONDS;
    try {
      await advanceOrders(db);
      const [next] = await db.query("SELECT extract(epoch FROM min(next_at) - now())::float8 AS seconds FROM orders WHERE next_at IS NOT NULL");
      seconds = next!.seconds;
    } catch (error) {
      if (!stopped) console.error("simulator:", (error as Error).message);
    }
    if (seconds !== null && !stopped) timer = setTimeout(wake, Math.max(50, seconds * 1000 + 20));
  };
  const wake = () => {
    if (stopped) return;
    if (running) { again = true; return; }
    clearTimeout(timer);
    running = step().finally(() => {
      running = undefined;
      if (again) { again = false; wake(); }
    });
  };

  simulators.add(wake);
  wake(); // orders left over from before a restart
  return async () => {
    stopped = true;
    simulators.delete(wake);
    clearTimeout(timer);
    await running;
  };
}

async function latestOrderId(q: Queryable, userId: string): Promise<string> {
  const [row] = await q.query("SELECT id FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1", [userId]);
  if (!row) throw new DomainError("NOT_FOUND", "This user has no orders yet.");
  return row.id;
}

export async function trackOrder(db: Db, userId: string, orderId?: string): Promise<Order> {
  await advanceOrders(db, userId);
  return loadOrder(db, userId, orderId ?? (await latestOrderId(db, userId)));
}

export async function cancelOrder(db: Db, userId: string, orderId: string): Promise<Order> {
  await advanceOrders(db, userId);
  const order = await db.tx(async (q) => {
    const rows = await q.query(
      "UPDATE orders SET status = 'CANCELLED', next_at = NULL WHERE id = $1 AND user_id = $2 AND status = ANY($3) RETURNING id", [orderId, userId, CANCELLABLE]);
    const current = await loadOrder(q, userId, orderId); // throws NOT_FOUND for someone else's order
    if (!rows.length) throw new DomainError("CANNOT_CANCEL", `The order is ${current.status}; it can only be cancelled before the kitchen starts.`, { status: current.status });
    await q.query("INSERT INTO order_events (order_id, status, at) VALUES ($1, 'CANCELLED', now())", [orderId]);
    return loadOrder(q, userId, orderId);
  });
  announce(userId, order);
  return order;
}

// ---------- history ----------

export interface History {
  orders: Order[];
  usuals: { restaurant: string; dish_id: string; dish: string; times_ordered: number; usual_quantity: number }[];
}

/** Recent orders plus the most-ordered dish per restaurant: "your usual from Dosa House 41". */
export async function orderHistory(db: Db, userId: string, restaurant?: string): Promise<History> {
  await advanceOrders(db, userId);
  const like = restaurant ? `%${restaurant.toLowerCase().replace(/[%_\\]/g, "")}%` : "%";
  const ids = await db.query(
    `SELECT o.id FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.user_id = $1 AND lower(r.name) LIKE $2 ORDER BY o.placed_at DESC LIMIT 5`, [userId, like]);
  const usuals = await db.query<History["usuals"][number]>(
    `SELECT DISTINCT ON (restaurant) * FROM (
       SELECT r.name AS restaurant, i.dish_id, i.name AS dish, count(*)::int AS times_ordered,
              round(avg(i.quantity))::int AS usual_quantity, max(o.placed_at) AS last_at
       FROM orders o JOIN order_items i ON i.order_id = o.id JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.user_id = $1 AND o.status <> 'CANCELLED' AND i.added_by = '' AND lower(r.name) LIKE $2
       GROUP BY r.name, i.dish_id, i.name) t
     ORDER BY restaurant, times_ordered DESC, last_at DESC`, [userId, like]);
  const orders: Order[] = [];
  for (const { id } of ids) orders.push(await loadOrder(db, userId, id));
  return {
    orders,
    usuals: usuals.map(({ restaurant, dish_id, dish, times_ordered, usual_quantity }) => ({ restaurant, dish_id, dish, times_ordered, usual_quantity }))
      .sort((a, b) => b.times_ordered - a.times_ordered),
  };
}
