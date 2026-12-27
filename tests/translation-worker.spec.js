import { test, expect } from "@playwright/test";
import worker, { verifyAccessToken, resetKeyCacheForTests, resetSchemaForTests, ENGINES } from "../workers/translation/worker.js";
import { contextKey, sentenceContext } from "../context-translation.js";
import { createLedger } from "./d1-fake.mjs";

// The production translation Worker, run in Node. Everything outside is a stand-in: the
// Access signing keys are made here, DeepL and Anthropic are counters, and the D1 ledger is
// SQLite in memory with the real schema. No real Cloudflare, DeepL or Anthropic.
test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Runs in Node; once is enough."));

const TEAM = "https://audio-loop-test.cloudflareaccess.com";
const AUD = "a".repeat(64);
const APP = "https://tools.coaching-l.net";
const USER = "client@example.com";
const DEEPL = "https://api-free.deepl.com/v2/translate";
const ANTHROPIC = "https://api.anthropic.com/v1/messages";
// A request ID as the app makes it: UUID v7, with the time of "now" in its first 48 bits.
function newId(ms = Date.now()) {
  const hex = ms.toString(16).padStart(12, "0");
  const rand = [...crypto.getRandomValues(new Uint8Array(10))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${rand.slice(0, 3)}-${"89ab"[parseInt(rand[3], 16) % 4]}${rand.slice(4, 7)}-${rand.slice(7, 19)}`;
}
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

async function makeKey(kid) {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { kid, kty: "RSA", alg: "RS256", n: jwk.n, e: jwk.e } };
}
async function sign(claims, key, header = {}) {
  const head = encode({ alg: "RS256", kid: key.kid, typ: "JWT", ...header });
  const body = encode(claims);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, Buffer.from(`${head}.${body}`));
  return `${head}.${body}.${Buffer.from(signature).toString("base64url")}`;
}
const now = () => Math.floor(Date.now() / 1000);
const claims = (extra = {}) => ({
  aud: [AUD], email: USER, exp: now() + 600, iat: now() - 5, nbf: now() - 5,
  iss: TEAM, type: "app", sub: "user-1", ...extra,
});

let accessKey, strangerKey;
let keysAvailable = true;
let keysAnswer = null; // when set, the key address answers this instead
const calls = { deepl: [], anthropic: [], keys: 0, unexpected: [], keyRedirects: [] };
let anthropicAnswer = null; // (body) => Response or Promise of one
const realFetch = globalThis.fetch;
function fakeNetwork(input, init) {
  const url = typeof input === "string" ? input : input.url;
  if (init?.redirect !== undefined && !["follow", "manual"].includes(init.redirect))
    return Promise.reject(new TypeError(`Invalid redirect value: ${init.redirect}`));
  if (url === `${TEAM}/cdn-cgi/access/certs`) {
    calls.keys++;
    calls.keyRedirects.push(init?.redirect);
    if (keysAnswer) return Promise.resolve(keysAnswer());
    return Promise.resolve(keysAvailable ? Response.json({ keys: [accessKey.jwk] }) : new Response("down", { status: 500 }));
  }
  if (url === DEEPL) {
    calls.deepl.push({ init, body: JSON.parse(init.body) });
    return Promise.resolve(Response.json({ translations: [{ text: "どう受け止めていますか？" }] }));
  }
  if (url === ANTHROPIC) {
    const sent = JSON.parse(init.body);
    calls.anthropic.push({ init, body: sent });
    return Promise.resolve(anthropicAnswer ? anthropicAnswer(sent, init) : claudeReply());
  }
  calls.unexpected.push(url);
  return Promise.reject(new Error(`unexpected request: ${url}`));
}

test.beforeAll(async () => {
  accessKey = await makeKey("key-1");
  strangerKey = await makeKey("key-1"); // same key id, different key: a forgery
});
const claudeReply = (text = "それはあなたにとってどう感じられますか？", usage = { input_tokens: 180, output_tokens: 30 }) =>
  Response.json({ type: "message", stop_reason: "end_turn", content: [{ type: "text", text }], usage });
let ledger;
test.beforeEach(() => {
  ledger = createLedger();
  resetSchemaForTests();
  anthropicAnswer = null;
  calls.anthropic = [];
  calls.deepl = [];
  calls.keys = 0;
  calls.unexpected = [];
  calls.keyRedirects = [];
  keysAvailable = true;
  keysAnswer = null;
  resetKeyCacheForTests();
  globalThis.fetch = fakeNetwork;
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
  // The keys are never fetched following a redirect (it could lead anywhere).
  expect(calls.keyRedirects.every((mode) => mode === "manual")).toBe(true);
  expect(calls.unexpected).toEqual([]);
});

const env = (extra = {}) => ({
  ALLOWED_ORIGIN: APP, ENABLED: "true", DEEPL_API_KEY: "test-secret",
  TRANSLATION_RATE: { limit: async () => ({ success: true }) },
  TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, BLOCKED_EMAILS: "",
  TRANSLATION_ENGINE: "deepl", DAILY_LIMIT_PER_USER: "50", MONTHLY_BUDGET_MICRO_USD: "1500000", LEDGER: ledger, ...extra,
});
const claude = (extra = {}) => env({ TRANSLATION_ENGINE: "anthropic", ANTHROPIC_API_KEY: "test-claude-secret", ...extra });
const body = { source: "How does that sit with you?", language: "en", domain: "coaching", before: "A new possibility.", after: "", engine: "deepl" };
const API = "https://translation.example.workers.dev/v2/translate";
// Each request gets a new request ID unless the test gives one.
const translate = (token, data = body, headers = {}) => new Request(API, {
  method: "POST",
  headers: {
    Origin: APP, "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.1",
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }), ...headers,
  },
  body: JSON.stringify(data && typeof data === "object" && !("requestId" in data) ? { ...data, requestId: newId() } : data),
});
const handoff = (token, state = "s".repeat(32)) => new Request(`https://translation.example.workers.dev/auth/handoff?state=${state}`, {
  headers: token === undefined ? {} : { "Cf-Access-Jwt-Assertion": token },
});

