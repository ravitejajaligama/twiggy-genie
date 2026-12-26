import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { api, rupees, streamChat, type Preview, type Suggestions, type User } from "./api.ts";
import { canListen, canSpeak, listen, speak } from "./voice.ts";

export interface OrderUpdate { id: number; order_id: string; status: string; restaurant: string }
interface Step { id: string; name: string; args: any; ok?: boolean; result?: any; ms?: number }
type Item =
  | { kind: "user"; text: string }
  | { kind: "genie"; text: string; steps: Step[]; notice?: string; error?: string; streaming: boolean }
  | { kind: "update"; update: OrderUpdate };
type Reply = Extract<Item, { kind: "genie" }>;

const UPDATE_TEXT: Record<string, string> = {
  PLACED: "Order sent to", ACCEPTED: "Order accepted by", PREPARING: "Your food is being cooked at", OUT_FOR_DELIVERY: "Your rider has left", DELIVERED: "Delivered from", CANCELLED: "Order cancelled at",
};

const WEATHER_TEXT: Record<string, string> = { rain: "raining", snow: "snowing", fog: "foggy", thunderstorm: "stormy" };

export function Chat({ user, updates }: { user: User; updates: OrderUpdate[] }) {
  const [items, setItems] = useState<Item[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [aloud, setAloud] = useState(false);
  const [voiceError, setVoiceError] = useState("");
  const [ideas, setIdeas] = useState<Suggestions | null>(null);
  const conversation = useRef<string | undefined>(undefined);
  const abort = useRef<AbortController | null>(null);
  const stopListening = useRef<() => void>(() => {});
  const end = useRef<HTMLDivElement>(null);
  const seen = useRef(0);

  useEffect(() => { api<Suggestions>("/suggestions").then(setIdeas, () => {}); }, [user]);
  useEffect(() => {
    const fresh = updates.filter((u) => u.id > seen.current);
    if (!fresh.length) return;
    seen.current = fresh.at(-1)!.id;
    setItems((all) => [...all, ...fresh.map((update): Item => ({ kind: "update", update }))]);
  }, [updates]);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [items]);

  const patchReply = (change: (r: Reply) => Reply) => setItems((all) => {
    const at = all.findLastIndex((i) => i.kind === "genie");
    return all.map((item, i) => (i === at ? change(item as Reply) : item));
  });

  const send = async (text: string) => {
    if (!text.trim() || busy) return;
    setDraft("");
    setBusy(true);
    setItems((all) => [...all, { kind: "user", text }, { kind: "genie", text: "", steps: [], streaming: true }]);
    abort.current = new AbortController();
    let spoken = "";
    try {
      await streamChat(text, conversation.current, (e) => {
        if (e.type === "start") conversation.current = e.conversation_id;
        if (e.type === "text") { spoken += e.delta; patchReply((r) => ({ ...r, text: r.text + e.delta })); }
        if (e.type === "tool_start") patchReply((r) => ({ ...r, steps: [...r.steps, { id: e.id, name: e.name, args: e.args }] }));
        if (e.type === "tool_end") patchReply((r) => ({ ...r, steps: r.steps.map((s) => (s.id === e.id ? { ...s, ok: e.ok, result: e.result, ms: e.ms } : s)) }));
        if (e.type === "notice") { spoken = ""; patchReply((r) => ({ ...r, text: "", notice: e.text })); }
        if (e.type === "error") patchReply((r) => ({ ...r, error: e.message }));
      }, abort.current.signal);
      if (aloud) speak(spoken);
    } catch (e) {
      if ((e as Error).name !== "AbortError") patchReply((r) => ({ ...r, error: (e as Error).message }));
      else patchReply((r) => ({ ...r, notice: "Stopped." }));
    }
    patchReply((r) => ({ ...r, streaming: false }));
    setBusy(false);
  };

  const toggleMic = () => {
    if (listening) return stopListening.current();
    setVoiceError("");
    setListening(true);
    stopListening.current = listen(
      (text, final) => { setDraft(text); if (final) void send(text); },
      (error) => { setListening(false); if (error) setVoiceError(error); });
  };

  const startOver = () => { abort.current?.abort(); conversation.current = undefined; setItems([]); };
  const lastReply = items.findLastIndex((i) => i.kind === "genie");
  const lastUser = items.findLastIndex((i) => i.kind === "user");

  return (
    <main className="chat">
      <div className="log" role="log" aria-live="polite">
        {!items.length && (
          <div className="welcome">
            <h1>What are you hungry for, {user.name.split(" ")[0]}?</h1>
            <p>Name a dish, a mood, a budget or a deadline. English or Hinglish, typed or spoken.</p>
            {ideas && <p className="hint">{ideas.weather && `${ideas.weather.temperature_c}°C and ${WEATHER_TEXT[ideas.weather.condition] ?? ideas.weather.condition} in ${user.city}. `}{ideas.reason}.
              {ideas.weather && <> <a href={ideas.weather.source === "Open-Meteo" ? "https://open-meteo.com/" : "https://wttr.in/"} target="_blank" rel="noreferrer">Weather by {ideas.weather.source}</a></>}</p>}
            <div className="ideas">
              {ideas?.usual && <button onClick={() => send(`My usual from ${ideas.usual!.restaurant}`)}>My usual: {ideas.usual.dish}</button>}
              {ideas?.picks.map((p) => <button key={p.dish_id} onClick={() => send(`${p.name.replace(/ \(.*\)$/, "")} from ${p.restaurant}`)}>{p.name.replace(/ \(.*\)$/, "")}<small>{rupees(p.price)}, {p.restaurant}</small></button>)}
              <button onClick={() => send("Something spicy under 300 that arrives in 30 minutes")}>Something spicy under ₹300 in 30 minutes</button>
              <button onClick={() => send("Kuch halka chahiye, 250 ke andar")}>Kuch halka chahiye, 250 ke andar</button>
            </div>
          </div>
        )}
        {items.map((item, i) => {
          if (item.kind === "user") return <p key={i} className="said">{item.text}</p>;
          if (item.kind === "update") return <p key={i} className="update">{UPDATE_TEXT[item.update.status]} {item.update.restaurant}</p>;
          const preview = item.steps.findLast((s) => s.name === "preview_order" && s.ok)?.result as Preview | undefined;
          const live = i === lastReply && lastUser < i && !busy;
          return (
            <article key={i} className="reply">
              {item.steps.length > 0 && <Trace steps={item.steps} />}
              {item.notice && <p className="hint">{item.notice}</p>}
              {item.text && <Prose text={item.text} />}
              {item.streaming && !item.text && !item.steps.length && <p className="thinking">Thinking</p>}
              {item.error && <p className="error" role="alert">{item.error}</p>}
              {preview && !item.streaming && <PreviewCard preview={preview} live={live} onSay={send} />}
            </article>
          );
        })}
        <div ref={end} />
      </div>
      <form className="composer" onSubmit={(e) => { e.preventDefault(); void send(draft); }}>
        {voiceError && <p className="error" role="alert">{voiceError}</p>}
        <div className="box">
          <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={listening ? "Listening…" : "Tell Genie what you want"} aria-label="Message to Genie" maxLength={1000} autoFocus />
          {canListen && <button type="button" className={listening ? "mic on" : "mic"} onClick={toggleMic} aria-pressed={listening} disabled={busy}>{listening ? "Stop" : "Speak"}</button>}
          {busy ? <button type="button" className="primary" onClick={() => abort.current?.abort()}>Stop</button> : <button className="primary" disabled={!draft.trim()}>Send</button>}
        </div>
        <div className="under">
          {canSpeak && <label><input type="checkbox" checked={aloud} onChange={(e) => { setAloud(e.target.checked); if (!e.target.checked) speechSynthesis.cancel(); }} /> Read replies aloud</label>}
          {items.length > 0 && <button type="button" className="link" onClick={startOver}>New chat</button>}
        </div>
      </form>
    </main>
  );
}

