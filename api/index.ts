import { createHmac, timingSafeEqual, randomBytes, scryptSync } from "node:crypto";
import { webcrypto } from "node:crypto";

// Prefer the restored Vercel integration. Never mix credentials from different stores.
const redisPairs = [
  [process.env.LEGACY_REDIS_KV_REST_API_URL, process.env.LEGACY_REDIS_KV_REST_API_TOKEN],
  [process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN],
  [process.env.UPSTASH_REDIS_REST_URL, process.env.UPSTASH_REDIS_REST_TOKEN],
];
const [redisUrl, redisToken] = redisPairs.find(([url, token]) => url && token) || ["", ""];
const hasRedis = Boolean(redisUrl && redisToken);

const STATE_KEY = "samp-tracker-state";

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

// ─── INTERFACES ────────────────────────────────────────────────────

interface User { id: number; name: string; username: string; password: string; passwordScheme?: "scrypt"; mustChangePassword?: boolean; temporaryPasswordExpiresAt?: number; role: string; color: string; bg: string; avatar: string; discordWebhook: string; discordId?: string; discordAvatar?: string; createdAt: string; }
interface Comment { id: number; text: string; author: string; createdAt: string; }
interface Attachment { id: number; url: string; name: string; added_by: string; created_at: string; }
interface HistoryEntry { user: string; action: string; from: string; to: string; date: string; }
interface Report { id: string; title: string; type: string; priority: string; status: string; description: string; evidence: string; author: string; assignee: string | null; followers: string[]; tags: number[]; comments: Comment[]; attachments: Attachment[]; history: HistoryEntry[]; createdAt: string; updatedAt: string; }
interface Patch { id: string; version: string; date: string; notes: string; bugIds: string[]; createdAt: string; }
interface Tag { id: number; name: string; color: string; }
interface NotificationItem { id: number; type: string; message: string; report_id: string; username: string; read: number; created_at: string; }

interface PasswordAudit { id: string; action: "reset" | "changed"; actorId: number; actorUsername: string; targetId: number; targetUsername: string; date: string; }

interface AppState {
  passwordAudit?: PasswordAudit[];
  nextUserId: number; nextCommentId: number; nextAttachmentId: number; nextTagId: number; nextNotifId: number;
  reportCounter: number; patchCounter: number;
  users: User[];
  reports: Report[];
  patches: Patch[];
  tags: Tag[];
  notifications: NotificationItem[];
  kvSettings: Record<string, string>;
}

// ─── DEFAULTS ──────────────────────────────────────────────────────

const ROLE_COLORS: Record<string, { color: string; bg: string }> = {
  CEO: { color: "#e8c547", bg: "rgba(232,197,71,0.15)" },
  Developer: { color: "#bc8cff", bg: "rgba(188,140,255,0.15)" },
  Tester: { color: "#58a6ff", bg: "rgba(88,166,255,0.15)" },
};

const STATUSES = ["Pendiente", "En revisión", "En desarrollo", "Esperando pruebas", "Solucionado", "Cerrado"] as const;
const PRIORITIES = ["Crítica", "Alta", "Media", "Baja"] as const;
const REPORT_TYPES = ["Bug", "Exploit", "Sugerencia", "Optimización", "Mejora"] as const;

function canonicalStatus(value: unknown) {
  const aliases: Record<string, string> = {
    "En revision": "En revisión",
    "En revisión": "En revisión",
  };
  return aliases[String(value || "")] || String(value || "");
}

function canonicalPriority(value: unknown) {
  const aliases: Record<string, string> = {
    Critica: "Crítica",
    "Crítica": "Crítica",
  };
  return aliases[String(value || "")] || String(value || "");
}

function canonicalType(value: unknown) {
  const aliases: Record<string, string> = {
    Optimizacion: "Optimización",
    "Optimización": "Optimización",
  };
  return aliases[String(value || "")] || String(value || "");
}

const DEFAULT_STATE: AppState = {
  nextUserId: 2, nextCommentId: 1, nextAttachmentId: 1, nextTagId: 1, nextNotifId: 1,
  reportCounter: 1, patchCounter: 1,
  users: [{
    id: 1, name: "Admin", username: "admin", password: "admin123", role: "CEO",
    color: ROLE_COLORS.CEO.color, bg: ROLE_COLORS.CEO.bg, avatar: "", discordWebhook: "", createdAt: new Date().toISOString(),
  }],
  reports: [],
  patches: [],
  tags: [
    { id: 1, name: "urgente", color: "#dc2626" },
    { id: 2, name: "UI", color: "#2563eb" },
    { id: 3, name: "backend", color: "#16a34a" },
  ],
  notifications: [],
  kvSettings: {},
};

// ─── IN-MEMORY STATE ───────────────────────────────────────────────

let state: AppState = JSON.parse(JSON.stringify(DEFAULT_STATE));

// ─── KV PERSISTENCE ────────────────────────────────────────────────