test("a signed-in user is translated once; the key goes only to DeepL's free endpoint", async () => {
  const response = await worker.fetch(translate(await sign(claims(), accessKey)), env());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ provider: "deepl-context-v1", translation: "どう受け止めていますか？" });
  expect(calls.deepl).toHaveLength(1);
  const { init, body: sent } = calls.deepl[0];
  expect(init.redirect).toBe("manual");
  expect(new Headers(init.headers).get("Authorization")).toBe("DeepL-Auth-Key test-secret");
  expect(sent.text).toEqual([body.source]);
  expect(sent.context).toMatch(/A new possibility/);
  // The Access token is never passed on to DeepL.
  expect(JSON.stringify(sent)).not.toContain("eyJ");
});

test("no sign-in, a bad token or a blocked user never reaches DeepL", async () => {
  const cases = [
    [undefined, 401], ["", 401], ["not.a.token", 401],
    [await sign(claims(), strangerKey), 401], // forged signature
    [await sign(claims({ exp: now() - 3600 }), accessKey), 401],
    [await sign(claims({ aud: ["b".repeat(64)] }), accessKey), 401],
    [await sign(claims({ iss: "https://other-team.cloudflareaccess.com" }), accessKey), 401],
    [await sign(claims({ type: "app", email: undefined, common_name: "service" }), accessKey), 401],
    [await sign(claims(), accessKey, { alg: "HS256" }), 401],
    [await sign(claims(), accessKey, { kid: "unknown" }), 401],
  ];
  for (const [token, status] of cases) {
    const response = await worker.fetch(translate(token), env());
    expect(response.status, String(token).slice(0, 40)).toBe(status);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  }
  // Blocked users are refused even with a valid token, whatever the letter case.
  const blocked = await worker.fetch(translate(await sign(claims(), accessKey)), env({ BLOCKED_EMAILS: " other@example.com, CLIENT@example.com " }));
  expect([blocked.status, await blocked.json()]).toEqual([403, { error: "not_allowed" }]);
  // A token without "Bearer " is not taken either.
  const plain = await worker.fetch(translate(undefined, body, { Authorization: await sign(claims(), accessKey) }), env());
  expect(plain.status).toBe(401);
  expect(calls.deepl).toHaveLength(0);
});

test("missing sign-in settings or unreachable keys refuse; nothing is translated", async () => {
  const token = await sign(claims(), accessKey);
  for (const extra of [{ TEAM_DOMAIN: "" }, { ACCESS_AUD: "" }, { ACCESS_AUD: "A".repeat(64) },
    { TEAM_DOMAIN: "https://evil.example.com" }, { TEAM_DOMAIN: `${TEAM}/` }, { ENABLED: "false" }, { DEEPL_API_KEY: "" },
    { LEDGER: undefined }, { TRANSLATION_ENGINE: "" }, { TRANSLATION_ENGINE: "constructor" }, { TRANSLATION_ENGINE: "other" },
    { DAILY_LIMIT_PER_USER: "" }, { DAILY_LIMIT_PER_USER: "0" }, { MONTHLY_BUDGET_MICRO_USD: "x" }])
  {
    const refused = await worker.fetch(translate(token), env(extra));
    // Always with a code: the app must not take a refusal for "result unknown".
    expect([refused.status, await refused.json()], JSON.stringify(extra))
      .toEqual([503, { error: extra.ENABLED === "false" ? "paused" : "unavailable" }]);
  }
  // The key of the chosen service is checked after sign-in, so the keys may be cached now.
  resetKeyCacheForTests();
  calls.keys = 0;
  keysAvailable = false;
  const down = await worker.fetch(translate(token), env());
  expect([down.status, await down.json()]).toEqual([503, { error: "unavailable" }]);
  // Not fetched again on every request while the keys are down.
  expect((await worker.fetch(translate(token), env())).status).toBe(503);
  expect(calls.keys).toBe(1);
  expect(calls.deepl).toHaveLength(0);
});

test("checks that were there before stay: origin, limits, sizes, and sign-in comes first", async () => {
  const token = await sign(claims(), accessKey);
  expect((await worker.fetch(translate(token, body, { Origin: "https://other.example" }), env())).status).toBe(403);
  expect((await worker.fetch(translate(token), env({ TRANSLATION_RATE: { limit: async () => ({ success: false }) } }))).status).toBe(429);
  expect((await worker.fetch(translate(token, { ...body, before: "a".repeat(1501) }), env())).status).toBe(400);
  expect((await worker.fetch(translate(token, { ...body, source: "a".repeat(25000) }), env())).status).toBe(413);
  // Without a sign-in, the rate limit is not even asked (so strangers cannot use it up).
  let asked = 0;
  const counted = env({ TRANSLATION_RATE: { limit: async () => { asked++; return { success: true }; } } });
  expect((await worker.fetch(translate(undefined), counted)).status).toBe(401);
  expect(asked).toBe(0);
  // The browser may send the token: the preflight allows the Authorization header.
  const preflight = await worker.fetch(new Request(API, {
    method: "OPTIONS", headers: { Origin: APP, "Access-Control-Request-Headers": "authorization, content-type" },
  }), env());
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe("Authorization, Content-Type");
  expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(APP);
  expect(calls.deepl).toHaveLength(0);
});

test("DeepL errors never leak or retry", async () => {
  const token = await sign(claims(), accessKey);
  let count = 0;
  for (const status of [456, 429, 403, 302]) {
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url !== DEEPL) return fakeNetwork(input, init);
      count++;
      return new Response("private upstream details test-secret", { status });
    };
    const result = await worker.fetch(translate(token), env());
    expect(result.status).toBe([403, 302].includes(status) ? 502 : status);
    expect(await result.json()).toEqual([403, 302].includes(status) ? { error: "upstream_rejected", status } : {});
  }
  expect(count).toBe(4);
  // DeepL has no cost to check later: each try counts for the day and is closed at 0, never
  // left "unknown" (which would be kept forever). Only a fixed code is written.
  expect(ledger.rows("SELECT state, actual, result FROM requests ORDER BY created_at, result")).toEqual(
    expect.arrayContaining([{ state: "settled", actual: 0, result: "upstream_rejected" }]));
  expect(ledger.rows("SELECT DISTINCT state FROM requests")).toEqual([{ state: "settled" }]);
  expect(ledger.rows("SELECT count FROM user_days")).toEqual([{ count: 4 }]);
  expect(JSON.stringify(ledger.rows("SELECT * FROM requests"))).not.toContain("private");
});