function PreviewCard({ preview, live, onSay }: { preview: Preview; live: boolean; onSay: (text: string) => void }) {
  return (
    <section className="ticket" aria-label="Order preview">
      <h3>{preview.cart.restaurant!.name}</h3>
      <ul>{preview.cart.items.map((i) => <li key={i.dish_id + i.added_by}><span>{i.quantity} × {i.name}{i.added_by && ` (${i.added_by})`}</span><span>{rupees(i.line_total)}</span></li>)}</ul>
      <p className="total"><span>Total</span><strong>{rupees(preview.total)}</strong></p>
      <p className="hint">{preview.eta_minutes} minutes to {preview.deliver_to}</p>
      {preview.requires_reconfirmation && <p className="warn">{preview.reconfirmation_reasons.join(" and ")}. Genie will ask you twice.</p>}
      {live && <div className="actions"><button className="primary" onClick={() => onSay("Yes")}>Yes, order it</button><button className="secondary" onClick={() => onSay("No, not now")}>Not now</button></div>}
    </section>
  );
}

/** Some refusals are written for the model; these are the same facts for a person. */
const REFUSALS: Record<string, string> = {
  RECONFIRMATION_REQUIRED: "Held back: this total needs a second yes", CART_CHANGED: "Held back: the cart changed after the preview",
  CONFIRMATION_EXPIRED: "Held back: the preview expired", DIFFERENT_RESTAURANT: "Held back: the cart is from another restaurant",
};

