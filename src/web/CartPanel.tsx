import { useState } from "react";
import { api, rupees, type Cart, type Order } from "./api.ts";

const STAGES: [Order["status"], string][] = [["PLACED", "Placed"], ["ACCEPTED", "Accepted"], ["PREPARING", "Preparing"], ["OUT_FOR_DELIVERY", "On the way"], ["DELIVERED", "Delivered"]];

export function CartPanel({ cart, order, onCart, onOrder, onClose }: { cart: Cart | null; order: Order | null; onCart: (c: Cart) => void; onOrder: (o: Order) => void; onClose: () => void }) {
  const [error, setError] = useState("");
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);
  const attempt = async (work: () => Promise<void>) => { setError(""); try { await work(); } catch (e) { setError((e as Error).message); } };
  const setQuantity = (dish: string, quantity: number, added_by: string) => attempt(async () => onCart(await api<Cart>(`/cart/items/${dish}`, "PATCH", { quantity, added_by })));
  const share = () => attempt(async () => { setLink(`${location.origin}/g/${(await api<{ code: string }>("/group", "POST")).code}`); setCopied(false); });
  const stage = order ? STAGES.findIndex(([s]) => s === order.status) : -1;

  return (
    <>
      <section className="panel">
        <div className="row"><h2>Your cart</h2><button className="quiet only-small" onClick={onClose}>Back to chat</button></div>
        {!cart?.items.length ? <p className="empty">Nothing here yet. Tell Genie what you feel like and it will fill this in.</p> : (
          <>
            <p className="from">From {cart.restaurant!.name}</p>
            <ul className="lines">
              {cart.items.map((i) => (
                <li key={i.dish_id + i.added_by}>
                  <span className="name">{i.name}{i.added_by && <small>for {i.added_by}</small>}</span>
                  <span className="stepper">
                    <button aria-label={`One less ${i.name}`} onClick={() => setQuantity(i.dish_id, i.quantity - 1, i.added_by)}>−</button>
                    <output>{i.quantity}</output>
                    <button aria-label={`One more ${i.name}`} disabled={i.quantity >= 50} onClick={() => setQuantity(i.dish_id, i.quantity + 1, i.added_by)}>+</button>
                  </span>
                  <span className="price">{rupees(i.line_total)}</span>
                </li>
              ))}
            </ul>
            <p className="total"><span>Total</span><strong>{rupees(cart.total)}</strong></p>
            <p className="hint">About {cart.eta_minutes} minutes to you.{cart.over_budget && <span className="warn"> Above your usual {rupees(cart.budget!)}.</span>}</p>
            {link ? (
              <div className="share">
                <input readOnly value={link} aria-label="Group order link" onFocus={(e) => e.target.select()} />
                <button className="secondary" onClick={() => navigator.clipboard.writeText(link).then(() => setCopied(true))}>{copied ? "Copied" : "Copy"}</button>
              </div>
            ) : <button className="secondary" onClick={share}>Let friends add to this order</button>}
          </>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
      {order && (
        <section className="panel">
          <h2>{order.status === "DELIVERED" ? "Last order" : order.status === "CANCELLED" ? "Cancelled order" : "Live order"}</h2>
          <p className="from">{order.restaurant.name}, {rupees(order.total)}</p>
          {order.status !== "CANCELLED" && (
            <ol className="stages">
              {STAGES.map(([status, name], i) => {
                const at = order.timeline.find((t) => t.status === status)?.at;
                return <li key={status} className={i < stage ? "past" : i === stage ? "now" : ""} aria-current={i === stage ? "step" : undefined}>
                  <span>{name}</span>{at && <time dateTime={at}>{new Date(at).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}</time>}</li>;
              })}
            </ol>
          )}
          {order.can_cancel && <button className="quiet" onClick={() => attempt(async () => onOrder(await api<Order>(`/orders/${order.id}/cancel`, "POST")))}>Cancel this order</button>}
        </section>
      )}
    </>
  );
}