async function redisCommand(command: unknown[]) {
  const response = await fetch(redisUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${redisToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  if (!response.ok) throw new Error(`Redis respondió ${response.status}`);
  const payload = await response.json() as { result?: unknown; error?: string };
  if (payload.error) throw new Error(payload.error);
  return payload.result;
}

class StorageUnavailable extends Error {
  constructor() { super("El almacenamiento del tracker no está disponible. Inténtalo de nuevo."); }
}

async function loadState() {
  if (!hasRedis) {
    if (process.env.VERCEL === "1") throw new StorageUnavailable();
    return;
  }
  try {
    const raw = await redisCommand(["GET", STATE_KEY]);
    const saved = typeof raw === "string" ? JSON.parse(raw) as AppState : raw as AppState | null;
    if (saved && typeof saved === "object") {
      state = saved;
      const changed = safeInit(state);
      if (changed) await saveState();
    } else if (process.env.VERCEL === "1") {
      throw new StorageUnavailable();
    }
  } catch {
    console.error("[tracker] Could not read persistent state");
    throw new StorageUnavailable();
  }
}

async function saveState() {
  if (!hasRedis) {
    if (process.env.VERCEL === "1") throw new StorageUnavailable();
    return;
  }
  try {
    await redisCommand(["SET", STATE_KEY, JSON.stringify(state)]);
  } catch {
    console.error("[tracker] Could not persist state");
    throw new StorageUnavailable();
  }
}

function safeInit(s: AppState) {
  let changed = false;
  if (!Array.isArray(s.reports)) { s.reports = []; changed = true; }
  if (!Array.isArray(s.patches)) { s.patches = []; changed = true; }
  if (!Array.isArray(s.users)) { s.users = DEFAULT_STATE.users; changed = true; }
  if (!Array.isArray(s.tags)) { s.tags = DEFAULT_STATE.tags; changed = true; }
  if (!Array.isArray(s.notifications)) { s.notifications = []; changed = true; }
  if (typeof s.kvSettings !== "object") { s.kvSettings = {}; changed = true; }
  if (!Number.isInteger(s.nextUserId) || s.nextUserId < 1) { s.nextUserId = Math.max(1, ...s.users.map(u => u.id + 1)); changed = true; }
  if (!Number.isInteger(s.nextCommentId) || s.nextCommentId < 1) { s.nextCommentId = Math.max(1, ...s.reports.flatMap(r => (r.comments || []).map(c => c.id + 1))); changed = true; }
  if (!Number.isInteger(s.nextAttachmentId) || s.nextAttachmentId < 1) { s.nextAttachmentId = Math.max(1, ...s.reports.flatMap(r => (r.attachments || []).map(a => a.id + 1))); changed = true; }
  if (!Number.isInteger(s.nextTagId) || s.nextTagId < 1) { s.nextTagId = Math.max(1, ...s.tags.map(t => t.id + 1)); changed = true; }
  if (!Number.isInteger(s.nextNotifId) || s.nextNotifId < 1) { s.nextNotifId = Math.max(1, ...s.notifications.map(n => n.id + 1)); changed = true; }
  if (!Number.isInteger(s.reportCounter) || s.reportCounter < 1) { s.reportCounter = Math.max(1, ...s.reports.map(r => Number(r.id.replace(/^BUG-/, "")) + 1).filter(Number.isFinite)); changed = true; }
  if (!Number.isInteger(s.patchCounter) || s.patchCounter < 1) { s.patchCounter = Math.max(1, ...s.patches.map(p => Number(p.id.replace(/^PATCH-/, "")) + 1).filter(Number.isFinite)); changed = true; }
  s.reports.forEach(report => {
    const status = canonicalStatus(report.status);
    const priority = canonicalPriority(report.priority);
    const type = canonicalType(report.type);
    if (report.status !== status) { report.status = status; changed = true; }
    if (report.priority !== priority) { report.priority = priority; changed = true; }
    if (report.type !== type) { report.type = type; changed = true; }
    if (!Array.isArray(report.followers)) { report.followers = []; changed = true; }
    if (!Array.isArray(report.tags)) { report.tags = []; changed = true; }
    if (!Array.isArray(report.comments)) { report.comments = []; changed = true; }
    if (!Array.isArray(report.attachments)) { report.attachments = []; changed = true; }
    if (!Array.isArray(report.history)) { report.history = []; changed = true; }
  });
  return changed;
}

// ─── CONVENIENCE ACCESSORS ─────────────────────────────────────────

function getUsers() { return state.users; }
function getReports() { return state.reports; }
function getPatches() { return state.patches; }
function getTags() { return state.tags; }
function getNotifications() { return state.notifications; }
function getKvSettings() { return state.kvSettings; }

// ─── HELPERS ──────────────────────────────────────────────────────

function r(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
function nf() { return r({ error: "Not found" }, 404); }
function unauthorized() { return r({ error: "Sesión requerida." }, 401); }
function forbidden() { return r({ error: "No tenés permisos para realizar esta acción." }, 403); }

function publicUser(user: User) {
  const { password: _, discordWebhook: __, passwordScheme: ___, temporaryPasswordExpiresAt: ____, ...safe } = user;
  return safe;
}

function setPassword(user: User, password: string) {
  const salt = randomBytes(16);
  const digest = scryptSync(password, salt, 64);
  user.password = salt.toString("hex") + ":" + digest.toString("hex");
  user.passwordScheme = "scrypt";
}

function verifyPassword(user: User, password: unknown): boolean {
  if (typeof password !== "string" || password.length > 1024) return false;
  if (user.passwordScheme !== "scrypt") return user.password === password;
  try {
    const [salt, digest] = user.password.split(":");
    if (!/^[a-f0-9]{32}$/.test(salt) || !/^[a-f0-9]{128}$/.test(digest)) return false;
    return timingSafeEqual(scryptSync(password, Buffer.from(salt, "hex"), 64), Buffer.from(digest, "hex"));
  } catch { return false; }
}

function temporaryExpired(user: User) {
  return !!user.mustChangePassword && (!user.temporaryPasswordExpiresAt || Date.now() >= user.temporaryPasswordExpiresAt);
}

function logPasswordAction(action: PasswordAudit["action"], actor: User, target: User) {
  (state.passwordAudit ??= []).push({ id: randomBytes(16).toString("hex"), action, actorId: actor.id, actorUsername: actor.username, targetId: target.id, targetUsername: target.username, date: new Date().toISOString() });
}

function hResetPassword(actor: User, targetId: number) {
  if (actor.role !== "CEO" || actor.id === targetId) return forbidden();
  const target = getUsers().find(item => item.id === targetId);
  if (!target) return nf();
  const temporaryPassword = randomBytes(24).toString("base64url");
  setPassword(target, temporaryPassword);
  target.mustChangePassword = true;
  target.temporaryPasswordExpiresAt = Date.now() + 24 * 60 * 60 * 1000;
  logPasswordAction("reset", actor, target);
  return r({ temporaryPassword, expiresAt: new Date(target.temporaryPasswordExpiresAt).toISOString() });
}

function hChangePassword(user: User, body: Record<string, unknown>) {
  const { currentPassword, newPassword } = body;
  if (typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 128 || !newPassword.trim() || newPassword === currentPassword) {
    return r({ error: "Elige una contraseña diferente de entre 12 y 128 caracteres." }, 400);
  }
  if (!verifyPassword(user, currentPassword)) return r({ error: "Contraseña actual incorrecta." }, 400);
  setPassword(user, newPassword);
  logPasswordAction("changed", user, user);
  return r({ user: publicUser(user), token: createSessionToken(user) });
}

function hCompletePasswordReset(user: User, body: Record<string, unknown>) {
  if (!user.mustChangePassword) return r({ error: "No hay un restablecimiento pendiente." }, 409);
  if (temporaryExpired(user)) return r({ error: "La contraseña temporal venció. Solicita otra al CEO." }, 403);
  const { currentPassword, newPassword } = body;
  if (typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 128 || !newPassword.trim() || newPassword === currentPassword) {
    return r({ error: "Elige una contraseña diferente de entre 12 y 128 caracteres." }, 400);
  }
  if (!verifyPassword(user, currentPassword)) return r({ error: "Contraseña temporal incorrecta." }, 400);
  setPassword(user, newPassword);
  delete user.mustChangePassword;
  delete user.temporaryPasswordExpiresAt;
  logPasswordAction("changed", user, user);
  return r({ user: publicUser(user), token: createSessionToken(user) });
}

function sessionKey(user: User) {
  return `${process.env.SESSION_SECRET || "legacy-roleplay"}:${user.password}`;
}

function createSessionToken(user: User) {
  const payload = Buffer.from(JSON.stringify({ id: user.id, issuedAt: Date.now() })).toString("base64url");
  const signature = createHmac("sha256", sessionKey(user)).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function getAuthUser(req: Request) {
  const header = req.headers.get("authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const [payload, signature] = header.slice(7).split(".");
  if (!payload || !signature) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { id?: number; issuedAt?: number };
    if (!parsed.id || !parsed.issuedAt || Date.now() - parsed.issuedAt > 7 * 24 * 60 * 60 * 1000) return null;
    const user = getUsers().find(u => u.id === parsed.id);
    if (!user) return null;
    const expected = createHmac("sha256", sessionKey(user)).update(payload).digest("base64url");
    const left = Buffer.from(signature);
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
    return user;
  } catch {
    return null;
  }
}

function requireUser(req: Request) {
  return getAuthUser(req);
}

function hasRole(user: User | null, ...roles: string[]) {
  return !!user && roles.includes(user.role);
}

function isSafeHttpUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isSafeAttachmentUrl(value: unknown) {
  if (isSafeHttpUrl(value)) return true;
  return typeof value === "string" &&
    value.length <= 500_000 &&
    /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value);
}

function isSafeAvatar(value: unknown) {
  if (value === "") return true;
  if (isSafeHttpUrl(value)) return true;
  return typeof value === "string" &&
    value.length <= 700_000 &&
    /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value);
}

function genRptId() { return `BUG-${String(state.reportCounter++).padStart(3, "0")}`; }
function genPatchId() { return `PATCH-${String(state.patchCounter++).padStart(3, "0")}`; }

function addHist(report: Report, user: string, action: string, from?: string, to?: string) {
  if (!report.history) report.history = [];
  report.history.push({ user, action, from: from || "", to: to || "", date: new Date().toISOString() });
}

// ─── DISCORD DM NOTIFICATIONS ─────────────────────────────────────

function getDiscordBotToken() {
  return process.env.DISCORD_BOT_TOKEN || "";
}

let dmChannelCache: Record<string, string> = {};

async function sendDiscordDM(discordId: string, message: string) {
  const botToken = getDiscordBotToken();
  if (!botToken || !discordId) {
    console.log("[DM] Bot token or discordId missing:", { hasToken: !!botToken, discordId });
    return;
  }

  try {
    let channelId = dmChannelCache[discordId];

    if (!channelId) {
      // Create DM channel
      const dmRes = await fetch("https://discord.com/api/users/@me/channels", {
        method: "POST",
        headers: {
          "Authorization": `Bot ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ recipient_id: discordId }),
      });

      if (!dmRes.ok) {
        const err = await dmRes.text();
        console.log("[DM] Failed to create channel:", dmRes.status, err);
        return;
      }
      const dmData = await dmRes.json() as { id: string };
      channelId = dmData.id;
      dmChannelCache[discordId] = channelId;
      console.log("[DM] Channel created for", discordId, ":", channelId);
    }

    // Send message
    const sendRes = await fetch(`https://discord.com/api/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        "Authorization": `Bot ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ content: message }),
    });

    if (!sendRes.ok) {
      const err = await sendRes.text();
      console.log("[DM] Failed to send:", sendRes.status, err);
    } else {
      console.log("[DM] Sent to", discordId);
    }
  } catch (e) {
    console.log("[DM] Error:", e);
  }
}

function notifyDM(type: string, msg: string, reportId: string, username: string) {
  const users = getUsers();
  const target = users.find(u => u.username === username || u.name === username);
  console.log("[DM] notifyDM called:", { type, username, foundUser: !!target, discordId: target?.discordId });
  if (target && target.discordId) {
    const prefix = type === "new_report" ? "🆕" : type === "status_change" ? "🔄" : type === "new_comment" ? "💬" : type === "assigned" ? "📌" : "🔔";
    sendDiscordDM(target.discordId, `${prefix} **${msg}**\n<https://samp-tracker.vercel.app>`);
  }
}

function addNotif(type: string, msg: string, reportId: string, username: string) {
  const notifications = getNotifications();
  notifications.push({ id: state.nextNotifId++, type, message: msg, report_id: reportId, username, read: 0, created_at: new Date().toISOString() });
  notifyDM(type, msg, reportId, username);
}

// ─── HANDLERS ─────────────────────────────────────────────────────

function hRegister(b: Record<string, unknown>) {
  const users = getUsers();
  const { name, username, password, role } = b as { name: string; username: string; password: string; role: string };
  if (typeof name !== "string" || typeof username !== "string" || typeof password !== "string" || !name.trim() || !username.trim() || password.length < 6 || password.length > 128) {
    return r({ error: "Todos los campos son requeridos." }, 400);
  }
  if (users.find(u => u.username.toLowerCase() === username.toLowerCase())) return r({ error: "Ese usuario ya existe." }, 409);
  const rc = ROLE_COLORS.Tester;
  const user: User = { id: state.nextUserId++, name: name.trim(), username: username.trim(), password, role: "Tester", color: rc.color, bg: rc.bg, avatar: "", discordWebhook: "", createdAt: new Date().toISOString() };
  setPassword(user, password);
  users.push(user);
  return r(publicUser(user), 201);
}

function hLogin(b: Record<string, unknown>) {
  const users = getUsers();
  const { username, password } = b as { username: string; password: string };
  if (typeof username !== "string" || typeof password !== "string" || !username.trim() || !password) {
    return r({ error: "Usuario y contraseña son requeridos." }, 400);
  }
  const user = users.find(u => u.username.toLowerCase() === username.trim().toLowerCase() && verifyPassword(u, password));
  if (!user) return r({ error: "Usuario o contraseña incorrectos." }, 401);
  if (temporaryExpired(user)) return r({ error: "La contraseña temporal venció. Solicita otra al CEO." }, 403);
  return r({ user: publicUser(user), token: createSessionToken(user) });
}

// ─── DISCORD OAUTH ────────────────────────────────────────────────

function getDiscordConfig() {
  const clientId = process.env.DISCORD_CLIENT_ID || "1505357433722376313";
  const clientSecret = process.env.DISCORD_CLIENT_SECRET || "uHScdbVaUUzwsVcwL7VnqdtLSqShaEvr";
  const redirectUri = process.env.DISCORD_REDIRECT_URI || "https://samp-tracker.vercel.app/api/auth/discord/callback";
  return { clientId, clientSecret, redirectUri };
}

function hDiscordAuth(req: Request) {
  const { clientId, redirectUri } = getDiscordConfig();
  if (!clientId || !redirectUri) {
    return r({ error: "Discord OAuth no está configurado." }, 500);
  }
  const url = new URL(req.url);
  const origin = url.origin;
  const state = crypto.randomUUID();
  const discordUrl = `https://discord.com/api/oauth2/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=identify%20email&state=${state}`;
  return new Response(null, {
    status: 302,
    headers: { Location: discordUrl },
  });
}

async function hDiscordCallback(req: Request) {
  const { clientId, clientSecret, redirectUri } = getDiscordConfig();
  if (!clientId || !clientSecret || !redirectUri) {
    return r({ error: "Discord OAuth no está configurado." }, 500);
  }

  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  if (!code) {
    return r({ error: "Código de autorización no proporcionado." }, 400);
  }

  try {
    // Exchange code for access token
    const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
    });

    if (!tokenRes.ok) {
      return r({ error: "Error al intercambiar código con Discord." }, 500);
    }

    const tokenData = await tokenRes.json() as { access_token: string };
    const accessToken = tokenData.access_token;

    // Fetch user info from Discord
    const userRes = await fetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!userRes.ok) {
      return r({ error: "Error al obtener datos del usuario de Discord." }, 500);
    }

    const discordUser = await userRes.json() as {
      id: string;
      username: string;
      discriminator: string;
      avatar: string | null;
      email?: string;
    };

    const discordId = discordUser.id;
    const discordName = discordUser.username;
    const discordAvatar = discordUser.avatar
      ? `https://cdn.discordapp.com/avatars/${discordId}/${discordUser.avatar}.png`
      : "";

    // Find or create user
    const users = getUsers();
    let user = users.find(u => u.discordId === discordId);

    if (user) {
      // Update existing Discord user's avatar/name
      user.discordAvatar = discordAvatar;
      if (discordName) user.name = discordName;
    } else {
      // Check if there's a user with the same Discord username
      const existingByName = users.find(u => u.username.toLowerCase() === discordName.toLowerCase());
      if (existingByName) {
        // Link Discord to existing account
        existingByName.discordId = discordId;
        existingByName.discordAvatar = discordAvatar;
        user = existingByName;
      } else {
        // Create new user
        const rc = ROLE_COLORS.Tester;
        const newUser: User = {
          id: state.nextUserId++,
          name: discordName,
          username: discordName.toLowerCase().replace(/[^a-z0-9]/g, ""),
          password: crypto.randomUUID(),
          role: "Tester",
          color: rc.color,
          bg: rc.bg,
          avatar: discordAvatar,
          discordWebhook: "",
          discordId,
          discordAvatar,
          createdAt: new Date().toISOString(),
        };
        users.push(newUser);
        user = newUser;
      }
    }

    await saveState();

    // Generate session token
    const token = createSessionToken(user!);
    const publicUserData = publicUser(user!);

    // Redirect to frontend with token
    const frontendUrl = url.origin;
    const redirectUrl = `${frontendUrl}?token=${token}&user=${encodeURIComponent(JSON.stringify(publicUserData))}`;
    return new Response(null, {
      status: 302,
      headers: { Location: redirectUrl },
    });
  } catch (e: unknown) {
    if (e instanceof StorageUnavailable) return r({ error: e.message }, 503);
    return r({ error: e instanceof Error ? e.message : "Error en OAuth de Discord." }, 500);
  }
}

// ─── LINK DISCORD TO EXISTING ACCOUNT ─────────────────────────────

function hLinkDiscord(req: Request) {
  const { clientId, redirectUri } = getDiscordConfig();
  if (!clientId || !redirectUri) {
    return r({ error: "Discord OAuth no está configurado." }, 500);
  }
  const user = requireUser(req);
  if (!user) return unauthorized();

  const url = new URL(req.url);
  const state = `link_${user.id}_${crypto.randomUUID()}`;
  const discordUrl = `https://discord.com/api/oauth2/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=identify&state=${state}`;
  return new Response(null, {
    status: 302,
    headers: { Location: discordUrl },
  });
}

function hUpdateUser(id: number, b: Record<string, unknown>, sessionUserId?: number, canManageRole = false) {
  const users = getUsers();
  const idx = users.findIndex(u => u.id === id);
  if (idx === -1) return nf();
  const user = users[idx];
  const { name, currentPassword, newPassword, avatar, discordWebhook, role } = b as { name?: string; currentPassword?: string; newPassword?: string; avatar?: string; discordWebhook?: string; role?: string };
  if (role !== undefined) {
    if (!canManageRole) return forbidden();
    if (!Object.prototype.hasOwnProperty.call(ROLE_COLORS, role)) return r({ error: "Rol no válido." }, 400);
    if (user.role === "CEO" && role !== "CEO" && users.filter(u => u.role === "CEO").length <= 1) {
      return r({ error: "No se puede quitar el último CEO." }, 400);
    }
    user.role = role;
    user.color = ROLE_COLORS[role].color;
    user.bg = ROLE_COLORS[role].bg;
  }
  if (newPassword !== undefined || currentPassword !== undefined) return r({ error: "Usa la opción Cambiar contraseña de tu propia cuenta." }, 400);
  if (avatar !== undefined && !isSafeAvatar(avatar)) return r({ error: "Avatar no válido." }, 400);
  if (name) user.name = name;
  if (avatar !== undefined) user.avatar = avatar;
  if (discordWebhook !== undefined) user.discordWebhook = discordWebhook;
  return r({
    ...publicUser(user),
    ...(sessionUserId === id ? { token: createSessionToken(user) } : {}),
  });
}

function hDeleteUser(id: number, sessionUserId: number) {
  const users = getUsers();
  const idx = users.findIndex(u => u.id === id);
  if (idx === -1) return nf();
  const target = users[idx];
  if (target.id === sessionUserId && !(target.role === "CEO" && users.some(u => u.id !== target.id && u.role === "CEO"))) {
    return r({ error: "No podés eliminar tu propia cuenta." }, 400);
  }
  if (target.role === "CEO" && users.filter(u => u.role === "CEO").length <= 1) {
    return r({ error: "No se puede eliminar el último CEO." }, 400);
  }
  users.splice(idx, 1);
  return r({ ok: true });
}

function hListReports(url: URL) {
  const reports = getReports();
  const search = (url.searchParams.get("search") || "").toLowerCase();
  const status = url.searchParams.get("status") || "";
  const priority = url.searchParams.get("priority") || "";
  const type = url.searchParams.get("type") || "";
  let filtered = [...reports];
  if (search) filtered = filtered.filter(r => r.title.toLowerCase().includes(search) || r.id.toLowerCase().includes(search));
  if (status) filtered = filtered.filter(r => canonicalStatus(r.status) === canonicalStatus(status));
  if (priority) filtered = filtered.filter(r => canonicalPriority(r.priority) === canonicalPriority(priority));
  if (type) filtered = filtered.filter(r => canonicalType(r.type) === canonicalType(type));
  filtered.forEach(report => {
    report.status = canonicalStatus(report.status);
    report.priority = canonicalPriority(report.priority);
    report.type = canonicalType(report.type);
  });
  filtered.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return r(filtered);
}

function hCreateReport(b: Record<string, unknown>) {
  const reports = getReports();
  const users = getUsers();
  const { title, type, priority, description, evidence, author } = b as { title: string; type: string; priority: string; description: string; evidence?: string; author: string };
  if (typeof title !== "string" || typeof description !== "string" || typeof author !== "string" || !title.trim() || !description.trim() || !author.trim()) {
    return r({ error: "Título, descripción y autor son requeridos." }, 400);
  }
  if (type && !REPORT_TYPES.includes(canonicalType(type) as typeof REPORT_TYPES[number])) return r({ error: "Tipo no válido." }, 400);
  if (priority && !PRIORITIES.includes(canonicalPriority(priority) as typeof PRIORITIES[number])) return r({ error: "Prioridad no válida." }, 400);
  if (evidence && !isSafeHttpUrl(evidence)) return r({ error: "La evidencia debe ser una URL http o https válida." }, 400);
  const id = genRptId(), now = new Date().toISOString();
  const report: Report = { id, title: title.trim(), type: canonicalType(type || "Bug"), priority: canonicalPriority(priority || "Media"), status: "Pendiente", description: description.trim(), evidence: typeof evidence === "string" ? evidence : "", author: author.trim(), assignee: null, followers: [author.trim()], tags: [], comments: [], attachments: [], history: [{ user: author.trim(), action: "creó el reporte", from: "", to: "", date: now }], createdAt: now, updatedAt: now };
  reports.push(report);
  addNotif("new_report", `Nuevo reporte ${id}: ${title}`, id, author);
  users.filter(u => u.role === "CEO").forEach(u => addNotif("new_report", `Nuevo reporte ${id}: ${title} por ${author}`, id, u.username));
  return r(report, 201);
}

function hGetReport(id: string) { const x = getReports().find(r => r.id === id); return x ? r(x) : nf(); }
function hDeleteReport(id: string) { const i = getReports().findIndex(r => r.id === id); if (i === -1) return nf(); getReports().splice(i, 1); return r({ ok: true }); }

function hUpdateStatus(id: string, b: Record<string, unknown>) {
  const reports = getReports();
  const rep = reports.find(r => r.id === id); if (!rep) return nf();
  const { status, username } = b as { status: string; username: string };
  const nextStatus = canonicalStatus(status);
  if (!STATUSES.includes(nextStatus as typeof STATUSES[number])) return r({ error: "Estado no válido" }, 400);
  const old = canonicalStatus(rep.status); rep.status = nextStatus; rep.updatedAt = new Date().toISOString();
  if (username) addHist(rep, username, "cambió el estado", old, nextStatus);
  if (username) { const f = rep.followers.filter(f => f !== username); f.forEach(f => addNotif("status_change", `${rep.id}: ${username} cambió estado a "${nextStatus}"`, id, f)); if (!f.includes(rep.author) && rep.author !== username) addNotif("status_change", `${rep.id}: ${username} cambió estado a "${nextStatus}"`, id, rep.author); }
  return r(rep);
}

function hAssign(id: string, b: Record<string, unknown>) {
  const reports = getReports();
  const rep = reports.find(r => r.id === id); if (!rep) return nf();
  const { username } = b as { username: string };
  if (!username || !getUsers().some(user => user.name === username || user.username === username)) {
    return r({ error: "El responsable seleccionado no existe." }, 400);
  }
  const old = rep.assignee; rep.assignee = username; rep.updatedAt = new Date().toISOString();
  if (username) addHist(rep, username, "se asignó el reporte", old || "nadie", username);
  addNotif("assigned", `Te asignaron el reporte ${id}`, id, username);
  return r(rep);
}

function hUnassign(id: string) { const rep = getReports().find(r => r.id === id); if (!rep) return nf(); rep.assignee = null; rep.updatedAt = new Date().toISOString(); return r(rep); }

function hAddComment(id: string, b: Record<string, unknown>) {
  const reports = getReports();
  const rep = reports.find(r => r.id === id); if (!rep) return nf();
  const { text, author } = b as { text: string; author: string };
  if (!text || !author) return r({ error: "Texto y autor requeridos" }, 400);
  if (!rep.comments) rep.comments = [];
  const c: Comment = { id: state.nextCommentId++, text, author, createdAt: new Date().toISOString() };
  rep.comments.push(c); rep.updatedAt = new Date().toISOString();
  addHist(rep, author, "agregó un comentario");
  const f = rep.followers.filter(f => f !== author); f.forEach(f => addNotif("new_comment", `${author} comentó en ${id}`, id, f));
  if (!f.includes(rep.author) && rep.author !== author) addNotif("new_comment", `${author} comentó en ${id}`, id, rep.author);
  return r(c, 201);
}

function hFollow(id: string, b: Record<string, unknown>) {
  const reports = getReports();
  const rep = reports.find(r => r.id === id); if (!rep) return nf();
  const { username } = b as { username: string };
  if (!rep.followers) rep.followers = [];
  const i = rep.followers.indexOf(username);
  if (i >= 0) rep.followers.splice(i, 1); else rep.followers.push(username);
  return r(rep);
}

function hAddAttachment(id: string, b: Record<string, unknown>) {
  const reports = getReports();
  const rep = reports.find(r => r.id === id); if (!rep) return nf();
  const { url, name, added_by } = b as { url: string; name: string; added_by: string };
  if (!isSafeAttachmentUrl(url)) return r({ error: "Adjunto no válido o demasiado grande (máximo 500 KB)." }, 400);
  if (!rep.attachments) rep.attachments = [];
  const a: Attachment = { id: state.nextAttachmentId++, url, name: name || "Adjunto", added_by: added_by || "Desconocido", created_at: new Date().toISOString() };
  rep.attachments.push(a); if (added_by) addHist(rep, added_by, "agregó un adjunto");
  return r(a, 201);
}

function hDeleteAttachment(rid: string, aid: number) {
  const reports = getReports();
  const rep = reports.find(r => r.id === rid); if (!rep || !rep.attachments) return nf();
  const i = rep.attachments.findIndex(a => a.id === aid); if (i === -1) return nf();
  rep.attachments.splice(i, 1); return r({ ok: true });
}

function hCreatePatch(b: Record<string, unknown>) {
  const reports = getReports();
  const patches = getPatches();
  const { version, date, notes, bugIds } = b as { version: string; date: string; notes?: string; bugIds?: string[] };
  if (!version) return r({ error: "Versión requerida" }, 400);
  const id = genPatchId();
  const patch: Patch = { id, version, date: date || new Date().toISOString().slice(0, 10), notes: notes || "", bugIds: bugIds || [], createdAt: new Date().toISOString() };
  patches.push(patch);
  (bugIds || []).forEach(bid => { const rp = reports.find(r => r.id === bid); if (rp && rp.status === "Solucionado") { rp.status = "Cerrado"; addHist(rp, "Sistema", "cambió el estado", "Solucionado", "Cerrado"); } });
  return r(patch, 201);
}

function hStats() {
  const reports = getReports();
  const total = reports.length;
  return r({
    total, pending: reports.filter(r => canonicalStatus(r.status) === "Pendiente").length,
     inRevision: reports.filter(r => canonicalStatus(r.status) === "En revisión").length,
     inDev: reports.filter(r => canonicalStatus(r.status) === "En desarrollo").length,
     testing: reports.filter(r => canonicalStatus(r.status) === "Esperando pruebas").length,
     solved: reports.filter(r => canonicalStatus(r.status) === "Solucionado").length,
     critical: reports.filter(r => canonicalPriority(r.priority) === "Crítica").length,
     priorities: PRIORITIES.map(p => ({ priority: p, count: reports.filter(r => canonicalPriority(r.priority) === p).length })),
     types: REPORT_TYPES.map(t => ({ type: t, count: reports.filter(r => canonicalType(r.type) === t).length })),
  });
}

function hMetrics() {
  const reports = getReports();
  const now = new Date(), days: { date: string; total: number }[] = [];
  for (let i = 29; i >= 0; i--) { const d = new Date(now); d.setDate(d.getDate() - i); const ds = d.toISOString().slice(0, 10); days.push({ date: ds, total: reports.filter(r => r.createdAt.slice(0, 10) === ds).length }); }
  const wa = new Date(now); wa.setDate(wa.getDate() - 7);
  const solved7 = reports.filter(r => canonicalStatus(r.status) === "Solucionado" && r.updatedAt >= wa.toISOString()).length;
  const created7 = reports.filter(r => new Date(r.createdAt).getTime() >= wa.getTime()).length;
  const resolutionDays: number[] = [];
  reports.forEach(rep => {
    const status = canonicalStatus(rep.status);
    if (status !== "Solucionado" && status !== "Cerrado") return;
    const resolvedEntry = (rep.history || []).find(h => h.to === "Solucionado" || h.to === "Cerrado");
    const resolvedAt = resolvedEntry?.date || rep.updatedAt;
    const start = new Date(rep.createdAt).getTime();
    const end = new Date(resolvedAt).getTime();
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) resolutionDays.push((end - start) / (1000 * 60 * 60 * 24));
  });
  const resolvedCount = resolutionDays.length;
  const avgResolutionDays = resolvedCount ? Number((resolutionDays.reduce((s, d) => s + d, 0) / resolvedCount).toFixed(1)) : null;
  const byStatus = STATUSES.map(s => ({ status: s, count: reports.filter(r => canonicalStatus(r.status) === s).length }));
  const byPriority = PRIORITIES.map(p => ({ priority: p, count: reports.filter(r => canonicalPriority(r.priority) === p).length }));
  const dm: Record<string, { assignee: string; open: number; closed: number; total: number }> = {};
  reports.forEach(r => { if (!r.assignee) return; if (!dm[r.assignee]) dm[r.assignee] = { assignee: r.assignee, open: 0, closed: 0, total: 0 }; dm[r.assignee].total++; if (canonicalStatus(r.status) === "Solucionado" || canonicalStatus(r.status) === "Cerrado") dm[r.assignee].closed++; else dm[r.assignee].open++; });
  return r({ solved7, created7, avgResolutionDays, resolvedCount, days, byStatus, byPriority, byDev: Object.values(dm).sort((a, b) => b.total - a.total) });
}