test("the sign-in hand-off gives the token only to a verified user, only to the app's origin", async () => {
  const token = await sign(claims(), accessKey);
  const page = await worker.fetch(handoff(token), env());
  expect(page.status).toBe(200);
  const csp = page.headers.get("Content-Security-Policy");
  expect(csp).toMatch(/^default-src 'none'; script-src 'nonce-[0-9a-f]{32}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
  expect(page.headers.get("Cache-Control")).toBe("no-store");
  const html = await page.text();
  expect(html).toContain(`window.opener.postMessage(data, ${JSON.stringify(APP)})`);
  expect(html).toContain(token);
  expect(html.match(/<\/script>/g)).toHaveLength(1);
  // The page's only script carries the nonce the policy allows.
  expect(html).toContain(`<script nonce="${csp.match(/nonce-([0-9a-f]{32})/)[1]}">`);
  // No Origin header on a navigation: the hand-off does not depend on it.
  expect((await worker.fetch(handoff(undefined), env())).status).toBe(401);
  expect((await worker.fetch(handoff(await sign(claims(), strangerKey)), env())).status).toBe(401);
  expect((await worker.fetch(handoff(token, "short"), env())).status).toBe(400);
  // A blocked user gets a page that tells them, and the app only the refusal: no token.
  const refused = await worker.fetch(handoff(token), env({ BLOCKED_EMAILS: USER }));
  expect(refused.status).toBe(403);
  const refusedCsp = refused.headers.get("Content-Security-Policy");
  const refusedHtml = await refused.text();
  expect(refusedHtml).toContain("このメールアドレスでは翻訳を利用できません");
  expect(refusedHtml).toContain(`"error":"not_allowed"`);
  expect(refusedHtml).toContain(`"state":"${"s".repeat(32)}"`);
  expect(refusedHtml).toContain(`window.opener.postMessage(data, ${JSON.stringify(APP)})`);
  expect(refusedHtml).toContain(`<script nonce="${refusedCsp.match(/nonce-([0-9a-f]{32})/)[1]}">`);
  expect(refusedHtml).not.toContain(token.split(".")[2]);
  expect(refusedHtml).not.toContain("eyJ");
  for (const extra of [{ ENABLED: "false" }, { ACCESS_AUD: "" }, { ALLOWED_ORIGIN: "*" }, { ALLOWED_ORIGIN: "https://tools.coaching-l.net/" }])
    expect((await worker.fetch(handoff(token), env(extra))).status, JSON.stringify(extra)).toBe(503);
  keysAvailable = false;
  resetKeyCacheForTests();
  expect((await worker.fetch(handoff(token), env())).status).toBe(503);
  expect(calls.deepl).toHaveLength(0);
});

test("a token checked directly reports a reason and no identity on failure", async () => {
  const config = { team: TEAM, aud: AUD, blocked: [] };
  expect(await verifyAccessToken(await sign(claims(), accessKey), config)).toMatchObject({ email: USER, sub: "user-1" });
  expect(await verifyAccessToken(await sign(claims(), accessKey), { ...config, blocked: [USER] })).toEqual({ error: "not_allowed" });
  expect(await verifyAccessToken(await sign(claims({ exp: "never" }), accessKey), config)).toEqual({ error: "claims" });
});

test("cache identity changes with language, adjacent text and domain", () => {
  const c = sentenceContext([{ text: "before" }, { text: "target" }, { text: "after" }], 1);
  for (const variant of [{ ...c, before: "changed" }, { ...c, after: "changed" }, { ...c, domain: "coaching" }])
    expect(contextKey("target", "en", c)).not.toBe(contextKey("target", "en", variant));
  expect(contextKey("target", "en", c)).not.toBe(contextKey("target", "zh-CN", c));
});

test("keys that cannot be used are not kept: the Worker refuses, then recovers after a minute", async () => {
  const token = await sign(claims(), accessKey);
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  try {
    // A redirect is refused even if it carries the right keys.
    keysAnswer = () => Response.json({ keys: [accessKey.jwk] }, { status: 302, headers: { Location: "https://elsewhere.example/certs" } });
    expect((await worker.fetch(translate(token), env())).status).toBe(503);
    // An empty list, and a key with the right id but no usable numbers: refused (503,
    // not 401), and fetched again once a minute has passed.
    // A key text as long as a 2048-bit key whose number starts with a zero byte: 2040 bits.
    const short = Buffer.from(accessKey.jwk.n, "base64url");
    short[0] = 0;
    const weak = { ...accessKey.jwk, n: short.toString("base64url") };
    expect(weak.n).toHaveLength(accessKey.jwk.n.length);
    for (const keys of [[], [{ kid: "key-1", kty: "RSA" }], [{ kid: "key-1", kty: "RSA", n: "AA", e: "AQAB" }], [weak]]) {
      shift += 61 * 1000;
      keysAnswer = () => Response.json({ keys });
      const broken = await worker.fetch(translate(token), env());
      expect([broken.status, await broken.json()], JSON.stringify(keys)).toEqual([503, { error: "unavailable" }]);
    }
    expect(calls.keys).toBe(5);
    // Fixed at the source: the next request a minute later translates (not 10 minutes).
    keysAnswer = null;
    expect((await worker.fetch(translate(token), env())).status).toBe(503); // too soon
    shift += 61 * 1000;
    expect((await worker.fetch(translate(token), env())).status).toBe(200);
    expect(calls.keys).toBe(6);
    expect(calls.deepl).toHaveLength(1);
  } finally {
    Date.now = realNow;
  }
});

test("a rate limit that fails, or a body that breaks off, gets a plain answer", async () => {
  const token = await sign(claims(), accessKey);
  const failing = env({ TRANSLATION_RATE: { limit: async () => { throw new Error("internal detail"); } } });
  const limit = await worker.fetch(translate(token), failing);
  expect([limit.status, await limit.json()]).toEqual([503, { error: "unavailable" }]);
  const broken = new Request(API, {
    method: "POST",
    headers: { Origin: APP, "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.1", Authorization: `Bearer ${token}` },
    body: new ReadableStream({ pull(controller) { controller.error(new Error("internal detail")); } }),
    duplex: "half",
  });
  const cut = await worker.fetch(broken, env());
  expect([cut.status, await cut.json()]).toEqual([400, {}]);
  expect(calls.deepl).toHaveLength(0);
});

// ---- Usage ledger and the chosen service (ARCHITECTURE 7) ----
const userId = `${TEAM}|user-1`;
const rows = () => ledger.rows("SELECT * FROM requests ORDER BY created_at, request_id");
const dayCount = (user = userId) => ledger.rows("SELECT COALESCE(SUM(count), 0) AS n FROM user_days WHERE user_id = ?", user)[0].n;
const monthCost = () => ledger.rows("SELECT COALESCE(SUM(cost), 0) AS n FROM months")[0].n;
const stopped = () => ledger.rows("SELECT name FROM flags WHERE name = 'paid_stop'").length === 1;
async function withClock(start, run) {
  const realNow = Date.now;
  const clock = { ms: start };
  Date.now = () => clock.ms;
  try { return await run(clock); } finally { Date.now = realNow; }
}

test("the old address is gone, and only the service the user approved is used", async () => {
  const token = await sign(claims(), accessKey);
  const old = await worker.fetch(new Request("https://translation.example.workers.dev/translate", {
    method: "POST", headers: { Origin: APP, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...body, requestId: newId() }),
  }), env());
  expect(old.status).toBe(404);
  // No service named, or another one than the admin chose: refused before anything is reserved
  // (written down as a refusal, not counted, nothing sent).
  for (const engine of [undefined, "", "anthropic", "openai", "DEEPL"]) {
    const response = await worker.fetch(translate(token, { ...body, engine }), env());
    expect([response.status, await response.json()], String(engine)).toEqual([409, { error: "engine_changed" }]);
  }
  const switched = await worker.fetch(translate(token, body), claude());
  expect([switched.status, await switched.json()]).toEqual([409, { error: "engine_changed" }]);
  expect(calls.deepl).toHaveLength(0);
  expect(calls.anthropic).toHaveLength(0);
  expect(rows().map((r) => [r.state, r.result, r.reserved])).toEqual(Array(6).fill(["refused", "engine_changed", 0]));
  expect(ledger.rows("SELECT * FROM user_days")).toEqual([]);
  ledger.sqlite.exec("DELETE FROM requests");
  // OpenAI is not set up yet: refused even when chosen and approved.
  const openai = await worker.fetch(translate(token, { ...body, engine: "openai" }), env({ TRANSLATION_ENGINE: "openai", OPENAI_API_KEY: "k" }));
  expect(openai.status).toBe(503);
  // Without the chosen service's key: refused.
  expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude({ ANTHROPIC_API_KEY: "" }))).status).toBe(503);
  expect(rows()).toEqual([]);
});

