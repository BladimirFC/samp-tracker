import { test } from "node:test";
import assert from "node:assert/strict";
// Isolate tests from deployment credentials and exercise the preferred integration.
process.env.LEGACY_REDIS_KV_REST_API_URL = "https://redis.test";
process.env.LEGACY_REDIS_KV_REST_API_TOKEN = "test-only";
process.env.KV_REST_API_URL = "https://old-redis.test";
process.env.KV_REST_API_TOKEN = "old-test-only";
process.env.VERCEL = "1";

test("sessions survive persistent state reloads and fail safely", async () => {
  const originalFetch = globalThis.fetch;
  const now = new Date().toISOString();
  let stored = { nextUserId: 2, nextCommentId: 1, nextAttachmentId: 1, nextTagId: 1, nextNotifId: 1, reportCounter: 1, patchCounter: 1, users: [{ id: 1, name: "Test", username: "test", password: "test-only-password", role: "Tester", color: "", bg: "", avatar: "", discordWebhook: "", createdAt: now }], reports: [], patches: [], tags: [], notifications: [], kvSettings: {} };
  let unavailable = false;
  let failWrites = false;
  let writes = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url) !== "https://redis.test") throw new Error("Unexpected external request");
    const [method, , value] = JSON.parse(options.body);
    if (unavailable || (method === "SET" && failWrites)) return Response.json({}, { status: 503 });
    if (method === "SET") { writes++; stored = JSON.parse(value); return Response.json({ result: "OK" }); }
    return Response.json({ result: JSON.stringify(stored) });
  };
  try {
    const api = await import("../api/index.ts");
    const req = (path, token, method = "GET", body) => new Request("https://tracker.test/api?apipath=" + path, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const login = await api.POST(req("login", null, "POST", { username: "test", password: "test-only-password" }));
    assert.equal(login.status, 200);
    const { token } = await login.json();
    assert.equal(writes, 0);
    for (const route of ["auth/session", "reports", "users", "stats", "metrics", "patches", "tags"]) {
      assert.equal((await api.GET(req(route, token))).status, 200, route);
      assert.equal((await api.GET(req(route, "invalid"))).status, 401, route);
    }
    unavailable = true;
    assert.equal((await api.GET(req("auth/session", token))).status, 503);
    unavailable = false;
    assert.equal((await api.GET(req("auth/session", token))).status, 200);
    failWrites = true;
    assert.equal((await api.POST(req("register", null, "POST", { name: "New", username: "new", password: "test-password" }))).status, 503);
    failWrites = false;
    assert.equal((await api.POST(req("login", null, "POST", { username: "new", password: "test-password" }))).status, 401);
    assert.equal(stored.users.length, 1);
    stored.users.push({ id: 2, name: "CEO", username: "ceo", password: "ceo-test-password", role: "CEO", color: "", bg: "", avatar: "", discordWebhook: "", createdAt: now });
    stored.nextUserId = 3;
    const loginCEO = await api.POST(req("login", null, "POST", { username: "ceo", password: "ceo-test-password" }));
    const ceoToken = (await loginCEO.json()).token;
    const resetRoute = "users/1/reset-password";
    assert.equal((await api.POST(req(resetRoute, null, "POST"))).status, 401);
    assert.equal((await api.POST(req(resetRoute, token, "POST"))).status, 403);
    assert.equal((await api.POST(req("users/2/reset-password", ceoToken, "POST"))).status, 403);
    failWrites = true;
    assert.equal((await api.POST(req(resetRoute, ceoToken, "POST"))).status, 503);
    failWrites = false;
    assert.equal((await api.GET(req("auth/session", token))).status, 200);
    const reset = await api.POST(req(resetRoute, ceoToken, "POST"));
    assert.equal(reset.status, 200);
    const { temporaryPassword } = await reset.json();
    assert.ok(temporaryPassword.length >= 32);
    assert.notEqual(stored.users[0].password, temporaryPassword);
    assert.equal(stored.users[0].mustChangePassword, true);
    assert.equal((await api.GET(req("auth/session", token))).status, 401);
    assert.equal((await api.POST(req("login", null, "POST", { username: "test", password: "test-only-password" }))).status, 401);
    const temporaryLogin = await api.POST(req("login", null, "POST", { username: "test", password: temporaryPassword }));
    assert.equal(temporaryLogin.status, 200);
    const limited = await temporaryLogin.json();
    assert.equal(limited.user.mustChangePassword, true);
    assert.equal((await api.GET(req("reports", limited.token))).status, 403);
    assert.equal((await api.PUT(req("users/1", limited.token, "PUT", { currentPassword: temporaryPassword, newPassword: "different-new-password" }))).status, 403);
    assert.equal((await api.POST(req("auth/complete-password-reset", limited.token, "POST", { currentPassword: "wrong", newPassword: "different-new-password" }))).status, 400);
    stored.users[0].temporaryPasswordExpiresAt = Date.now() - 1;
    assert.equal((await api.POST(req("login", null, "POST", { username: "test", password: temporaryPassword }))).status, 403);
    assert.equal((await api.POST(req("auth/complete-password-reset", limited.token, "POST", { currentPassword: temporaryPassword, newPassword: "different-new-password" }))).status, 403);
    stored.users[0].temporaryPasswordExpiresAt = Date.now() + 60000;
    const completed = await api.POST(req("auth/complete-password-reset", limited.token, "POST", { currentPassword: temporaryPassword, newPassword: "different-new-password" }));
    assert.equal(completed.status, 200);
    const finalSession = await completed.json();
    assert.equal(finalSession.user.mustChangePassword, undefined);
    assert.equal((await api.GET(req("reports", finalSession.token))).status, 200);
    assert.equal((await api.GET(req("auth/session", limited.token))).status, 401);
    assert.equal((await api.POST(req("login", null, "POST", { username: "test", password: temporaryPassword }))).status, 401);
    assert.equal((await api.POST(req("login", null, "POST", { username: "test", password: "different-new-password" }))).status, 200);
    assert.equal((await api.GET(req("users/password-audit", finalSession.token))).status, 403);
    const auditResponse = await api.GET(req("users/password-audit", ceoToken));
    assert.equal(auditResponse.status, 200);
    const audit = await auditResponse.json();
    assert.deepEqual(audit.map(entry => entry.action), ["changed", "reset"]);
    assert.equal(audit[1].actorId, 2);
    assert.equal(audit[1].targetId, 1);
    assert.ok(!JSON.stringify(audit).includes(temporaryPassword));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
