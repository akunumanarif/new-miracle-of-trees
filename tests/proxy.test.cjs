const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");
const { NextRequest, NextResponse } = require("next/server");

function setup(getUser, { realClient = false, fetchImpl = fetch } = {}) {
  const exports = {};
  let options;
  let expire;
  let cleared = false;
  const code = ts.transpileModule(readFileSync(resolve(__dirname, "../proxy.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(code, {
    exports, AbortController, AbortSignal, fetch: fetchImpl,
    process: { env: { NODE_ENV: "production", NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.co", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "test-key" } },
    setTimeout(callback, delay) { assert.equal(delay, 5000); expire = callback; return 1; },
    clearTimeout() { cleared = true; },
    require(name) {
      if (name === "next/server") return { NextResponse };
      if (name === "@supabase/ssr") return {
        createServerClient(url, key, config) {
          options = config;
          if (realClient) return require("@supabase/ssr").createServerClient(url, key, config);
          return { auth: { getUser: () => getUser(config) } };
        },
      };
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  return { ...exports, get options() { return options; }, expire: () => expire(), get cleared() { return cleared; } };
}

const request = (path = "/admin", method = "GET") => new NextRequest(`https://example.com${path}`, { method });

test("login GET/HEAD remain accessible with stale cookies during an Auth outage", async () => {
  const api = setup(() => { throw new Error("Auth must not be contacted"); });
  for (const method of ["GET", "HEAD"]) {
    const req = request("/admin/login", method);
    req.cookies.set("sb-test-auth-token", "stale-session");
    const response = await api.proxy(req);
    assert.equal(response.headers.get("x-middleware-next"), "1");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
  assert.equal(api.options, undefined);
});

test("refresh persists cookies on both request and response without losing no-store", async () => {
  const req = request();
  const api = setup(async options => {
    options.cookies.setAll([{ name: "sb-test-auth-token", value: "refreshed", options: { httpOnly: true, secure: true, sameSite: "lax" } }]);
    return { error: null };
  });
  const response = await api.proxy(req);
  assert.equal(req.cookies.get("sb-test-auth-token").value, "refreshed");
  assert.equal(response.cookies.get("sb-test-auth-token").value, "refreshed");
  assert.equal(response.cookies.get("sb-test-auth-token").secure, true);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(api.cleared, true);
});

test("a stuck Auth operation is bounded, aborted, and cannot write cookies later", async () => {
  let complete;
  const api = setup(() => new Promise(resolve => { complete = resolve; }));
  const req = request();
  const pending = api.proxy(req);
  api.expire();
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "5");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-middleware-next"), null);
  assert.match(await response.text(), /Silakan coba lagi/);
  await assert.rejects(api.options.global.fetch("https://test.supabase.co/auth/v1/user"), { name: "AbortError" });
  api.options.cookies.setAll([{ name: "sb-test-auth-token", value: "late", options: {} }]);
  complete({ error: null });
  await Promise.resolve();
  assert.equal(req.cookies.get("sb-test-auth-token"), undefined);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(api.cleared, true);
});

test("Auth outages return 503, including login POST, without leaking provider errors", async () => {
  for (const result of [
    () => { throw new Error("sensitive-provider-details"); },
    async () => ({ error: { name: "AuthRetryableFetchError", status: 0 } }),
    async () => ({ error: { name: "AuthApiError", status: 503 } }),
  ]) {
    const api = setup(result);
    const response = await api.proxy(request("/admin/login", "POST"));
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /sensitive-provider-details/);
    assert.equal(api.cleared, true);
  }
});

test("invalid sessions continue to the existing server-side authorization guard", async () => {
  const api = setup(async () => ({ error: { name: "AuthApiError", status: 401 } }));
  assert.equal((await api.proxy(request())).headers.get("x-middleware-next"), "1");
});

test("real Supabase SSR client handles anonymous requests without a network call", async () => {
  const api = setup(null, { realClient: true });
  const response = await api.proxy(request());
  assert.equal(response.headers.get("x-middleware-next"), "1");
  assert.equal(api.cleared, true);
});

test("real Supabase SSR user verification aborts a stalled upstream and preserves the session", async () => {
  let signal;
  let notifyStarted;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const api = setup(null, {
    realClient: true,
    fetchImpl: async (_input, init) => {
      assert.equal(init.cache, "no-store");
      signal = init.signal;
      notifyStarted();
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  const req = request();
  const session = "base64-" + Buffer.from(JSON.stringify({
    access_token: "test-token", refresh_token: "test-refresh",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: "test-user" },
  })).toString("base64url");
  req.cookies.set("sb-test-auth-token", session);
  const pending = api.proxy(req);
  await started;
  api.expire();
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(signal.aborted, true);
  assert.equal(req.cookies.get("sb-test-auth-token").value, session);
  assert.equal(response.headers.get("set-cookie"), null);
});
