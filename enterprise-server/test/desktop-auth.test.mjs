import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { createControlServer } from "../server.mjs";
const key = "7a".repeat(32),
  sample = {
    outbounds: [
      {
        type: "trojan",
        tag: "test",
        server: "edge.example.com",
        server_port: 443,
        password: "test-only",
        tls: { enabled: true },
      },
    ],
  };
async function app(t, configured = true) {
  const config = {
    local: true,
    dataKey: key,
    dbFile: ":memory:",
    base: "http://127.0.0.1",
    ...(configured
      ? {
          feishuId: "test-app",
          feishuSecret: "test-only-secret",
          tenant: "test-tenant",
          adminIds: [],
        }
      : {}),
  };
  const authFetch = async (url) =>
    url.includes("/oauth/token")
      ? new Response(JSON.stringify({ access_token: "test-only-upstream" }))
      : new Response(
          JSON.stringify({
            code: 0,
            data: {
              open_id: "ou_employee",
              tenant_key: "test-tenant",
              name: "Employee",
            },
          }),
        );
  const app = await createControlServer(config, { authFetch });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  config.base = "http://127.0.0.1:" + app.server.address().port;
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise((r) => app.server.close(r));
    await app.db.close();
  });
  const resource = await app.service.addResource(
      { name: "r", vendor: "v", content: JSON.stringify(sample) },
      "test",
    ),
    pool = await app.service.pool(
      { name: "p", sourceIds: [resource.id] },
      null,
      "test",
    );
  const employee = await app.service.employee(
    {
      name: "Employee",
      openId: "ou_employee",
      dept: "IT",
      enabled: true,
      poolIds: [pool.id],
    },
    null,
    "test",
  );
  await app.service.publish({ note: "test" }, "test");
  const request = (path, body, token, headers = {}) =>
    fetch(config.base + path, {
      method: body ? "POST" : "GET",
      redirect: "manual",
      headers: {
        ...(body ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  return { ...app, config, employee, request };
}
async function begin(a, installationId = randomUUID(), platform) {
  const verifier = randomBytes(32).toString("base64url"),
    challenge = createHash("sha256").update(verifier).digest("base64url");
  const start = await a.request("/api/desktop/auth/start", {
    challenge,
    installationId,
    deviceName: "Mac Test",
    ...(platform ? { platform } : {}),
  });
  assert.equal(start.status, 200);
  const body = await start.json();
  const browser = await a.request(
    new URL(body.authorizationURL).pathname +
      new URL(body.authorizationURL).search,
  );
  assert.equal(browser.status, 302);
  const state = new URL(browser.headers.get("location")).searchParams.get(
    "state",
  );
  const cookie = browser.headers.get("set-cookie").split(";")[0];
  const callback = await a.request(
    "/auth/feishu/callback?" +
      new URLSearchParams({ code: "test-only-code", state }),
    undefined,
    undefined,
    { cookie },
  );
  assert.equal(callback.status, 302);
  const url = new URL(callback.headers.get("location"));
  assert.equal(url.protocol, platform === "Android" ? "relay-enterprise-android:" : platform === "iOS" ? "relay-enterprise-ios:" : "relay-enterprise:");
  assert.ok(!url.search.includes("token="));
  return {
    ticket: url.searchParams.get("ticket"),
    transactionId: body.transactionId,
    verifier,
    installationId,
  };
}
test("unconfigured Feishu fails closed and anonymous client access has no local admin bypass", async (t) => {
  const a = await app(t, false);
  const r = await a.request("/api/desktop/auth/start", {
    challenge: "a".repeat(43),
    installationId: randomUUID(),
    deviceName: "Mac",
  });
  assert.equal(r.status, 503);
  assert.equal((await a.request("/api/client/policy")).status, 401);
  assert.equal((await a.db.list("sessions")).length, 0);
});
test("admin-created device tokens cannot fetch policy or impersonate Feishu", async (t) => {
  const a = await app(t),
    d = await a.service.createDevice(
      a.employee.id,
      { name: "admin device", platform: "macOS" },
      "test",
    );
  assert.equal(
    (await a.request("/api/client/policy", undefined, d.token)).status,
    403,
  );
  assert.equal(
    (
      await a.request(
        "/api/client/devices",
        { name: "forged", platform: "macOS", authMethod: "feishu" },
        d.token,
      )
    ).status,
    403,
  );
});
test("desktop exchange requires original verifier, consumes grant once and returns Feishu-only policy", async (t) => {
  const a = await app(t),
    flow = await begin(a);
  assert.equal(
    (
      await a.request("/api/desktop/auth/exchange", {
        ...flow,
        verifier: "x".repeat(43),
      })
    ).status,
    403,
  );
  const r = await a.request("/api/desktop/auth/exchange", flow);
  assert.equal(r.status, 200);
  const session = await r.json();
  assert.equal(session.authentication, "feishu");
  assert.equal(
    (await a.request("/api/desktop/auth/exchange", flow)).status,
    403,
  );
  const p = await a.request("/api/client/policy", undefined, session.token);
  assert.equal(p.status, 200);
  assert.equal((await p.json()).authentication, "feishu");
  assert.equal(
    (await a.request("/api/client/logout", {}, session.token)).status,
    200,
  );
  assert.equal(
    (await a.request("/api/client/policy", undefined, session.token)).status,
    401,
  );
});
test("repeat real login reuses installation, invalidates old token, and respects disabled employee", async (t) => {
  const a = await app(t),
    id = randomUUID();
  const first = await (
    await a.request("/api/desktop/auth/exchange", await begin(a, id))
  ).json();
  const second = await (
    await a.request("/api/desktop/auth/exchange", await begin(a, id))
  ).json();
  assert.equal(first.deviceId, second.deviceId);
  assert.equal((await a.db.list("devices")).length, 1);
  assert.equal(
    (await a.request("/api/client/policy", undefined, first.token)).status,
    401,
  );
  await a.service.employee(
    { ...a.employee, enabled: false },
    a.employee.id,
    "test",
  );
  assert.equal(
    (await a.request("/api/client/policy", undefined, second.token)).status,
    401,
  );
});
test("expired or substituted desktop grants cannot be exchanged", async (t) => {
  const a = await app(t),
    flow = await begin(a);
  assert.equal(
    (
      await a.request("/api/desktop/auth/exchange", {
        ...flow,
        transactionId: "0".repeat(64),
      })
    ).status,
    403,
  );
  const grant = (await a.db.list("desktopGrants"))[0];
  await a.db.tx((t) =>
    t.put("desktopGrants", grant.id, { ...grant, expires: 0 }),
  );
  assert.equal(
    (await a.request("/api/desktop/auth/exchange", flow)).status,
    403,
  );
});
test("Windows desktop sessions preserve their platform without weakening Feishu authentication", async (t) => {
  const a = await app(t);
  const flow = await begin(a, randomUUID(), "Windows");
  const response = await a.request("/api/desktop/auth/exchange", flow);
  assert.equal(response.status, 200);
  const session = await response.json();
  const device = await a.db.get("devices", session.deviceId);
  assert.equal(device.platform, "Windows");
  assert.equal(session.authentication, "feishu");
  assert.equal((await a.request("/api/client/policy", undefined, session.token)).status, 200);
  const invalid = await a.request("/api/desktop/auth/start", {
    challenge: "a".repeat(43), installationId: randomUUID(), deviceName: "Test", platform: "admin",
  });
  assert.equal(invalid.status, 400);
});
for (const platform of ["Android", "iOS"]) test(`${platform} uses bound mobile callback and Feishu-only authorization`, async (t) => {
  const a = await app(t);
  const flow = await begin(a, randomUUID(), platform);
  assert.equal((await a.request("/api/desktop/auth/exchange", { ...flow, verifier: "X".repeat(43) })).status, 403);
  const response = await a.request("/api/desktop/auth/exchange", flow);
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.equal((await a.db.get("devices", session.deviceId)).platform, platform);
  assert.equal(session.authentication, "feishu");
  assert.equal((await a.request("/api/client/policy", undefined, session.token)).status, 200);
  await a.service.employee({ ...a.employee, enabled: false }, a.employee.id, "test");
  assert.ok([401, 403].includes((await a.request("/api/client/session/renew", {}, session.token)).status));
});
test("live desktop sessions renew beyond eight hours, retain Feishu proof, and expire without renewal", async (t) => {
  const a = await app(t);
  const login = await (await a.request("/api/desktop/auth/exchange", await begin(a))).json();
  const session = (await a.db.list("sessions"))[0];
  const originalProof = Date.now() - 10 * 3600_000;
  await a.db.tx(tx => tx.put("sessions", session.id, { ...session, feishuAt: originalProof, expires: Date.now() + 60000 }));
  const renew = await a.request("/api/client/session/renew", {}, login.token);
  assert.equal(renew.status, 200);
  assert.ok(Date.parse((await renew.json()).expiresAt) > Date.now() + 7 * 3600_000);
  const renewed = await a.db.get("sessions", session.id);
  assert.equal(renewed.feishuAt, originalProof);
  assert.equal((await a.request("/api/client/policy", undefined, login.token)).status, 200);
  await a.db.tx(tx => tx.put("sessions", session.id, { ...renewed, expires: Date.now() - 1 }));
  assert.equal((await a.request("/api/client/session/renew", {}, login.token)).status, 401);
});
test("renewal cannot revive logout, device revocation, disabled employees or changed provider", async (t) => {
  const a = await app(t);
  const login = async () => (await a.request("/api/desktop/auth/exchange", await begin(a))).json();
  const first = await login();
  const stale = (await a.db.list("sessions"))[0];
  await a.request("/api/client/logout", {}, first.token);
  await assert.rejects(a.service.renewClientSession(stale), e => e.status === 401);
  const second = await login();
  await a.service.revokeDevice(second.deviceId, "test");
  assert.equal((await a.request("/api/client/session/renew", {}, second.token)).status, 401);
  const third = await login();
  const oldProvider = a.auth.feishuConfig.bind(a.auth);
  a.auth.feishuConfig = async () => ({ ...await oldProvider(), revision: "changed" });
  assert.equal((await a.request("/api/client/session/renew", {}, third.token)).status, 401);
  a.auth.feishuConfig = oldProvider;
  await a.service.employee({ ...a.employee, enabled: false }, a.employee.id, "test");
  assert.equal((await a.request("/api/client/session/renew", {}, third.token)).status, 401);
});
test("renewal rejects admin-provisioned devices and browser sessions", async (t) => {
  const a = await app(t);
  const d = await a.service.createDevice(a.employee.id, { name: "device", platform: "macOS" }, "test");
  assert.equal((await a.request("/api/client/session/renew", {}, d.token)).status, 403);
  const browser = await a.auth.issue({ role: "employee", employeeId: a.employee.id, authMethod: "feishu", providerRevision: "environment", feishuAt: Date.now() });
  // The app fixture supplies its provider through the integration service.
  const record = (await a.db.list("sessions")).find(s => !s.deviceId);
  const provider = await a.auth.feishuConfig();
  await a.db.tx(tx => tx.put("sessions", record.id, { ...record, providerRevision: provider.revision }));
  assert.equal((await a.request("/api/client/session/renew", {}, browser)).status, 403);
});