test("request IDs: a fixed form, close to now, and the same one is never sent twice", async () => {
  const token = await sign(claims(), accessKey);
  const bad = ["", "not-an-id", crypto.randomUUID() /* version 4 */, newId(Date.now() - 10 * 60 * 1000 - 1000), newId(Date.now() + 10 * 60 * 1000 + 1000), 7];
  for (const requestId of bad) {
    const response = await worker.fetch(translate(token, { ...body, requestId }), env());
    expect([response.status, await response.json()], String(requestId)).toEqual([400, { error: "request_id" }]);
  }
  expect(rows()).toEqual([]);
  // Upper case is the same ID.
  const id = newId();
  expect((await worker.fetch(translate(token, { ...body, requestId: id.toUpperCase() }), env())).status).toBe(200);
  const again = await worker.fetch(translate(token, { ...body, requestId: id }), env());
  expect([again.status, await again.json()]).toEqual([409, { error: "duplicate" }]);
  expect(calls.deepl).toHaveLength(1);
  expect(rows().map((r) => [r.request_id, r.state])).toEqual([[id, "settled"]]);
});

test("a new, empty database gets its tables from the Worker", async () => {
  const token = await sign(claims(), accessKey);
  ledger = createLedger({ empty: true });
  expect(ledger.rows("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
  expect((await worker.fetch(translate(token), env())).status).toBe(200);
  expect(ledger.rows("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') ORDER BY name").map((r) => r.name)).toEqual([
    "cancel_totals", "flags", "months", "requests", "reserve_totals", "settle_totals", "state_paths", "user_days", "user_months"]);
  expect(rows()).toHaveLength(1);
  // A database that cannot be set up: nothing is sent, and the next request tries again.
  resetSchemaForTests();
  ledger = createLedger({ empty: true });
  ledger.broken = true;
  expect((await worker.fetch(translate(token), env())).status).toBe(503);
  ledger.broken = false;
  expect((await worker.fetch(translate(token), env())).status).toBe(200);
  expect(calls.deepl).toHaveLength(2);
});

test("a ledger row holds no text, address, key or token, and the totals are made on first use", async () => {
  const token = await sign(claims(), accessKey);
  expect(ledger.rows("SELECT * FROM user_days")).toEqual([]); // a new day or month: no totals yet
  expect((await worker.fetch(translate(token), env())).status).toBe(200);
  const [row] = rows();
  expect(row).toMatchObject({ user_id: userId, engine: "deepl", paid: 0, reserved: 0, actual: 0, state: "settled", result: "ok" });
  expect(row.chars).toBe([...body.source].length + [...body.before].length);
  expect(dayCount()).toBe(1);
  const everything = JSON.stringify([rows(), ledger.rows("SELECT * FROM user_days"), ledger.rows("SELECT * FROM user_months"), ledger.rows("SELECT * FROM months"), ledger.rows("SELECT * FROM flags")]);
  for (const secret of [body.source, body.before, USER, "test-secret", "eyJ", token.slice(-20)]) expect(everything).not.toContain(secret);
});

test("50 a day per user, in Japan time; refusals are written down but not counted", async () => {
  const day = Date.parse("2027-01-31T14:00:00Z"); // 23:00 in Japan
  await withClock(day, async (clock) => {
    const token = await sign(claims({ exp: clock.ms / 1000 + 7200, iat: clock.ms / 1000, nbf: clock.ms / 1000 }), accessKey);
    const other = await sign(claims({ sub: "user-2", exp: clock.ms / 1000 + 7200, iat: clock.ms / 1000, nbf: clock.ms / 1000 }), accessKey);
    const limited = env({ DAILY_LIMIT_PER_USER: "2" });
    expect((await worker.fetch(translate(token), limited)).status).toBe(200);
    expect((await worker.fetch(translate(token), limited)).status).toBe(200);
    const third = await worker.fetch(translate(token), limited);
    expect([third.status, await third.json()]).toEqual([429, { error: "daily_limit", limit: 2 }]);
    expect(calls.deepl).toHaveLength(2);
    expect(dayCount()).toBe(2);
    expect(rows().map((r) => r.state).sort()).toEqual(["refused", "settled", "settled"]);
    // Someone else is not affected.
    expect((await worker.fetch(translate(other), limited)).status).toBe(200);
    // At midnight in Japan (15:00 UTC) a new day starts; a new month too.
    clock.ms = Date.parse("2027-01-31T15:00:00Z");
    expect((await worker.fetch(translate(token), limited)).status).toBe(200);
    expect(ledger.rows("SELECT day, count FROM user_days WHERE user_id = ? ORDER BY day", userId)).toEqual([
      { day: "2027-01-31", count: 2 }, { day: "2027-02-01", count: 1 }]);
    expect(ledger.rows("SELECT month FROM months ORDER BY month").map((r) => r.month)).toEqual(["2027-01", "2027-02"]);
  });
});

test("49 used and two at once: only one more goes out", async () => {
  const token = await sign(claims(), accessKey);
  const limited = env({ DAILY_LIMIT_PER_USER: "50" });
  for (let i = 0; i < 49; i++) expect((await worker.fetch(translate(token), limited)).status).toBe(200);
  const results = await Promise.all([worker.fetch(translate(token), limited), worker.fetch(translate(token), limited)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
  expect(calls.deepl).toHaveLength(50);
  expect(dayCount()).toBe(50);
});

test("Claude: the cheapest model, no thinking, low effort; reserved first, then settled at cost", async () => {
  const token = await sign(claims(), accessKey);
  const response = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
  expect(await response.json()).toEqual({ provider: "anthropic-context-v1", translation: "それはあなたにとってどう感じられますか？" });
  expect(calls.anthropic).toHaveLength(1);
  const { init, body: sent } = calls.anthropic[0];
  const head = new Headers(init.headers);
  expect(head.get("x-api-key")).toBe("test-claude-secret");
  expect(head.get("anthropic-version")).toBe("2026-10-21");
  expect(init.redirect).toBe("manual");
  expect(sent).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 2048, thinking: { type: "disabled" }, output_config: { effort: "low" } });
  for (const name of ["temperature", "top_p", "top_k"]) expect(sent).not.toHaveProperty(name);
  expect(JSON.parse(sent.messages[0].content)).toEqual({ source_language: "English", domain: "coaching", before: body.before, target: body.source, after: "" });
  expect(JSON.stringify(sent)).not.toContain("eyJ");
  // Reserved: (bytes of the request + 256) x $0.10/M + 2048 x $0.50/M, rounded up. Settled: 180 x 0.1 + 30 x 0.5 = 33.
  const reserved = Math.ceil(((Buffer.byteLength(init.body) + 256) * 100000 + 2048 * 500000) / 1e6);
  expect(rows()[0]).toMatchObject({ paid: 1, reserved, actual: 33, input_tokens: 180, output_tokens: 30, state: "settled", model: "claude-haiku-5-5" });
  expect(monthCost()).toBe(33);
  expect(ledger.rows("SELECT count, cost FROM user_months")).toEqual([{ count: 1, cost: 33 }]);
  expect(stopped()).toBe(false);
  // The longest allowed request stays near half a yen (ARCHITECTURE 7.3).
  const long = await worker.fetch(translate(token, { ...body, engine: "anthropic", source: "あ".repeat(1500), before: "😀".repeat(1500), after: "語".repeat(1500) }), claude());
  expect(long.status).toBe(200);
  expect(rows()[1].reserved).toBeGreaterThan(2000);
  expect(rows()[1].reserved).toBeLessThan(4000);
});

test("the monthly budget is checked with the largest possible cost before sending", async () => {
  const token = await sign(claims(), accessKey);
  const tight = claude({ MONTHLY_BUDGET_MICRO_USD: "1000" }); // one short request reserves about 1,150
  const refused = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), tight);
  expect([refused.status, await refused.json()]).toEqual([429, { error: "budget" }]);
  expect(calls.anthropic).toHaveLength(0);
  expect(rows().map((r) => [r.state, r.result, r.reserved])).toEqual([["refused", "budget", 0]]);
  expect(monthCost()).toBe(0);
  expect(dayCount()).toBe(0);
  // Spent + reserved + this one must fit.
  const room = claude({ MONTHLY_BUDGET_MICRO_USD: "1800" });
  expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), room)).status).toBe(200);
  expect(monthCost()).toBe(33);
  ledger.sqlite.exec("UPDATE months SET cost = 1000");
  expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), room)).status).toBe(429);
  expect(calls.anthropic).toHaveLength(1);
});

