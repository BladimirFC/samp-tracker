import { useState, type FormEvent } from "react";
import { api } from "../lib/api";
import type { Session } from "../types";

export function PasswordResetPage({ session, onAuthenticated, onLogout }: { session: Session; onAuthenticated: (session: Session) => void; onLogout: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const currentPassword = String(fields.get("currentPassword") || "");
    const newPassword = String(fields.get("newPassword") || "");
    if (newPassword !== fields.get("confirmation")) { setError("Las contraseñas no coinciden."); return; }
    setBusy(true);
    setError("");
    try {
      onAuthenticated(await api<Session>("/auth/complete-password-reset", session.token, { method: "POST", body: { currentPassword, newPassword } }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "No se pudo cambiar la contraseña.");
    } finally { setBusy(false); }
  }
  return <main className="auth-page"><section className="auth-hero"><img className="auth-logo" src="/logo.png" alt="Legacy Roleplay"/><h1>Protege tu cuenta.</h1><p>Tu contraseña temporal vence a las 24 horas de su emisión.</p></section><section className="auth-panel"><form className="auth-card" onSubmit={submit}><p className="eyebrow">Seguridad de la cuenta</p><h2>Cambio de contraseña obligatorio</h2><p className="muted">@{session.user.username}, establece tu propia contraseña para continuar.</p>{error && <div className="form-error" role="alert">{error}</div>}<label>Contraseña temporal<input name="currentPassword" type="password" autoComplete="current-password" required /></label><label>Nueva contraseña<input name="newPassword" type="password" autoComplete="new-password" minLength={12} maxLength={128} required /></label><label>Confirmar nueva contraseña<input name="confirmation" type="password" autoComplete="new-password" minLength={12} maxLength={128} required /></label><button className="button button-primary" disabled={busy}>{busy ? "Guardando…" : "Cambiar contraseña"}</button><button className="text-button" type="button" onClick={onLogout} disabled={busy}>Cerrar sesión</button></form></section></main>;
}
