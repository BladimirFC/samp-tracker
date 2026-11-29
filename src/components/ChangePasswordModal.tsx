import { useState, type FormEvent } from "react";
import { api } from "../lib/api";
import type { Session } from "../types";
import { Modal } from "./Modal";

export function ChangePasswordModal({ token, onClose, onChanged }: { token: string; onClose: () => void; onChanged: (session: Session) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const currentPassword = String(fields.get("currentPassword") || "");
    const newPassword = String(fields.get("newPassword") || "");
    if (newPassword !== fields.get("confirmation")) { setError("Las contraseñas no coinciden."); return; }
    if (newPassword === currentPassword) { setError("La nueva contraseña debe ser diferente."); return; }
    setBusy(true); setError("");
    try {
      const next = await api<Session>("/auth/change-password", token, { method: "POST", body: { currentPassword, newPassword } });
      onChanged(next);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "No se pudo cambiar la contraseña.");
    } finally { setBusy(false); }
  }
  return <Modal title="Cambiar contraseña" onClose={() => { if (!busy) onClose(); }}><div className="settings-card"><p>Al guardar, se cerrarán tus otras sesiones y conservarás la sesión actual.</p><form onSubmit={submit}>
    {error && <div className="form-error" role="alert">{error}</div>}
    <label>Contraseña actual<input name="currentPassword" type="password" autoComplete="current-password" required disabled={busy}/></label>
    <label>Nueva contraseña<input name="newPassword" type="password" autoComplete="new-password" required minLength={12} maxLength={128} disabled={busy}/></label>
    <small className="muted">Mínimo 12 caracteres.</small>
    <label>Confirmar nueva contraseña<input name="confirmation" type="password" autoComplete="new-password" required minLength={12} maxLength={128} disabled={busy}/></label>
    <button className="button button-primary" disabled={busy}>{busy ? "Guardando…" : "Guardar nueva contraseña"}</button>
    <button className="button" type="button" onClick={onClose} disabled={busy}>Cancelar</button>
  </form></div></Modal>;
}
