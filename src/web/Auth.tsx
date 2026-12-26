import { useState, type FormEvent } from "react";
import { api, type User } from "./api.ts";
import { Wordmark } from "./App.tsx";
import { draftFrom, ProfileFields } from "./ProfileFields.tsx";

export function Auth({ onDone }: { onDone: (u: User) => void }) {
  const [signingUp, setSigningUp] = useState(false);
  const [profile, setProfile] = useState(draftFrom());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError("");
    try {
      const { email, password, name } = form;
      const { user } = await api<{ user: User }>(signingUp ? "/auth/signup" : "/auth/login", "POST", signingUp ? { email, password, name, profile } : { email, password });
      onDone(user);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const lookAround = async () => {
    setBusy(true);
    setError("");
    try {
      onDone((await api<{ user: User }>("/auth/guest", "POST")).user);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <main className="auth">
      <section className="pitch">
        <Wordmark />
        <h1>Say what you feel like eating.</h1>
        <p>Genie finds it, checks it against your diet and allergies, and asks before it orders.</p>
        <blockquote>“Kuch teekha, 300 ke andar, 30 minute mein. No peanuts.”</blockquote>
      </section>
      <form className="sheet" onSubmit={submit}>
        <h2>{signingUp ? "Create your account" : "Log in"}</h2>
        {signingUp && <label className="field">Name<input name="name" required maxLength={60} autoComplete="name" /></label>}
        <label className="field">Email<input name="email" type="email" required autoComplete="email" /></label>
        <label className="field">Password<input name="password" type="password" required minLength={signingUp ? 8 : 1} autoComplete={signingUp ? "new-password" : "current-password"} /></label>
        {signingUp && <ProfileFields value={profile} onChange={setProfile} />}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{signingUp ? "Create account" : "Log in"}</button>
        <p className="hint">{signingUp ? "Already have an account?" : "New to Twiggy?"}{" "}
          <button type="button" className="link" onClick={() => { setSigningUp(!signingUp); setError(""); }}>{signingUp ? "Log in" : "Create an account"}</button></p>
        <p className="hint">Just looking? <button type="button" className="link" disabled={busy} onClick={lookAround}>Try it without an account</button></p>
      </form>
    </main>
  );
}
