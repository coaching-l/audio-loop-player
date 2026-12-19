import { test, expect } from "@playwright/test";
import worker, { verifyAccessToken, resetKeyCacheForTests } from "../workers/translation/worker.js";
import { contextKey, sentenceContext } from "../context-translation.js";

// The production translation Worker, run in Node. Everything outside is a stand-in: the
// Access signing keys are made here and DeepL is a counter. No real Cloudflare or DeepL.
test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Runs in Node; once is enough."));

const TEAM = "https://audio-loop-test.cloudflareaccess.com";
const AUD = "a".repeat(64);
const APP = "https://tools.coaching-l.net";
const USER = "client@example.com";
const DEEPL = "https://api-free.deepl.com/v2/translate";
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
const calls = { deepl: [], keys: 0, unexpected: [], keyRedirects: [] };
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
  calls.unexpected.push(url);
  return Promise.reject(new Error(`unexpected request: ${url}`));
}

test.beforeAll(async () => {
  accessKey = await makeKey("key-1");
  strangerKey = await makeKey("key-1"); // same key id, different key: a forgery
});
test.beforeEach(() => {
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
  TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, BLOCKED_EMAILS: "", ...extra,
});
const body = { source: "How does that sit with you?", language: "en", domain: "coaching", before: "A new possibility.", after: "" };
const translate = (token, data = body, headers = {}) => new Request("https://translation.example.workers.dev/translate", {
  method: "POST",
  headers: {
    Origin: APP, "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.1",
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }), ...headers,
  },
  body: JSON.stringify(data),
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
    { TEAM_DOMAIN: "https://evil.example.com" }, { TEAM_DOMAIN: `${TEAM}/` }, { ENABLED: "false" }, { DEEPL_API_KEY: "" }])
    expect((await worker.fetch(translate(token), env(extra))).status, JSON.stringify(extra)).toBe(503);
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
  const preflight = await worker.fetch(new Request("https://translation.example.workers.dev/translate", {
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
  for (const variant of [{ ...c, before: "changed" }, { ...c, after: "changed" }, { ...c, domain: "general" }])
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
  const broken = new Request("https://translation.example.workers.dev/translate", {
    method: "POST",
    headers: { Origin: APP, "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.1", Authorization: `Bearer ${token}` },
    body: new ReadableStream({ pull(controller) { controller.error(new Error("internal detail")); } }),
    duplex: "half",
  });
  const cut = await worker.fetch(broken, env());
  expect([cut.status, await cut.json()]).toEqual([400, {}]);
  expect(calls.deepl).toHaveLength(0);
});