test("one paid request at a time; one left pending past 60 seconds stops paid requests until checked", async () => {
  await withClock(Date.now(), async (clock) => {
    const token = await sign(claims({ exp: clock.ms / 1000 + 7200 }), accessKey);
    let release;
    anthropicAnswer = () => new Promise((resolve) => { release = () => resolve(claudeReply()); });
    const first = worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
    await new Promise((r) => setTimeout(r, 20));
    const second = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
    expect([second.status, await second.json()]).toEqual([429, { error: "busy" }]);
    // DeepL is not paid and does not wait for the slot (the admin uses one service at a time anyway).
    release();
    expect((await first).status).toBe(200);
    anthropicAnswer = null;
    expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(200);
    // A request left pending (its Worker stopped, or its result could not be written) holds
    // the slot; after 60 seconds it means trouble, so paid requests stop until the admin checks.
    ledger.sqlite.prepare(`INSERT INTO requests (user_id, request_id, created_at, day, month, engine, model, paid, chars, reserved, state, result, day_limit, budget)
      VALUES (?, ?, ?, ?, ?, 'anthropic', 'claude-haiku-5-5', 1, 10, 3000, 'pending', 'reserved', 50, 1500000)`)
      .run(userId, newId(clock.ms), clock.ms, new Date(clock.ms + 9 * 3600e3).toISOString().slice(0, 10), new Date(clock.ms + 9 * 3600e3).toISOString().slice(0, 7));
    const waiting = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
    expect([waiting.status, await waiting.json()]).toEqual([429, { error: "busy" }]);
    expect(stopped()).toBe(false);
    clock.ms += 60 * 1000 + 1;
    const lost = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
    expect([lost.status, await lost.json()]).toEqual([503, { error: "paused" }]);
    expect(stopped()).toBe(true);
    clock.ms += 3600 * 1000;
    expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(503);
    expect(calls.anthropic).toHaveLength(2);
  });
});

