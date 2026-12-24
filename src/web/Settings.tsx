import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, type User } from "./api.ts";
import { draftFrom, ProfileFields } from "./ProfileFields.tsx";

export function Settings({ user, onSaved, onClose, onLogOut }: { user: User; onSaved: (u: User) => void; onClose: () => void; onLogOut: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [profile, setProfile] = useState(draftFrom(user));
  const [error, setError] = useState("");
  const [token, setToken] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      onSaved((await api<{ user: User }>("/me/profile", "PUT", profile)).user);
      onClose();
    } catch (err) { setError((err as Error).message); }
  };
  const makeToken = () => api<{ token: string }>("/me/mcp-token", "POST").then((r) => { setToken(r.token); setCopied(false); }, (err) => setError(err.message));
  const setup = JSON.stringify({ mcpServers: { twiggy: { command: "npx", args: ["-y", "mcp-remote", `${location.origin}/mcp`, "--header", `Authorization: Bearer ${token}`] } } }, null, 2);

  return (
    <dialog ref={dialog} className="settings" onClose={onClose} aria-labelledby="settings-title">
      <form onSubmit={save}>
        <div className="row"><h2 id="settings-title">Your profile</h2><button type="button" className="quiet" onClick={onClose}>Close</button></div>
        <ProfileFields value={profile} onChange={setProfile} />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary">Save profile</button>
      </form>
      <section>
        <h2>Order from another assistant</h2>
        <p>Claude Desktop, Cursor and other MCP clients can order as you, with the same limits. Making a new token turns the old one off.</p>
        {token ? (
          <>
            <pre tabIndex={0}>{setup}</pre>
            <button className="secondary" onClick={() => navigator.clipboard.writeText(setup).then(() => setCopied(true))}>{copied ? "Copied" : "Copy setup"}</button>
            <p className="hint">Treat this like a password. It is shown only once.</p>
          </>
        ) : <button className="secondary" onClick={makeToken}>Create a token</button>}
      </section>
      <button className="link" onClick={onLogOut}>Log out {user.email}</button>
    </dialog>
  );
}
