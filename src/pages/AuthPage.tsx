import { Bug, CheckCircle2, Download, ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api } from "../lib/api";
import type { Session, User } from "../types";

export function AuthPage({ onAuthenticated, notice = "" }: { onAuthenticated: (session: Session) => void; notice?: string }) {
  const [mode, setMode] = useState<"login" | "register" | "change" | "recover">("login");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [success, setSuccess] = useState("");
  function switchMode(next: typeof mode) { if (!busy) { setMode(next); setError(""); setSuccess(""); } }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || mode === "recover") return;
    setBusy(true);
    setError("");
    setSuccess("");
    const fields = new FormData(event.currentTarget);
    const username = String(fields.get("username") || "").trim();
    const password = String(fields.get("password") || "");
    try {
      if (mode === "register") {
        const name = String(fields.get("name") || "").trim();
        await api<User>("/register", undefined, { method: "POST", body: { name, username, password } });
        setMode("login");
        return;
      }
      if (mode === "change") {
        const newPassword = String(fields.get("newPassword") || "");
        if (newPassword !== fields.get("confirmation")) { setError("Las contraseñas no coinciden."); return; }
        if (newPassword === password) { setError("La nueva contraseña debe ser diferente."); return; }
        const session = await api<Session>("/login", undefined, { method: "POST", body: { username, password } });
        const endpoint = session.user.mustChangePassword ? "/auth/complete-password-reset" : "/auth/change-password";
        await api<Session>(endpoint, session.token, { method: "POST", body: { currentPassword: password, newPassword } });
        setMode("login");
        setSuccess("Contraseña actualizada correctamente. Inicia sesión con tu nueva contraseña.");
        return;
      }
      onAuthenticated(await api<Session>("/login", undefined, { method: "POST", body: { username, password } }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "No se pudo iniciar sesión.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <section className="auth-hero">
        <img className="auth-logo" src="/logo.png" alt="Legacy Roleplay" />
        <p className="eyebrow">Development control center</p>
        <h1>Los problemas claros se convierten en <em>mejores versiones.</em></h1>
        <p>Centralizá reportes, responsables y entregas del servidor en un solo lugar.</p>
        <a className="button button-inline launcher-auth-link" href="/launcher"><Download size={17} /> Descargar Legacy Launcher</a>
        <div className="auth-benefits"><span><Bug size={17} /> Seguimiento preciso</span><span><CheckCircle2 size={17} /> Flujo verificable</span><span><ShieldCheck size={17} /> Roles definidos</span></div>
      </section>
      <section className="auth-panel">
        <form key={mode} className="auth-card" onSubmit={submit}>
          <p className="eyebrow">Acceso al tracker</p>
          <h2>{mode === "login" ? "Bienvenido de vuelta" : mode === "register" ? "Crear una cuenta" : mode === "change" ? "Cambiar contraseña" : "Recuperar contraseña"}</h2>
          <p className="muted">{mode === "login" ? "Ingresá para continuar con tu equipo." : mode === "register" ? "Tu cuenta comenzará con el rol Tester." : mode === "change" ? "Usa tu contraseña actual o la temporal que te entregó el CEO." : "Si no recuerdas tu contraseña, solicita un restablecimiento al CEO del equipo."}</p>
          {error || (mode === "login" && notice && !success) ? <div className="form-error" role="alert">{error || notice}</div> : null}
          {success && <div className="success-message" role="status">{success}</div>}
          {mode === "recover" ? <>
            <p>Una vez verificada tu identidad, el CEO podrá generar una contraseña temporal válida durante 24 horas. No compartas tu contraseña anterior.</p>
            <button className="button button-primary" type="button" onClick={() => switchMode("change")}>Ya tengo una contraseña temporal</button>
            <button className="text-button" type="button" onClick={() => switchMode("login")}>Volver al inicio de sesión</button>
          </> : <>
            {mode === "register" && <label>Nombre visible<input name="name" autoComplete="name" required disabled={busy} /></label>}
            <label>Usuario<input name="username" autoComplete="username" required disabled={busy} /></label>
            <label>{mode === "change" ? "Contraseña actual o temporal" : "Contraseña"}<input name="password" type="password" autoComplete={mode === "register" ? "new-password" : "current-password"} minLength={mode === "register" ? 6 : undefined} required disabled={busy} /></label>
            {mode === "change" && <>
              <label>Nueva contraseña<input name="newPassword" type="password" autoComplete="new-password" minLength={12} maxLength={128} required disabled={busy} /></label>
              <small className="muted">Mínimo 12 caracteres.</small>
              <label>Confirmar nueva contraseña<input name="confirmation" type="password" autoComplete="new-password" minLength={12} maxLength={128} required disabled={busy} /></label>
            </>}
            <button className="button button-primary" disabled={busy}>{busy ? "Procesando…" : mode === "login" ? "Ingresar" : mode === "register" ? "Crear cuenta" : "Guardar nueva contraseña"}</button>
            {mode === "login" && <>
              <button className="text-button" type="button" disabled={busy} onClick={() => switchMode("recover")}>¿Olvidaste tu contraseña?</button>
              <button className="text-button" type="button" disabled={busy} onClick={() => switchMode("change")}>Cambiar contraseña</button>
            </>}
            {mode !== "change" && <button className="button button-discord" type="button" disabled={busy} onClick={() => { window.location.href = "/api/auth/discord"; }}>Continuar con Discord</button>}
            <button className="text-button" type="button" disabled={busy} onClick={() => switchMode(mode === "login" ? "register" : "login")}>{mode === "login" ? "¿No tenés cuenta? Registrate" : "Volver al inicio de sesión"}</button>
          </>}
        </form>
      </section>
    </main>
  );
}