test("an answer that costs more than reserved is written down and stops new paid requests", async () => {
  const token = await sign(claims(), accessKey);
  anthropicAnswer = () => claudeReply("訳", { input_tokens: 90000, output_tokens: 2048 });
  const over = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
  expect(over.status).toBe(200);
  const [row] = rows();
  expect(row.actual).toBeGreaterThan(row.reserved);
  expect(monthCost()).toBe(row.actual);
  expect(stopped()).toBe(true);
  anthropicAnswer = null;
  const next = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
  expect([next.status, await next.json()]).toEqual([503, { error: "paused" }]);
  expect(calls.anthropic).toHaveLength(1);
  // Free DeepL is not stopped by it.
  expect((await worker.fetch(translate(token), env())).status).toBe(200);
});

test("no answer, a cut connection or an unreadable one: counted in full, never sent again", async () => {
  const token = await sign(claims(), accessKey);
  const cases = [
    [() => Promise.reject(new TypeError("network")), { error: "result_unknown" }, "connection"],
    [() => new Response("{ broken", { status: 200, headers: { "Content-Type": "application/json" } }), { error: "result_unknown" }, "upstream_unreadable"],
    // Rejected with no cost reported: may still be charged, so the app is told "result unknown".
    [() => new Response("private details test-claude-secret", { status: 529 }), { error: "result_unknown" }, "upstream_rejected"],
  ];
  for (const [answer, reply, result] of cases) {
    anthropicAnswer = answer;
    const response = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
    expect([response.status, await response.json()], result).toEqual([502, reply]);
  }
  expect(calls.anthropic).toHaveLength(3);
  expect(rows().map((r) => [r.state, r.result, r.actual])).toEqual([["unknown", "connection", null], ["unknown", "upstream_unreadable", null], ["unknown", "upstream_rejected", null]]);
  // Each keeps its whole reservation and counts for the day.
  expect(monthCost()).toBe(rows().reduce((sum, r) => sum + r.reserved, 0));
  expect(dayCount()).toBe(3);
  expect(JSON.stringify(rows())).not.toContain("private details");
  // A refusal by the model is paid for (its usage is settled) but gives no translation.
  anthropicAnswer = () => Response.json({ stop_reason: "refusal", content: [], usage: { input_tokens: 100, output_tokens: 0 } });
  const refusal = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
  expect([refusal.status, await refusal.json()]).toEqual([502, { error: "upstream_answer" }]);
  expect(rows().at(-1)).toMatchObject({ state: "settled", actual: 10, result: "upstream_answer" });
});