// ─── MAIN ROUTER ──────────────────────────────────────────────────

// The public launcher feed is independent of tracker accounts and Redis.
async function latestLauncherRelease(): Promise<Response> {
  const base = "https://github.com/BladimirFC/legacy-launcher";
  const failure = () => Response.json({ error: "No se pudo comprobar la última versión. Inténtalo de nuevo." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  try {
    const response = await fetch("https://api.github.com/repos/BladimirFC/legacy-launcher/releases/latest", {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "Legacy-Tester-Tracker", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return failure();
    const release = await response.json() as {
      tag_name?: string; draft?: boolean; prerelease?: boolean; published_at?: string; body?: string;
      assets?: Array<{ name: string; state: string; size: number; browser_download_url: string }>;
    };
    const tag = release.tag_name;
    if (typeof tag !== "string" || !/^v\d+\.\d+\.\d+$/.test(tag) || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) return failure();
    const version = tag.slice(1);
    const getAsset = (name: string) => {
      const url = base + "/releases/download/" + tag + "/" + name;
      const asset = release.assets?.find(item => item.name === name && item.state === "uploaded" && Number.isSafeInteger(item.size) && item.size > 0 && item.browser_download_url === url);
      return asset ? { name, url, size: asset.size } : null;
    };
    const installer = getAsset("Legacy-Launcher-" + version + "-Setup.exe");
    const portable = getAsset("Legacy-Launcher-" + version + "-Windows-x64.zip");
    const manifest = getAsset("latest.yml");
    const blockmap = getAsset("Legacy-Launcher-" + version + "-Setup.exe.blockmap");
    if (!installer || !manifest || !blockmap) return failure();
    return Response.json({
      version, publishedAt: release.published_at || null, notes: typeof release.body === "string" ? release.body.slice(0, 12000) : "",
      releaseUrl: base + "/releases/tag/" + tag, installer, portable,
    }, { headers: { "Cache-Control": "public, max-age=0, must-revalidate", "CDN-Cache-Control": "public, s-maxage=60, stale-while-revalidate=120" } });
  } catch {
    return failure();
  }
}

async function handleAll(req: Request): Promise<Response> {
  try {
    return await routeRequest(req);
  } catch (error) {
    if (error instanceof StorageUnavailable) return r({ error: error.message }, 503);
    console.error("[tracker] Unexpected request error");
    return r({ error: "No se pudo procesar la solicitud." }, 500);
  }
}

async function routeRequest(req: Request): Promise<Response> {
  // Quick check: Discord bot endpoint (before loadState to avoid Redis delays)
  const probeUrl = new URL(req.url);
  const probePath = (probeUrl.searchParams.get("apipath") || "").split("/").filter(Boolean);
  if (probePath.join("/") === "launcher/latest" && req.method === "GET") return latestLauncherRelease();

  if (probePath[0] === "discord-bot" && req.method === "POST") {
    try {
      const cloned = req.clone();
      const rawBody = await cloned.text();
      const sig = req.headers.get("x-signature-ed25519") || "";
      const ts = req.headers.get("x-signature-timestamp") || "";
      const publicKey = process.env.DISCORD_PUBLIC_KEY || "";

      if (publicKey && sig && ts) {
        try {
          const keyBytes = hexToBytes(publicKey);
          const sigBytes = hexToBytes(sig);
          const msgBytes = new TextEncoder().encode(ts + rawBody);
          const key = await webcrypto.subtle.importKey("raw", keyBytes, { name: "Ed25519" } as any, false, ["verify"]);
          const valid = await webcrypto.subtle.verify("Ed25519" as any, key, sigBytes, msgBytes);
          if (!valid) {
            return r({ error: "Invalid request signature" }, 401);
          }
        } catch (e: any) {
          return r({ error: "Signature verification failed: " + (e?.message || e) }, 401);
        }
      }

      const interaction = JSON.parse(rawBody);
      if (interaction.type === 1) return r({ type: 1 });

      if (interaction.type === 2 && interaction.data?.name === "report") {
        return r({ type: 9, data: { custom_id: "report_modal", title: "Nuevo Reporte", components: [
          { type: 1, components: [{ type: 4, custom_id: "title", label: "Título del reporte", style: 1, required: true, max_length: 100 }] },
          { type: 1, components: [{ type: 4, custom_id: "type", label: "Tipo (Bug, Exploit, Sugerencia, Optimización, Mejora)", style: 1, value: "Bug", required: true, max_length: 20 }] },
          { type: 1, components: [{ type: 4, custom_id: "priority", label: "Prioridad (Crítica, Alta, Media, Baja)", style: 1, value: "Media", required: true, max_length: 10 }] },
          { type: 1, components: [{ type: 4, custom_id: "description", label: "Descripción del problema", style: 2, required: true, max_length: 1000 }] },
        ] } });
      }

      if (interaction.type === 5 && interaction.data?.custom_id === "report_modal") {
        await loadState();
        const gv = (id: string) => { for (const row of interaction.data.components) for (const c of row.components) if (c.custom_id === id) return c.value || ""; return ""; };
        const title = gv("title"), type = gv("type"), priority = gv("priority"), description = gv("description");
        const author = interaction.member?.user?.username || interaction.user?.username || "Discord";
        const rid = `LR-${String(state.reportCounter++).padStart(3, "0")}`;
        const now = new Date().toISOString();
        getReports().push({ id: rid, title, type, priority, status: "Abierto", description, evidence: "", author, assignee: null, followers: [], tags: [], comments: [], attachments: [], history: [{ user: "Sistema", action: "Creado", from: "", to: `${title} (${type})`, date: now }], createdAt: now, updatedAt: now });
        addNotif("new_report", `${author} creó ${rid}: ${title}`, rid, author);
        await saveState();
        return r({ type: 4, data: { content: `✅ **Reporte creado**\n\n**${rid}** — ${title}\nTipo: ${type} | Prioridad: ${priority}\n\n🔗 [Ver en el tracker](https://samp-tracker.vercel.app)` } });
      }

      return r({ type: 4, data: { content: "Comando no reconocido." } });
    } catch {
      return r({ type: 4, data: { content: "Error del bot" } });
    }
  }

  await loadState();

  const url = new URL(req.url);
  const apipath = url.searchParams.get("apipath") || "";
  const path = apipath.split("/").filter(Boolean);
  const method = req.method;
  let body: Record<string, unknown> = {};
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    try { body = await req.json(); } catch { /* ignore */ }
  }

  const route = async (): Promise<Response> => {
    const user = requireUser(req);
    // Auth
    if (path[0] === "auth" && path[1] === "session" && path.length === 2 && method === "GET") {
      return user ? r(publicUser(user)) : unauthorized();
    }
    if (path[0] === "register" && method === "POST") return hRegister(body);
    if (path[0] === "login" && method === "POST") return hLogin(body);
    // Discord OAuth
    if (path[0] === "auth" && path[1] === "discord" && path.length === 2 && method === "GET") return hDiscordAuth(req);
    if (path[0] === "auth" && path[1] === "discord" && path[2] === "callback" && path.length === 3 && method === "GET") return hDiscordCallback(req);
    if (user?.mustChangePassword && !(path[0] === "auth" && path[1] === "complete-password-reset" && path.length === 2 && method === "POST")) {
      return r({ error: "Debes cambiar tu contraseña temporal antes de continuar." }, 403);
    }
    if (path[0] === "auth" && path[1] === "discord" && path[2] === "link" && path.length === 3 && method === "GET") return hLinkDiscord(req);
    if (path[0] === "auth" && path[1] === "discord" && path[2] === "unlink" && path.length === 3 && method === "POST") {
      if (!user) return unauthorized();
      user.discordId = undefined;
      user.discordAvatar = undefined;
      return r(publicUser(user));
    }
    if (path[0] === "auth" && path[1] === "complete-password-reset" && path.length === 2 && method === "POST") {
      if (!user) return unauthorized();
      return hCompletePasswordReset(user, body);
    }
    if (path[0] === "auth" && path[1] === "change-password" && path.length === 2 && method === "POST") {
      if (!user) return unauthorized();
      return hChangePassword(user, body);
    }
    if (path[0] === "users" && path.length === 2 && path[1] === "password-audit" && method === "GET") {
      if (!user || !hasRole(user, "CEO")) return user ? forbidden() : unauthorized();
      return r((state.passwordAudit || []).slice().reverse());
    }
    if (path[0] === "users" && path.length === 3 && path[2] === "reset-password" && method === "POST") {
      if (!user || !hasRole(user, "CEO")) return user ? forbidden() : unauthorized();
      const id = Number(path[1]);
      if (!Number.isSafeInteger(id) || id < 1) return nf();
      return hResetPassword(user, id);
    }
    // Users
    if (path[0] === "users" && path.length === 1 && method === "GET") {
      if (!user) return unauthorized();
      return r(getUsers().map(publicUser));
    }
    if (path[0] === "users" && path.length === 2 && method === "PUT") {
      if (!user) return unauthorized();
      const id = Number(path[1]);
      if (!Number.isInteger(id) || (user.id !== id && !hasRole(user, "CEO"))) return forbidden();
      return hUpdateUser(id, body, user.id, hasRole(user, "CEO"));
    }
    if (path[0] === "users" && path.length === 2 && method === "DELETE") {
      if (!user || !hasRole(user, "CEO")) return user ? forbidden() : unauthorized();
      const id = Number(path[1]);
      if (!Number.isInteger(id)) return nf();
      return hDeleteUser(id, user.id);
    }
    // Settings
    if (path[0] === "settings" && method === "GET") {
      if (!user || !hasRole(user, "CEO")) return user ? forbidden() : unauthorized();
      return r(getKvSettings());
    }
    if (path[0] === "settings" && method === "POST") {
      if (!user || !hasRole(user, "CEO")) return user ? forbidden() : unauthorized();
      const { key, value } = body as { key: string; value: string };
      if (key) getKvSettings()[key] = value || "";
      return r({ ok: true });
    }
    // Tags
    if (path[0] === "tags" && path.length === 1 && method === "GET") {
      if (!user) return unauthorized();
      return r(getTags());
    }
    if (path[0] === "tags" && path.length === 1 && method === "POST") {
      if (!user || !hasRole(user, "CEO")) return user ? forbidden() : unauthorized();
      const { name, color } = body as { name: string; color: string };
      if (!name || !name.trim()) return r({ error: "Nombre requerido" }, 400);
      const tags = getTags();
      const t: Tag = { id: state.nextTagId++, name: name.trim(), color: color || "#7c3aed" };
      tags.push(t);
      return r(t, 201);
    }
    if (path[0] === "tags" && path.length === 2 && method === "DELETE") {
      if (!user || !hasRole(user, "CEO")) return user ? forbidden() : unauthorized();
      const tags = getTags();
      const tid = parseInt(path[1]);
      const ti = tags.findIndex(t => t.id === tid);
      if (ti === -1) return nf();
      tags.splice(ti, 1);
      return r({ ok: true });
    }
    // Reports
    if (path[0] === "reports" && path.length === 1 && method === "GET") {
      if (!user) return unauthorized();
      return hListReports(url);
    }
    if (path[0] === "reports" && path.length === 1 && method === "POST") {
      if (!user) return unauthorized();
      return hCreateReport({ ...body, author: user.name });
    }
    if (path[0] === "reports" && path.length === 2 && method === "GET") {
      if (!user) return unauthorized();
      return hGetReport(path[1]);
    }
    if (path[0] === "reports" && path.length === 2 && method === "DELETE") {
      if (!user || !hasRole(user, "CEO")) return user ? forbidden() : unauthorized();
      return hDeleteReport(path[1]);
    }
    if (path[0] === "reports" && path.length === 3 && path[2] === "status" && method === "PUT") {
      if (!user || !hasRole(user, "CEO", "Developer")) return user ? forbidden() : unauthorized();
      return hUpdateStatus(path[1], { ...body, username: user.name });
    }
    if (path[0] === "reports" && path.length === 3 && path[2] === "assign" && method === "POST") {
      if (!user || !hasRole(user, "CEO", "Developer")) return user ? forbidden() : unauthorized();
      const requested = hasRole(user, "CEO") && typeof body.username === "string" ? body.username : user.name;
      return hAssign(path[1], { username: requested });
    }
    if (path[0] === "reports" && path.length === 3 && path[2] === "assign" && method === "DELETE") {
      if (!user || !hasRole(user, "CEO")) return user ? forbidden() : unauthorized();
      return hUnassign(path[1]);
    }
    if (path[0] === "reports" && path.length === 3 && path[2] === "comments" && method === "POST") {
      if (!user) return unauthorized();
      return hAddComment(path[1], { ...body, author: user.name });
    }
    if (path[0] === "reports" && path.length === 3 && path[2] === "follow" && method === "POST") {
      if (!user) return unauthorized();
      return hFollow(path[1], { username: user.name });
    }
    if (path[0] === "reports" && path.length === 3 && path[2] === "attachments" && method === "POST") {
      if (!user) return unauthorized();
      return hAddAttachment(path[1], { ...body, added_by: user.name });
    }
    if (path[0] === "reports" && path.length === 4 && path[2] === "attachments" && method === "DELETE") {
      if (!user || !hasRole(user, "CEO", "Developer")) return user ? forbidden() : unauthorized();
      return hDeleteAttachment(path[1], parseInt(path[3]));
    }
    // Patches
    if (path[0] === "patches" && path.length === 1 && method === "GET") return user ? r(getPatches().sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())) : unauthorized();
    if (path[0] === "patches" && path.length === 1 && method === "POST") {
      if (!user || !hasRole(user, "CEO", "Developer")) return user ? forbidden() : unauthorized();
      return hCreatePatch(body);
    }
    // Stats / Metrics
    if (path[0] === "stats" && method === "GET") return user ? hStats() : unauthorized();
    if (path[0] === "metrics" && method === "GET") return user ? hMetrics() : unauthorized();
    // Notifications
    if (path[0] === "notifications" && path.length === 1 && method === "GET") {
      if (!user) return unauthorized();
      const uname = url.searchParams.get("username") || "";
      if (uname !== user.name && uname !== user.username) return forbidden();
      return r(getNotifications().filter(n => n.username === user.name || n.username === user.username).sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()));
    }
    if (path[0] === "notifications" && path.length === 3 && path[2] === "read" && method === "PUT") {
      if (!user) return unauthorized();
      const nid = parseInt(path[1]);
      const n = getNotifications().find(n => n.id === nid);
      if (n && (n.username === user.name || n.username === user.username)) n.read = 1;
      return r({ ok: true });
    }
    if (path[0] === "notifications" && path.length === 2 && path[1] === "read-all" && method === "PUT") {
      if (!user) return unauthorized();
      getNotifications().forEach(n => { if (n.username === user.name || n.username === user.username) n.read = 1; });
      return r({ ok: true });
    }

    return nf();
  };
  const response = await route();
  // Failed requests and logins must never overwrite persistent data.
  if (response.ok && ["POST", "PUT", "DELETE", "PATCH"].includes(method) && path[0] !== "login") {
    await saveState();
  }
  return response;
}

export { handleAll as GET, handleAll as POST, handleAll as PUT, handleAll as DELETE, handleAll as PATCH };