function describe({ name, args, ok, result }: Step): string {
  if (ok === undefined) return ({ search_restaurants: "Searching", get_menu: "Reading the menu", add_to_cart: "Adding to the cart", update_cart_item: "Changing the cart", preview_order: "Preparing a preview", place_order: "Placing the order" } as Record<string, string>)[name] ?? "Checking";
  if (!ok) return REFUSALS[result.code] ?? `Refused: ${result.message}`;
  switch (name) {
    case "search_restaurants": return `Searched ${args.query ? `“${args.query}”` : args.cuisine ?? "nearby restaurants"}: ${result.total_dishes} ${result.total_dishes === 1 ? "dish fits" : "dishes fit"}`;
    case "get_menu": return `Read the menu of ${result.restaurant.name}`;
    case "add_to_cart": return `Added ${args.quantity ?? 1} × ${result.items.find((i: any) => i.dish_id === args.dish_id)?.name ?? args.dish_id}`;
    case "update_cart_item": return args.quantity ? `Set quantity to ${args.quantity}` : "Removed a dish";
    case "preview_order": return `Checked the cart: ${rupees(result.total)}`;
    case "place_order": return "Placed the order";
    case "track_order": return `Order is ${result.status.toLowerCase().replaceAll("_", " ")}`;
    case "cancel_order": return "Cancelled the order";
    case "view_cart": return "Looked at the cart";
    case "get_order_history": return `Looked at ${result.orders.length} past orders`;
    default: return name.replaceAll("_", " ");
  }
}

function Trace({ steps }: { steps: Step[] }) {
  return (
    <ol className="trace" aria-label="What Genie did">
      {steps.map((s) => (
        <li key={s.id} className={s.ok === undefined ? "running" : s.ok ? "" : "refused"}>
          <details>
            <summary>{describe(s)}{s.ms !== undefined && <small>{s.ms} ms</small>}</summary>
            <pre tabIndex={0}>{`${s.name}(${JSON.stringify(s.args, null, 2)})\n\n${JSON.stringify(s.result, null, 2) ?? ""}`}</pre>
          </details>
        </li>
      ))}
    </ol>
  );
}

/** Just enough Markdown for chat replies: paragraphs, lists and bold. Builds elements, never HTML strings. */
function Prose({ text }: { text: string }) {
  const bold = (line: string): ReactNode => line.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : <Fragment key={i}>{part}</Fragment>));
  const blocks: { type: "p" | "ul" | "ol"; lines: string[] }[] = [];
  let open = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) { open = false; continue; }
    const type = /^[-*•] /.test(line) ? "ul" : /^\d+[.)] /.test(line) ? "ol" : "p";
    const content = type === "p" ? line : line.replace(/^([-*•]|\d+[.)]) /, "");
    const last = blocks.at(-1);
    if (last && last.type === type && (open || type !== "p")) last.lines.push(content);
    else blocks.push({ type, lines: [content] });
    open = true;
  }
  return <div className="prose">{blocks.map(({ type: Tag, lines }, i) => Tag === "p"
    ? <p key={i}>{lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{bold(l)}</Fragment>)}</p>
    : <Tag key={i}>{lines.map((l, j) => <li key={j}>{bold(l)}</li>)}</Tag>)}</div>;
}
