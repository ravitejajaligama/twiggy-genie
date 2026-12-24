import { useCallback, useEffect, useState } from "react";
import { api, rupees, type GroupView } from "./api.ts";
import { Wordmark } from "./App.tsx";

export function GroupPage({ code }: { code: string }) {
  const [view, setView] = useState<GroupView | null>(null);
  const [name, setName] = useState(() => localStorage.getItem("guest") ?? "");
  const [error, setError] = useState("");
  const [added, setAdded] = useState("");
  const load = useCallback(() => void api<GroupView>(`/group/${code}`).then(setView, (e) => { setError(e.message); setView(null); }), [code]);
  useEffect(() => { load(); const timer = setInterval(load, 5000); return () => clearInterval(timer); }, [load]);

  const add = async (dish: GroupView["menu"][number]) => {
    setError("");
    if (!name.trim()) return setError("Add your name first, so everyone knows whose dish it is.");
    localStorage.setItem("guest", name.trim());
    try {
      setView(await api<GroupView>(`/group/${code}/items`, "POST", { guest: name.trim(), dish_id: dish.id, quantity: 1 }));
      setAdded(`${dish.name} is in the cart.`);
    } catch (e) { setError((e as Error).message); }
  };

  return (
    <main className="group">
      <header className="bar"><Wordmark /></header>
      {!view ? <p className="empty">{error || "Opening the group order…"}</p> : (
        <>
          <h1>{view.host} is ordering from {view.restaurant.name}</h1>
          <p>Add what you want. {view.host} reviews the cart and places the order.</p>
          <label className="field">Your name<input value={name} maxLength={30} onChange={(e) => setName(e.target.value)} autoComplete="given-name" /></label>
          <p className={error ? "error" : "ok"} role="status">{error || added}</p>
          <section className="panel"><h2>In the cart</h2>
            <ul className="lines plain">{view.items.map((i, n) => <li key={n}><span className="name">{i.quantity} × {i.name}<small>for {i.added_by || view.host}</small></span></li>)}</ul></section>
          <h2>Menu</h2>
          <ul className="menu">
            {view.menu.map((d) => (
              <li key={d.id}><span className={`mark ${d.veg_type}`} role="img" aria-label={d.veg_type} /><span className="name">{d.name}</span><span className="price">{rupees(d.price)}</span>
                <button className="secondary" onClick={() => add(d)} aria-label={`Add ${d.name}`}>Add</button></li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
