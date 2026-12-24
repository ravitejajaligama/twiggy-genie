import { useCallback, useEffect, useRef, useState } from "react";
import { api, ALLERGENS, DIETS, label, type Cart, type History, type Order, type User } from "./api.ts";
import { Auth } from "./Auth.tsx";
import { CartPanel } from "./CartPanel.tsx";
import { Chat, type OrderUpdate } from "./Chat.tsx";
import { GroupPage } from "./GroupPage.tsx";
import { Settings } from "./Settings.tsx";

export function Wordmark() {
  return <span className="wordmark">Genie<small>by Twiggy</small></span>;
}

export function App() {
  const group = location.pathname.match(/^\/g\/([\w]+)$/)?.[1];
  return group ? <GroupPage code={group} /> : <Home />;
}

function Home() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  useEffect(() => { api<{ user: User }>("/me").then((r) => setUser(r.user), () => setUser(null)); }, []);
  if (user === undefined) return <main className="center" aria-busy="true"><Wordmark /></main>;
  return user ? <Workspace user={user} setUser={setUser} /> : <Auth onDone={setUser} />;
}

function Workspace({ user, setUser }: { user: User; setUser: (u: User | null) => void }) {
  const [cart, setCart] = useState<Cart | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [updates, setUpdates] = useState<OrderUpdate[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const sequence = useRef(0);

  const refreshCart = useCallback(() => void api<Cart>("/cart").then(setCart, () => {}), []);
  const refreshOrder = useCallback(() => void api<History>("/orders").then((h) => setOrder(h.orders[0] ?? null), () => {}), []);

  // One stream carries every change to this account, including those made from Claude Desktop or a group link.
  useEffect(() => {
    const source = new EventSource("/api/events");
    source.onmessage = (message) => {
      const event = JSON.parse(message.data);
      if (event.type === "ready" || event.type === "cart") refreshCart();
      if (event.type === "ready" || event.type === "order") refreshOrder();
      if (event.type === "order") setUpdates((all) => [...all, { ...event, id: ++sequence.current }]);
    };
    return () => source.close();
  }, [refreshCart, refreshOrder]);

  const logOut = async () => { await api("/auth/logout", "POST").catch(() => {}); setUser(null); };
  const limits = [label(DIETS, user.diet), ...user.allergens.map((a) => `no ${label(ALLERGENS, a).toLowerCase()}`)].join(", ");

  return (
    <div className="workspace">
      <header className="bar">
        <Wordmark />
        <button className="limits" onClick={() => setSettingsOpen(true)} title="Edit profile"><span>{limits}</span><small>{user.city}</small></button>
        <button className="cart-toggle" onClick={() => setCartOpen(!cartOpen)} aria-expanded={cartOpen}>Cart{cart?.item_count ? ` (${cart.item_count})` : ""}</button>
      </header>
      <Chat user={user} updates={updates} />
      <aside className={cartOpen ? "side open" : "side"} aria-label="Cart and order">
        <CartPanel cart={cart} order={order} onCart={setCart} onOrder={setOrder} onClose={() => setCartOpen(false)} />
      </aside>
      {settingsOpen && <Settings user={user} onSaved={setUser} onClose={() => setSettingsOpen(false)} onLogOut={logOut} />}
    </div>
  );
}