test("the upstream is cut off after 12 seconds; the request stays counted", async () => {
  const token = await sign(claims(), accessKey);
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => realTimeout(fn, ms === 12000 ? 5 : ms, ...rest);
  try {
    anthropicAnswer = (sent, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const response = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
    expect([response.status, await response.json()]).toEqual([502, { error: "result_unknown" }]);
  } finally {
    globalThis.setTimeout = realTimeout;
  }
  expect(rows()[0]).toMatchObject({ state: "unknown", result: "timeout" });
  // Marked unknown at once: the paid slot is free for the next request.
  anthropicAnswer = null;
  expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(200);
});

test("if the ledger fails, or its totals cannot be written, nothing is sent", async () => {
  const token = await sign(claims(), accessKey);
  ledger.broken = true;
  const down = await worker.fetch(translate(token), env());
  expect([down.status, await down.json()]).toEqual([503, { error: "unavailable" }]);
  ledger.broken = false;
  // Totals that cannot be written (for example a missing table) undo the whole reservation.
  ledger.sqlite.exec("DROP TABLE months");
  ledger.sqlite.exec("CREATE TABLE months (month TEXT PRIMARY KEY, cost INTEGER NOT NULL CHECK (cost < 0)) WITHOUT ROWID");
  const broken = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
  expect([broken.status, await broken.json()]).toEqual([503, { error: "unavailable" }]);
  expect(rows()).toEqual([]);
  expect(dayCount()).toBe(0);
  expect(stopped()).toBe(true); // paid requests wait for the admin
  expect(calls.deepl).toHaveLength(0);
  expect(calls.anthropic).toHaveLength(0);
});

test("a request settles once; states move only forward", async () => {
  const token = await sign(claims(), accessKey);
  expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(200);
  const id = rows()[0].request_id;
  for (const to of ["settled", "pending", "unknown", "cancelled"])
    expect(() => ledger.sqlite.prepare("UPDATE requests SET state = ?, actual = 1 WHERE request_id = ?").run(to, id), to).toThrow(/ledger_state/);
  expect(monthCost()).toBe(33);
  // Unknown -> settled once (the admin's check), with the totals moved from reserved to actual.
  ledger.sqlite.prepare(`INSERT INTO requests (user_id, request_id, created_at, day, month, engine, model, paid, chars, reserved, state, result, day_limit, budget)
    SELECT user_id, 'x', created_at, day, month, engine, model, 1, 1, 0, 'pending', 'reserved', 50, 1500000 FROM requests WHERE request_id = ?`).run(id);
  ledger.sqlite.exec("UPDATE requests SET state = 'unknown' WHERE request_id = 'x'");
  ledger.sqlite.exec("UPDATE requests SET state = 'settled', actual = 7 WHERE request_id = 'x'");
  expect(monthCost()).toBe(40);
  expect(() => ledger.sqlite.exec("UPDATE requests SET state = 'settled', actual = 9 WHERE request_id = 'x'")).toThrow(/ledger_state/);
  // A reservation taken back gives its count and cost back.
  ledger.sqlite.prepare(`INSERT INTO requests (user_id, request_id, created_at, day, month, engine, model, paid, chars, reserved, state, result, day_limit, budget)
    SELECT user_id, 'y', created_at, day, month, engine, model, 1, 1, 500, 'pending', 'reserved', 50, 1500000 FROM requests WHERE request_id = ?`).run(id);
  expect(monthCost()).toBe(540);
  ledger.sqlite.exec("UPDATE requests SET state = 'cancelled' WHERE request_id = 'y'");
  expect(monthCost()).toBe(40);
  expect(dayCount()).toBe(2);
});

test("the daily clean-up keeps 30 days of details, 13 months of totals, and anything unsettled", async () => {
  const now = Date.parse("2027-03-15T03:00:00Z");
  const insert = (id, ago, state, { paid = 0, month = "2027-03" } = {}) => ledger.sqlite.prepare(`INSERT INTO requests (user_id, request_id, created_at, day, month, engine, model, paid, chars, reserved, state, result, day_limit, budget)
    VALUES ('u', ?, ?, '2027-03-15', ?, 'deepl', 'deepl-context', ?, 1, ?, ?, 'x', 1000, 1500000)`).run(id, now - ago, month, paid, paid ? 900 : 0, state);
  const days = (n) => n * 86400 * 1000;
  insert("old-settled", days(31), "settled");
  insert("old-refused", days(31), "refused");
  insert("old-free-unknown", days(31), "unknown");
  insert("old-paid-unknown", days(400), "unknown", { paid: 1, month: "2026-01" });
  insert("recent", days(29), "settled");
  // Stopped halfway: unknown, still counted. A paid one also stops paid requests until checked.
  insert("stuck-paid", 61 * 1000, "pending", { paid: 1 });
  insert("stuck-free", 61 * 1000, "pending");
  ledger.sqlite.exec(`DELETE FROM user_days; DELETE FROM user_months; DELETE FROM months;
    INSERT INTO user_days VALUES ('u', '2027-02-12', 1), ('u', '2027-02-13', 1);
    INSERT INTO user_months VALUES ('u', '2025-12', 1, 0), ('u', '2026-01', 1, 900), ('u', '2026-02', 1, 0), ('u', '2027-03', 2, 900);
    INSERT INTO months VALUES ('2025-12', 0), ('2026-01', 900), ('2026-02', 0), ('2027-03', 900);`);
  // Many free requests stopped halfway: still a fixed number of statements (D1 allows 50 per run on Workers Free).
  for (let i = 0; i < 120; i++) insert(`many-${String(i).padStart(3, "0")}`, 61 * 1000, "pending");
  let statements = 0;
  const counted = { ...ledger, prepare: (sql) => (statements++, ledger.prepare(sql)), batch: (list) => ledger.batch(list) };
  await withClock(now, () => worker.scheduled({}, { LEDGER: counted }));
  expect(statements).toBeLessThan(25);
  expect(ledger.rows("SELECT count(*) AS n FROM requests WHERE request_id LIKE 'many-%' AND state = 'unknown'")).toEqual([{ n: 120 }]);
  ledger.sqlite.exec("DELETE FROM requests WHERE request_id LIKE 'many-%'");
  expect(ledger.rows("SELECT request_id, state FROM requests ORDER BY request_id")).toEqual([
    { request_id: "old-paid-unknown", state: "unknown" }, { request_id: "recent", state: "settled" },
    { request_id: "stuck-free", state: "unknown" }, { request_id: "stuck-paid", state: "unknown" }]);
  expect(stopped()).toBe(true);
  expect(ledger.rows("SELECT day FROM user_days ORDER BY day").map((r) => r.day)).toEqual(["2027-02-13", "2027-03-15"]);
  // 2026-01 is older than 13 months but still has a paid request to settle: its totals stay,
  // so the admin can still settle it.
  expect(ledger.rows("SELECT month FROM months ORDER BY month").map((r) => r.month)).toEqual(["2026-01", "2026-02", "2027-03"]);
  expect(ledger.rows("SELECT month FROM user_months ORDER BY month").map((r) => r.month)).toEqual(["2026-01", "2026-02", "2027-03"]);
  ledger.sqlite.prepare("UPDATE requests SET state = 'settled', actual = 500 WHERE request_id = 'old-paid-unknown'").run();
  expect(ledger.rows("SELECT cost FROM months WHERE month = '2026-01'")).toEqual([{ cost: 500 }]);
});

test("totals that are silently not updated, or a missing trigger: nothing is sent and paid requests stop", async () => {
  const token = await sign(claims(), accessKey);
  const tight = claude({ DAILY_LIMIT_PER_USER: "2", MONTHLY_BUDGET_MICRO_USD: "2300" });
  expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), tight)).status).toBe(200);
  // A fault that makes the totals' UPDATE change no row, without an error (Codex's PR #40 review, H1).
  for (const table of ["user_days", "user_months", "months"]) {
    ledger.sqlite.exec(`CREATE TRIGGER fault_${table} BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(IGNORE); END`);
    const response = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), tight);
    expect([response.status, await response.json()], table).toEqual([503, { error: "unavailable" }]);
    expect(stopped(), table).toBe(true);
    // Each fault on its own: the admin's check clears the flag.
    ledger.sqlite.exec(`DROP TRIGGER fault_${table}; DELETE FROM flags`);
  }
  expect(calls.anthropic).toHaveLength(1);
  expect(rows().map((r) => r.state)).toEqual(["settled"]);
  // Free DeepL is refused the same way (its day count could not be written).
  ledger.sqlite.exec("CREATE TRIGGER fault_days BEFORE UPDATE ON user_days BEGIN SELECT RAISE(IGNORE); END");
  expect((await worker.fetch(translate(token), env())).status).toBe(503);
  ledger.sqlite.exec("DROP TRIGGER fault_days");
  expect(calls.deepl).toHaveLength(0);
  // A trigger gone: no reservation is taken without it, until the Worker makes it again.
  ledger.sqlite.exec("DROP TRIGGER reserve_totals");
  expect((await worker.fetch(translate(token), env())).status).toBe(503);
  expect(calls.deepl).toHaveLength(0);
  resetSchemaForTests();
  expect((await worker.fetch(translate(token), env())).status).toBe(200);
  expect(calls.deepl).toHaveLength(1);
  expect(dayCount()).toBe(2);
});

test("the day, the month and the request ID are judged when the request is written", async () => {
  // 23:59:59.900 on 31 January in Japan; making the tables takes 200 ms.
  await withClock(Date.parse("2027-01-31T14:59:59.900Z"), async (clock) => {
    const token = await sign(claims({ exp: clock.ms / 1000 + 7200 }), accessKey);
    const slow = { ...ledger, prepare: (sql) => ledger.prepare(sql), batch: async (list) => { clock.ms += 200; return ledger.batch(list); } };
    expect((await worker.fetch(translate(token), env({ LEDGER: slow }))).status).toBe(200);
    expect(rows().map((r) => [r.day, r.month])).toEqual([["2027-02-01", "2027-02"]]);
    // A request whose ID became too old while waiting is refused, not reserved.
    resetSchemaForTests();
    const late = { ...ledger, prepare: (sql) => ledger.prepare(sql), batch: async (list) => { clock.ms += 11 * 60 * 1000; return ledger.batch(list); } };
    const response = await worker.fetch(translate(token), env({ LEDGER: late }));
    expect([response.status, await response.json()]).toEqual([400, { error: "request_id" }]);
    expect(rows()).toHaveLength(1);
    expect(calls.deepl).toHaveLength(1);
  });
});

test("an answer over its reservation that cannot be written still stops paid requests", async () => {
  await withClock(Date.now(), async (clock) => {
    const token = await sign(claims({ exp: clock.ms / 1000 + 7200 }), accessKey);
    // The ledger fails right after the answer: neither the cost nor the stop flag is written.
    anthropicAnswer = () => { ledger.broken = true; return claudeReply("訳", { input_tokens: 90000, output_tokens: 2048 }); };
    expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(200);
    ledger.broken = false;
    anthropicAnswer = null;
    expect(stopped()).toBe(false);
    expect(rows().map((r) => r.state)).toEqual(["pending"]);
    // Still pending: it holds the one paid slot, and once past 60 seconds paid requests stop.
    expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(429);
    clock.ms += 61 * 1000;
    const next = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
    expect([next.status, await next.json()]).toEqual([503, { error: "paused" }]);
    expect(stopped()).toBe(true);
    expect(calls.anthropic).toHaveLength(1);
  });
});

test("a stop flag that cannot be written keeps paid requests stopped anyway", async () => {
  await withClock(Date.now(), async (clock) => {
    const token = await sign(claims({ exp: clock.ms / 1000 + 7200 }), accessKey);
    // A fault that silently ignores the flag's write (Codex's re-review of PR #40).
    ledger.sqlite.exec("CREATE TRIGGER fault_flags BEFORE INSERT ON flags BEGIN SELECT RAISE(IGNORE); END");
    anthropicAnswer = () => claudeReply("訳", { input_tokens: 90000, output_tokens: 2048 });
    expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(200);
    anthropicAnswer = null;
    // Over its reservation, and the flag is not there: not settled, so it holds the paid slot.
    expect(rows().map((r) => r.state)).toEqual(["pending"]);
    expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(429);
    clock.ms += 61 * 1000;
    // The flag cannot be written, and that is noticed: "unavailable", not a plain "paused".
    const lost = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude());
    expect([lost.status, await lost.json()]).toEqual([503, { error: "unavailable" }]);
    // The clean-up does not let it go either while the flag cannot be written.
    await worker.scheduled({}, { LEDGER: ledger });
    expect(rows().filter((r) => r.state !== "refused").map((r) => r.state)).toEqual(["pending"]);
    expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(503);
    expect(calls.anthropic).toHaveLength(1);
    // Once the flag can be written: flagged first, then unknown; still stopped until the admin checks.
    ledger.sqlite.exec("DROP TRIGGER fault_flags");
    await worker.scheduled({}, { LEDGER: ledger });
    expect(stopped()).toBe(true);
    expect(rows().filter((r) => r.state !== "refused").map((r) => r.state)).toEqual(["unknown"]);
    expect((await worker.fetch(translate(token, { ...body, engine: "anthropic" }), claude())).status).toBe(503);
    expect(calls.anthropic).toHaveLength(1);
    // The admin's recovery (workers/translation/README.md): settle at the real cost first, then
    // remove the flag. The month's total is then the real cost, and the budget is kept.
    const tight = claude({ MONTHLY_BUDGET_MICRO_USD: "2300" });
    ledger.sqlite.exec("UPDATE requests SET state = 'settled', actual = 10024 WHERE state = 'unknown'");
    expect(monthCost()).toBe(10024);
    ledger.sqlite.exec("DELETE FROM flags");
    const after = await worker.fetch(translate(token, { ...body, engine: "anthropic" }), tight);
    expect([after.status, await after.json()]).toEqual([429, { error: "budget" }]);
    expect(calls.anthropic).toHaveLength(1);
  });
});

test("a repeated request ID is written down on its first record, never sent again", async () => {
  const token = await sign(claims(), accessKey);
  const once = { ...body, requestId: newId() };
  const request = () => new Request(API, { method: "POST", headers: { Origin: APP, "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.1", Authorization: `Bearer ${token}` }, body: JSON.stringify(once) });
  expect((await worker.fetch(request(), env())).status).toBe(200);
  expect((await worker.fetch(request(), env())).status).toBe(409);
  expect((await worker.fetch(request(), env())).status).toBe(409);
  expect(rows().map((r) => [r.state, r.repeats])).toEqual([["settled", 2]]);
  // A refused ID sent again (here: another service than the admin chose) is counted the same way.
  const other = { ...body, engine: "anthropic", requestId: newId() };
  for (let i = 0; i < 2; i++) {
    const response = await worker.fetch(new Request(API, { method: "POST", headers: { Origin: APP, "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.1", Authorization: `Bearer ${token}` }, body: JSON.stringify(other) }), env());
    expect(response.status).toBe(409);
  }
  expect(rows().at(-1)).toMatchObject({ state: "refused", result: "engine_changed", repeats: 1 });
  expect(dayCount()).toBe(1);
  expect(calls.deepl).toHaveLength(1);
});

test("the model list allows only priced models", () => {
  expect(ENGINES.anthropic).toMatchObject({ model: "claude-haiku-5-5", input: 100000, output: 500000, paid: true });
  expect(ENGINES.openai.model).toBe(null);
  expect(ENGINES.deepl.paid).toBe(false);
});
