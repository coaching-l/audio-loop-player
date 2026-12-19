import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import worker, { verifyAccessToken, resetKeyCacheForTests } from "../workers/auth-poc/worker.js";

// Everything outside this process is a stand-in: the Access signing keys are made here,
// and the "paid API" is a counter. No real Cloudflare, DeepL, OpenAI or Claude call.
const TEAM = "https://audio-loop-test.cloudflareaccess.com";
const TEAM_B = "https://audio-loop-other.cloudflareaccess.com";
const AUD = "a".repeat(64);
const OTHER_AUD = "b".repeat(64);
const UPSTREAM = "https://paid-api.invalid/v1/run";
const USER = "admin@example.com";

const encode = (value) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

async function makeKey(kid) {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { kid, kty: "RSA", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e } };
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
  iss: TEAM, type: "app", identity_nonce: "n", sub: "user-1", country: "JP", ...extra,
});

let accessKey, strangerKey, nextKey, teamBKey;
let holdTeamKeys = null; // when set, the first team's key fetch waits for this promise
const calls = { upstream: [], keys: 0, keyRedirectModes: [], unexpected: [] };
let keysAvailable = true;
let keysRedirect = false; // when set, the key address answers with a redirect
let publishedKeys = () => [accessKey.jwk];
const realFetch = globalThis.fetch;

// Stands in for the network the Worker reaches: Access's public keys and the paid API.
function fakeNetwork(input, init) {
  const url = typeof input === "string" ? input : input.url;
  // As in the Workers runtime, which accepts only these two (the keys were once fetched
  // with "error", which works in Node but throws on Cloudflare).
  if (init?.redirect !== undefined && !["follow", "manual"].includes(init.redirect))
    return Promise.reject(new TypeError(`Invalid redirect value: ${init.redirect}`));
  if (url === `${TEAM}/cdn-cgi/access/certs`) {
    calls.keys++;
    calls.keyRedirectModes.push(init?.redirect);
    if (keysRedirect) {
      // The redirect carries well-formed keys, so only refusing the redirect keeps them out.
      const elsewhere = "https://elsewhere.example/keys";
      if (init?.redirect !== "manual") {
        // "follow" (also the default): act as if the redirect were followed.
        calls.unexpected.push(elsewhere);
        return Promise.resolve(Response.json({ keys: publishedKeys() }));
      }
      return Promise.resolve(Response.json({ keys: publishedKeys() }, { status: 302, headers: { Location: elsewhere } }));
    }
    if (!keysAvailable) return Promise.resolve(new Response("down", { status: 500 }));
    // A short delay, so requests that arrive together really overlap.
    const answer = () => Response.json({ keys: publishedKeys() });
    if (holdTeamKeys) return holdTeamKeys.then(answer);
    return new Promise((resolve) => setTimeout(() => resolve(answer()), 20));
  }
  if (url === `${TEAM_B}/cdn-cgi/access/certs`) {
    calls.keys++;
    return Promise.resolve(Response.json({ keys: [teamBKey.jwk] }));
  }
  if (url === UPSTREAM) {
    calls.upstream.push({ headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(init.body) });
    return Promise.resolve(Response.json({ ok: true }));
  }
  // Nothing else may leave this process.
  calls.unexpected.push(url);
  return Promise.reject(new Error(`unexpected network request: ${url}`));
}

const APP = "https://tools.coaching-l.net";
const env = (extra = {}) => ({
  ENABLED: "true", TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, APP_ORIGIN: APP,
  ALLOWED_EMAILS: `${USER}, second@example.com`, UPSTREAM_URL: UPSTREAM, UPSTREAM_KEY: "test-upstream-key", ...extra,
});
const apiCall = (token, extra = {}) => new Request("https://auth-poc.example.workers.dev/api/run", {
  method: "POST",
  headers: { Origin: APP, "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra.headers },
  body: JSON.stringify(extra.body ?? { text: "hello" }),
});

test.beforeAll(async () => {
  accessKey = await makeKey("access-key-1");
  strangerKey = await makeKey("access-key-1"); // same key id, different key: a forgery
  nextKey = await makeKey("access-key-2"); // the key Access rotates to
  teamBKey = await makeKey("team-b-key"); // another team's key
  globalThis.fetch = fakeNetwork;
});
test.afterAll(() => { globalThis.fetch = realFetch; });
test.beforeEach(() => {
  calls.upstream = [];
  calls.keys = 0;
  calls.keyRedirectModes = [];
  calls.unexpected = [];
  keysAvailable = true;
  keysRedirect = false;
  publishedKeys = () => [accessKey.jwk];
  holdTeamKeys = null;
  resetKeyCacheForTests();
});
test.afterEach(() => {
  expect(calls.unexpected).toEqual([]);
});
// Moves the clock the Worker sees, to cross its waiting times without waiting.
const realNow = Date.now;
const later = (ms) => { const at = realNow() + ms; Date.now = () => at; };
test.afterEach(() => { Date.now = realNow; });

test.describe("Worker checks (Node only)", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Runs in Node; once is enough.");
  });

  test("an allowed, signed-in user reaches the paid API once, with the key added only there", async () => {
    const response = await worker.fetch(apiCall(await sign(claims(), accessKey)), env());
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(APP);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(calls.upstream).toHaveLength(1);
    expect(calls.upstream[0].body).toEqual({ text: "hello", user: "user-1" });
    expect(calls.upstream[0].headers.authorization).toBe("Bearer test-upstream-key");
  });

  test("every bad or missing sign-in is refused before the paid API is called", async () => {
    const cases = {
      "no token": [null, 401],
      "not a JWT": ["abc", 401],
      "forged signature": [await sign(claims(), strangerKey), 401],
      "expired": [await sign(claims({ exp: now() - 120 }), accessKey), 401],
      "not valid yet": [await sign(claims({ nbf: now() + 600 }), accessKey), 401],
      "issued in the future": [await sign(claims({ iat: now() + 600 }), accessKey), 401],
      "another Access application": [await sign(claims({ aud: [OTHER_AUD] }), accessKey), 401],
      "another team (issuer)": [await sign(claims({ iss: "https://evil.cloudflareaccess.com" }), accessKey), 401],
      "service token, not a user": [await sign(claims({ email: undefined, common_name: "x.access" }), accessKey), 401],
      "unsigned (alg none)": [`${encode({ alg: "none", kid: "access-key-1" })}.${encode(claims())}.`, 401],
      "HMAC algorithm": [await sign(claims(), accessKey, { alg: "HS256" }), 401],
      "unknown key id": [await sign(claims(), accessKey, { kid: "other" }), 401],
      "user not on the allowed list": [await sign(claims({ email: "someone@example.com" }), accessKey), 403],
    };
    for (const [name, [token, status]] of Object.entries(cases)) {
      const response = await worker.fetch(apiCall(token), env());
      expect(response.status, name).toBe(status);
      const text = await response.text();
      // The answer never carries the token back.
      if (token) expect(text.includes(token.split(".")[1]), name).toBe(false);
    }
    expect(calls.upstream).toHaveLength(0);
  });

  test("taking the user off the allowed list stops a still-valid token at once", async () => {
    const token = await sign(claims(), accessKey);
    expect((await worker.fetch(apiCall(token), env())).status).toBe(200);
    const response = await worker.fetch(apiCall(token), env({ ALLOWED_EMAILS: "second@example.com" }));
    expect(response.status).toBe(403);
    expect(calls.upstream).toHaveLength(1);
  });

  test("when Access's keys cannot be fetched, nothing is allowed (fail closed)", async () => {
    keysAvailable = false;
    const response = await worker.fetch(apiCall(await sign(claims(), accessKey)), env());
    expect(response.status).toBe(503);
    expect(calls.upstream).toHaveLength(0);
  });

  // On Cloudflare the sign-in always failed with "unavailable": the key fetch asked for
  // redirect "error", which Workers do not accept. The fake network now refuses it too.
  test("the keys are fetched with options Workers accept, and a redirect is not followed", async () => {
    const response = await worker.fetch(apiCall(await sign(claims(), accessKey)), env());
    expect(response.status).toBe(200);
    expect(calls.keys).toBe(1);
    expect(calls.keyRedirectModes).toEqual(["manual"]);
    resetKeyCacheForTests();
    keysRedirect = true;
    const redirected = await worker.fetch(apiCall(await sign(claims(), accessKey)), env());
    expect(redirected.status).toBe(503);
    expect(calls.keyRedirectModes).toEqual(["manual", "manual"]);
    expect(calls.unexpected).toEqual([]);
    expect(calls.upstream).toHaveLength(1);
  });

  test("time claims must be finite numbers, even in a correctly signed token", async () => {
    const raw = async (json) => {
      const head = encode({ alg: "RS256", kid: accessKey.kid, typ: "JWT" });
      const body = Buffer.from(json).toString("base64url");
      const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", accessKey.privateKey, Buffer.from(`${head}.${body}`));
      return `${head}.${body}.${Buffer.from(signature).toString("base64url")}`;
    };
    const base = claims();
    for (const [name, token] of [
      ["nbf as text", await sign(claims({ nbf: String(now() - 5) }), accessKey)],
      ["iat as an object", await sign(claims({ iat: {} }), accessKey)],
      ["exp as null", await sign(claims({ exp: null }), accessKey)],
      ["no exp", await sign(claims({ exp: undefined }), accessKey)],
      ["exp that becomes Infinity", await raw(JSON.stringify(base).replace(`"exp":${base.exp}`, '"exp":1e999'))],
    ]) {
      expect((await worker.fetch(apiCall(token), env())).status, name).toBe(401);
    }
    expect(calls.upstream).toHaveLength(0);
  });

  test("requests arriving together share one fetch of Access's keys", async () => {
    const token = await sign(claims(), accessKey);
    const answers = await Promise.all(Array.from({ length: 20 }, () => worker.fetch(apiCall(null, {
      headers: { Authorization: `Bearer ${token.replace(/\.[^.]+$/, ".AAAA")}` },
    }), env())));
    expect(answers.every((response) => response.status === 401)).toBe(true);
    expect(calls.keys).toBe(1);
    expect(calls.upstream).toHaveLength(0);
  });

  test("a failed key fetch is not retried on every request", async () => {
    keysAvailable = false;
    const token = await sign(claims(), accessKey);
    for (let i = 0; i < 10; i++) expect((await worker.fetch(apiCall(token), env())).status).toBe(503);
    expect(calls.keys).toBe(1);
    // After the waiting time, one new attempt; with the keys back, the user gets in.
    keysAvailable = true;
    later(61000);
    expect((await worker.fetch(apiCall(await sign(claims(), accessKey)), env())).status).toBe(200);
    expect(calls.keys).toBe(2);
    expect(calls.upstream).toHaveLength(1);
  });

  test("unknown key ids do not trigger a fetch each time; a rotated key is picked up", async () => {
    expect((await worker.fetch(apiCall(await sign(claims(), accessKey)), env())).status).toBe(200);
    expect(calls.keys).toBe(1);
    // Access rotates to a new key. Within the waiting time, tokens signed with it are not
    // yet known (401) and cause no fetch; afterwards the keys are fetched once again.
    publishedKeys = () => [nextKey.jwk, accessKey.jwk];
    const rotated = await sign(claims(), nextKey);
    for (let i = 0; i < 5; i++) expect((await worker.fetch(apiCall(rotated), env())).status).toBe(401);
    expect(calls.keys).toBe(1);
    later(61000);
    expect((await worker.fetch(apiCall(rotated), env())).status).toBe(200);
    expect(calls.keys).toBe(2);
    expect(calls.upstream).toHaveLength(2);
  });

  test("a slow key fetch for the old team cannot fill the new team's keys", async () => {
    // The settings change while the first team's key fetch is still running (Cloudflare
    // may keep the same isolate when only settings change).
    let release;
    holdTeamKeys = new Promise((resolve) => { release = resolve; });
    const teamB = env({ TEAM_DOMAIN: TEAM_B });
    const oldTeam = worker.fetch(apiCall(await sign(claims(), accessKey)), env());
    await new Promise((resolve) => setTimeout(resolve, 10)); // the old fetch has started
    const forTeamB = (key, extra = {}) => sign(claims({ iss: TEAM_B, ...extra }), key);
    expect((await worker.fetch(apiCall(await forTeamB(teamBKey)), teamB)).status).toBe(200);
    release();
    expect((await oldTeam).status).toBe(200);
    // Team B still accepts its own token, and still refuses one signed with the old
    // team's key that claims to come from team B.
    expect((await worker.fetch(apiCall(await forTeamB(teamBKey)), teamB)).status).toBe(200);
    expect((await worker.fetch(apiCall(await forTeamB(accessKey)), teamB)).status).toBe(401);
    expect(calls.upstream).toHaveLength(3);
  });

  test("missing or unsafe settings disable the API instead of opening it", async () => {
    const token = await sign(claims(), accessKey);
    for (const extra of [
      { ENABLED: "false" }, { TEAM_DOMAIN: "" }, { TEAM_DOMAIN: "https://evil.example.com" },
      { ACCESS_AUD: "" }, { ALLOWED_EMAILS: "" }, { APP_ORIGIN: "*" },
    ]) {
      const response = await worker.fetch(apiCall(token), env(extra));
      expect(response.status, JSON.stringify(extra)).toBe(503);
    }
    expect(calls.upstream).toHaveLength(0);
  });

  test("calls from another site, other methods and bad bodies never reach the paid API", async () => {
    const token = await sign(claims(), accessKey);
    expect((await worker.fetch(apiCall(token, { headers: { Origin: "https://evil.example" } }), env())).status).toBe(403);
    const noOrigin = apiCall(token);
    const headers = new Headers(noOrigin.headers);
    headers.delete("Origin");
    expect((await worker.fetch(new Request(noOrigin, { headers }), env())).status).toBe(403);
    expect((await worker.fetch(new Request("https://w.example/api/run", { headers: { Origin: APP, Authorization: `Bearer ${token}` } }), env())).status).toBe(405);
    expect((await worker.fetch(apiCall(token, { body: { text: "x".repeat(5000) } }), env())).status).toBe(413);
    expect((await worker.fetch(apiCall(token, { body: { text: "" } }), env())).status).toBe(400);
    const preflight = await worker.fetch(new Request("https://w.example/api/run", {
      method: "OPTIONS", headers: { Origin: APP, "Access-Control-Request-Method": "POST" },
    }), env());
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe("Authorization, Content-Type");
    expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(calls.upstream).toHaveLength(0);
  });

  test("the sign-in hand-off gives the token only for a verified user, never in a URL", async () => {
    const state = "s".repeat(32);
    const handoff = (token, query = `?state=${state}`) => worker.fetch(new Request(
      `https://w.example/auth/handoff${query}`,
      { headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} },
    ), env());
    const token = await sign(claims(), accessKey);
    const page = await handoff(token);
    expect(page.status).toBe(200);
    expect(page.headers.get("Location")).toBeNull();
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    const html = await page.text();
    expect(html).toContain(`postMessage(data, "${APP}")`);
    expect(html).not.toContain('"*"');
    // A forged header (as if Access were switched off), a bad state, or no sign-in: no token.
    for (const [bad, query, status] of [
      [await sign(claims(), strangerKey), undefined, 401],
      [null, undefined, 401],
      [await sign(claims({ email: "someone@example.com" }), accessKey), undefined, 403],
      [token, "?state=short", 400],
      [token, "", 400],
    ]) {
      const response = await handoff(bad, query);
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain(token.split(".")[1]);
    }
    expect(calls.upstream).toHaveLength(0);
  });

  test("a closing \"</script>\" in a claim cannot break out of the hand-off page", async () => {
    const token = await sign(claims({ country: "</script><script>alert(1)</script>" }), accessKey);
    const html = await (await worker.fetch(new Request(`https://w.example/auth/handoff?state=${"s".repeat(32)}`, {
      headers: { "Cf-Access-Jwt-Assertion": token },
    }), env())).text();
    // The token is base64url, so no claim text appears in the page at all.
    expect(html).not.toContain("alert(1)");
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });

  test("verification reports a reason, with no identity, for each failure", async () => {
    const config = { team: TEAM, aud: AUD, users: [USER] };
    expect(await verifyAccessToken(await sign(claims({ aud: AUD }), accessKey), config)).toMatchObject({ email: USER, sub: "user-1" });
    const refused = await verifyAccessToken(await sign(claims({ email: "x@example.com" }), accessKey), config);
    expect(refused).toEqual({ error: "not_allowed" });
  });
});

// The test page (auth-test/ on the app's site) used to try the sign-in on a phone.
test.describe("test page files (Node only)", () => {
  test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Node only: once is enough"));

  test("the page talks only to the verification Worker, named the same in the code and the policy", async () => {
    const code = await readFile("auth-test/page.js", "utf8");
    const origin = code.match(/^export const API_ORIGIN = "([^"]+)";$/m)[1];
    // A plain https origin, written the way browsers report it (no path, port or slash).
    expect(new URL(origin).origin).toBe(origin);
    expect(origin).toMatch(/^https:\/\/coaching-l-auth-poc\.[a-z0-9-]+\.workers\.dev$/);
    const html = await readFile("auth-test/index.html", "utf8");
    const policy = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="(default-src[^"]+)"/)[1];
    expect(policy).toBe(`default-src 'none'; script-src 'self'; style-src 'self'; connect-src ${origin}; base-uri 'none'; form-action 'none'`);
    // It uses the same browser-side code as the tests above, not a copy.
    expect(code).toContain('import { createAuthClient } from "../workers/auth-poc/client.js";');
    // Not part of the app: not in the offline cache, not linked from the app's page.
    expect(await readFile("sw.js", "utf8")).not.toContain("auth-test");
    expect(await readFile("index.html", "utf8")).not.toContain("auth-test");
  });
});

test.describe("API without an upstream (Node only)", () => {
  test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Node only: once is enough"));
  test("a verified user is told the upstream is not set; others are refused as before", async () => {
    const settings = env({ UPSTREAM_URL: "" });
    const ok = await worker.fetch(apiCall(await sign(claims(), accessKey)), settings);
    expect(ok.status).toBe(503);
    expect(await ok.json()).toEqual({ error: "no_upstream" });
    const anonymous = await worker.fetch(apiCall(""), settings);
    expect([anonymous.status, await anonymous.json()]).toEqual([401, { error: "unauthenticated" }]);
    const stranger = await worker.fetch(apiCall(await sign(claims({ email: "x@example.com" }), accessKey)), settings);
    expect([stranger.status, await stranger.json()]).toEqual([403, { error: "not_allowed" }]);
    expect(calls.upstream).toHaveLength(0);
  });
});

// The browser part: the app page and the Worker on two origins, as on the real site.
test.describe("sign-in window and API call in a browser", () => {
  let app, api, appOrigin, apiOrigin, lastState;
  let accessUser = USER; // who Access says is signed in (null: nobody)
  let blocked = [];
  let seen = []; // requests to anywhere else, noticed without changing any request
  let redirects = []; // redirects answered by the app or the Worker (they never redirect)
  let outside, outsideOrigin, outsideHits = 0; // a local server the browser must not reach
  let apiSettings = {}; // per test: settings the stand-in Worker runs with
  let apiMethods = []; // methods of the /api/ requests that reached the Worker
  let apiOverride = null; // when set, the API answers this instead: { status, html? | error? }
  let apiDelay = 0; // milliseconds before the API answers a call
  let apiPosts = []; // status of each API call answered, in order
  const REAL_API = "https://coaching-l-auth-poc.hitch1126.workers.dev";

  test.beforeAll(async () => {
    const clientCode = await readFile("workers/auth-poc/client.js");
    app = createServer(async (req, res) => {
      // The test page as published, pointed at the stand-in Worker instead of the real one.
      // Served under the same path as on GitHub Pages, so a link that only works at the
      // site's root would fail here too.
      const files = ["auth-test/index.html", "auth-test/page.js", "auth-test/page.css", "workers/auth-poc/client.js"];
      const published = Object.fromEntries(files.map((file) => [`/audio-loop-player/${file.replace(/index\.html$/, "")}`, file]));
      if (published[req.url]) {
        const text = (await readFile(published[req.url], "utf8")).split(REAL_API).join(apiOrigin);
        const type = req.url.endsWith(".js") ? "text/javascript" : req.url.endsWith(".css") ? "text/css" : "text/html";
        return res.writeHead(200, { "Content-Type": `${type}; charset=utf-8` }).end(text);
      }
      if (req.url === "/client.js") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(clientCode);
      res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><button id="in">ログイン</button>
<script type="module">
import { createAuthClient } from "/client.js";
window.auth = createAuthClient({ apiOrigin: ${JSON.stringify("API_ORIGIN")}, timeout: 3000 });
document.getElementById("in").onclick = () => { window.result = window.auth.signIn().then(() => "ok", (e) => e.message); };
</script>`.replace('"API_ORIGIN"', () => JSON.stringify(apiOrigin)));
    });
    api = createServer(async (req, res) => {
      const apiPost = req.method === "POST" && req.url.startsWith("/api/");
      if (apiPost && apiDelay) await new Promise((resolve) => setTimeout(resolve, apiDelay));
      // Answers that are not the Worker's own (a page of HTML, a late 401).
      if (apiPost && apiOverride) {
        apiPosts.push(apiOverride.status);
        const headers = { "Content-Type": apiOverride.html ? "text/html" : "application/json", "Access-Control-Allow-Origin": appOrigin };
        return res.writeHead(apiOverride.status, headers).end(apiOverride.html ?? JSON.stringify({ error: apiOverride.error }));
      }
      // Plays Cloudflare's part: Access in front of /auth/* only, adding its signed token.
      // Its login page is a local stand-in, so the browser never leaves this machine.
      if (req.url.startsWith("/mock-login")) return res.writeHead(200, { "Content-Type": "text/html" }).end("<p>Access login (stand-in)</p>");
      // Only for the check that the blocking also stops redirects.
      if (req.url === "/redirect-out") return res.writeHead(302, { Location: `${outsideOrigin}/` }).end();
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
      headers.delete("cf-access-jwt-assertion");
      if (req.url.startsWith("/auth/")) {
        lastState = new URL(req.url, apiOrigin).searchParams.get("state");
        // Not signed in: Access would redirect to its login page; the stand-in shows it
        // directly, so the browser follows no redirect here.
        if (!accessUser) return res.writeHead(200, { "Content-Type": "text/html" }).end("<p>Access login (stand-in)</p>");
        headers.set("cf-access-jwt-assertion", await sign(claims({ email: accessUser }), accessKey));
      }
      if (req.url.startsWith("/api/")) apiMethods.push(req.method);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await worker.fetch(new Request(apiOrigin + req.url, {
        method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
      }), env({ APP_ORIGIN: appOrigin, ...apiSettings }));
      if (apiPost) apiPosts.push(response.status);
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
    outside = createServer((req, res) => { outsideHits++; res.end("reached"); });
    await new Promise((resolve) => outside.listen(0, "127.0.0.1", resolve));
    outsideOrigin = `http://127.0.0.1:${outside.address().port}`;
    appOrigin = `http://127.0.0.1:${app.address().port}`;
    apiOrigin = `http://127.0.0.1:${api.address().port}`;
  });
  test.afterAll(async () => {
    await new Promise((resolve) => app.close(resolve));
    await new Promise((resolve) => api.close(resolve));
    await new Promise((resolve) => outside.close(resolve));
  });
  // The browser may only reach the two local servers. Every request passes through here,
  // and no redirect is followed behind its back: the test servers do not redirect (except
  // the one check below), so any redirect is stopped and recorded. (Handing a redirect back
  // to the browser is not possible in WebKit: "Cannot fulfill with redirect status".)
  test.beforeEach(async ({ context }) => {
    // Watching, apart from the blocking: it changes no request, so it also covers the
    // CORS test (which turns the blocking off) and requests sent on as they are.
    seen = [];
    redirects = [];
    const local = (url) => [appOrigin, apiOrigin].includes(new URL(url).origin);
    context.on("request", (request) => {
      if (!local(request.url())) seen.push(request.url());
    });
    context.on("response", (response) => {
      // No exception, not even for the redirect check below: that redirect is stopped
      // before the browser receives it, so it never shows up here.
      if (response.status() >= 300 && response.status() < 400) redirects.push(response.url());
    });
    blocked = [];
    outsideHits = 0;
    apiSettings = {};
    apiMethods = [];
    apiOverride = null;
    apiDelay = 0;
    apiPosts = [];
    const allowed = (url) => [appOrigin, apiOrigin].includes(new URL(url).origin);
    await context.route("**/*", async (route) => {
      const url = route.request().url();
      if (!allowed(url)) {
        blocked.push(url);
        return route.abort();
      }
      // The app's pages and the API calls go to the network as they are, so the browser
      // itself applies CORS and its other checks (answering them here would skip the
      // preflight, and a page answered here counts as coming from outside this machine).
      // Neither the app server nor the Worker's /api/ ever answers with a redirect.
      const { origin, pathname } = new URL(url);
      if (origin === appOrigin || (origin === apiOrigin && pathname.startsWith("/api/")))
        return route.continue();
      const response = await route.fetch({ maxRedirects: 0 });
      const location = response.headers().location;
      if (location) {
        blocked.push(new URL(location, url).href);
        return route.abort();
      }
      return route.fulfill({ response });
    });
  });
  test.afterEach(() => {
    expect(blocked).toEqual([]);
    expect(seen).toEqual([]);
    expect(redirects).toEqual([]);
    expect(outsideHits).toBe(0);
  });

  test("the browser's own CORS checks let the app read API answers, and only from the app's origin", async ({ page, context }) => {
    // With any routing in place, Playwright answers the preflight itself, so the browser's
    // CORS check is not really exercised. This test therefore runs without the blocking;
    // the page only talks to the two local servers (the outside server is still counted).
    await context.unrouteAll({ behavior: "ignoreErrors" });
    const call = (path) => page.evaluate(([api, path]) => fetch(`${api}${path}`, {
      method: "POST",
      credentials: "omit",
      headers: { Authorization: "Bearer not.a.token", "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    }).then((r) => r.status, (e) => e.name), [apiOrigin, path]);
    await page.goto(appOrigin);
    // Allowed origin: the browser sends the preflight, then the call, and may read the answer.
    expect(await call("/api/run")).toBe(401);
    expect(apiMethods).toEqual(["OPTIONS", "POST"]);
    // The Worker set up for another site: the preflight is refused, so the browser stops
    // and never sends the call itself. (Another path: the browser keeps the first
    // preflight's answer for a while, per URL.)
    apiSettings = { APP_ORIGIN: "https://another-site.example" };
    apiMethods = [];
    expect(await call("/api/other")).toBe("TypeError");
    expect(apiMethods).toEqual(["OPTIONS"]);
    // Where the browser kept the earlier preflight answer, the call is sent, but the Worker
    // refuses it and the browser does not let the page read the answer. (A browser that
    // asks again gets the preflight refused instead.) Either way, nothing upstream.
    apiMethods = [];
    expect(await call("/api/run")).toBe("TypeError");
    expect([["POST"], ["OPTIONS"]]).toContainEqual(apiMethods);
    expect(calls.upstream).toHaveLength(0);
  });

  test("the blocking also stops a redirect from an allowed server to another one", async ({ page }) => {
    // The control: without the blocking, this redirect reaches the outside server.
    await page.goto(`${apiOrigin}/redirect-out`).catch(() => {});
    expect(outsideHits).toBe(0);
    expect(blocked).toEqual([`${outsideOrigin}/`]);
    blocked = [];
  });

  // A sign-in left waiting on Access's login page, with what a real answer would carry.
  async function waitingSignIn(page) {
    accessUser = null;
    await page.goto(appOrigin);
    const [popup] = await Promise.all([page.waitForEvent("popup", { timeout: 10000 }), page.locator("#in").click()]);
    await expect(popup.locator("body")).toContainText("stand-in");
    expect(new URL(popup.url()).pathname).toBe("/auth/handoff");
    const answer = { type: "audio-loop-auth", state: lastState, token: "a.b.c", exp: 9e9 };
    return { popup, answer };
  }
  const post = (from, message, to = "opener") =>
    from.evaluate(([message, to]) => window[to].postMessage(message, "*"), [message, to]);

  test("signing in through the window lets the app call the API; nothing is stored", async ({ page }, testInfo) => {
    accessUser = USER;
    await page.goto(appOrigin);
    expect(await page.evaluate(() => window.auth.call("/api/run", { text: "hi" }).catch((e) => e.message))).toBe("sign_in_required");
    expect(calls.upstream).toHaveLength(0);
    const [popup] = await Promise.all([page.waitForEvent("popup", { timeout: 10000 }), page.locator("#in").click()]);
    expect(await page.evaluate(() => window.result)).toBe("ok");
    // Whether the window closes itself differs by browser (the iPhone setting in Linux
    // WebKit did not report it); the token hand-off above is what matters. Record it only.
    const closed = await popup.waitForEvent("close", { timeout: 5000 }).then(() => true, () => popup.isClosed());
    testInfo.annotations.push({ type: "sign-in window closed itself", description: String(closed) });
    expect(await page.evaluate(() => window.auth.signedIn())).toBe(true);
    const status = await page.evaluate(() => window.auth.call("/api/run", { text: "hi" }).then((r) => r.status));
    expect(status).toBe(200);
    expect(calls.upstream).toHaveLength(1);
    // The token is not left in the page's storage or URL.
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie, location.search])).toEqual([0, 0, "", ""]);
    await page.evaluate(() => window.auth.signOut());
    expect(await page.evaluate(() => window.auth.call("/api/run", { text: "hi" }).catch((e) => e.message))).toBe("sign_in_required");
    expect(calls.upstream).toHaveLength(1);
  });

  test("a user Access lets in but who is not on the list gets no token and no API call", async ({ page }) => {
    accessUser = "someone@example.com";
    await page.goto(appOrigin);
    const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator("#in").click()]);
    await expect(popup.locator("body")).toContainText("not_allowed");
    expect(await page.evaluate(() => window.result)).toBe("timeout");
    expect(await page.evaluate(() => window.auth.signedIn())).toBe(false);
    expect(calls.upstream).toHaveLength(0);
  });

  test("the answer is accepted from the sign-in window, at the API's origin, for this attempt", async ({ page }) => {
    // The control case: the stand-in setup can succeed, so the cases below fail for their
    // one wrong detail only.
    const { popup, answer } = await waitingSignIn(page);
    await post(popup, answer);
    expect(await page.evaluate(() => window.result)).toBe("ok");
    expect(await page.evaluate(() => window.auth.signedIn())).toBe(true);
  });

  test("an answer with one wrong detail is ignored: origin, window or attempt", async ({ page }) => {
    // Right window and attempt, but from another origin (the window was sent elsewhere).
    let { popup, answer } = await waitingSignIn(page);
    await popup.goto(`${appOrigin}/elsewhere`);
    await post(popup, answer);
    expect(await page.evaluate(() => window.result)).toBe("timeout");
    // (The sign-in window has a name, so a new attempt would reuse it: close it first.)
    await popup.close();
    // Right origin and attempt, but another window (a frame of the API's origin).
    ({ popup, answer } = await waitingSignIn(page));
    await page.evaluate((src) => new Promise((resolve) => {
      const frame = Object.assign(document.createElement("iframe"), { src, onload: resolve });
      document.body.append(frame);
    }), `${apiOrigin}/mock-login`);
    await post(page.frames().find((frame) => frame.url().includes("/mock-login")), answer, "parent");
    expect(await page.evaluate(() => window.result)).toBe("timeout");
    await popup.close();
    // Right origin and window, but for another attempt.
    ({ popup, answer } = await waitingSignIn(page));
    await post(popup, { ...answer, state: "y".repeat(32) });
    expect(await page.evaluate(() => window.result)).toBe("timeout");
    expect(await page.evaluate(() => window.auth.signedIn())).toBe(false);
    expect(calls.upstream).toHaveLength(0);
  });

  test("signing out while a sign-in waits makes its late answer count for nothing", async ({ page }) => {
    const { popup, answer } = await waitingSignIn(page);
    await page.evaluate(() => window.auth.signOut());
    await post(popup, answer);
    expect(await page.evaluate(() => window.result)).toBe("signed_out");
    expect(await page.evaluate(() => window.auth.signedIn())).toBe(false);
    expect(await page.evaluate(() => window.auth.call("/api/run", { text: "hi" }).catch((e) => e.message))).toBe("sign_in_required");
    expect(calls.upstream).toHaveLength(0);
  });

  test("the test page signs in through the window and reports each API answer in Japanese", async ({ page }) => {
    accessUser = USER;
    // A Content-Security-Policy that blocked the page's own files would show here. The only
    // error allowed is the browser's log of the one expected 503 answer.
    const problems = [];
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const expected = message.text().includes("status of 503") && message.location().url === `${apiOrigin}/api/check`;
      if (!expected) problems.push(message.text());
    });
    page.on("pageerror", (error) => problems.push(error.message));
    const leftovers = () => page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie, location.search, location.hash]);
    await page.goto(`${appOrigin}/audio-loop-player/auth-test/`);
    expect(await page.locator("#result").evaluate((el) => getComputedStyle(el).borderRadius)).not.toBe("0px");
    await expect(page.locator("#state")).toHaveText("ログインしていません");
    await page.locator("#call").click();
    await expect(page.locator("#result")).toHaveText("先にログインしてください。");
    await Promise.all([page.waitForEvent("popup", { timeout: 10000 }), page.locator("#in").click()]);
    await expect(page.locator("#result")).toHaveText("ログインしました。小窓から、このページに戻れました。");
    await expect(page.locator("#state")).toHaveText("ログイン中");
    await page.locator("#call").click();
    await expect(page.locator("#result")).toContainText("上流（翻訳APIの代わり）の呼び出しも成功");
    expect(calls.upstream).toHaveLength(1);
    apiSettings = { UPSTREAM_URL: "" };
    await page.locator("#call").click();
    await expect(page.locator("#result")).toContainText("上流（翻訳API）は未設定のため");
    // A 200 that is not the Worker's answer is not taken for success.
    apiOverride = { status: 200, html: "<p>hello</p>" };
    await page.locator("#call").click();
    await expect(page.locator("#result")).toHaveText("想定外の応答です（200 ）。");
    expect(calls.upstream).toHaveLength(1);
    // Signed in, the token is still only in memory.
    expect(await leftovers()).toEqual([0, 0, "", "", ""]);
    await page.locator("#out").click();
    await expect(page.locator("#state")).toHaveText("ログインしていません");
    await page.locator("#call").click();
    await expect(page.locator("#result")).toHaveText("先にログインしてください。");
    expect(await leftovers()).toEqual([0, 0, "", "", ""]);
    // Each press called the API once: success, no upstream, the HTML page.
    expect(apiPosts).toEqual([200, 503, 200]);
    expect(problems).toEqual([]);
    // The page's policy is in force: a request to anywhere else is refused by the browser
    // before it is sent (last, as the browser logs the refusal) (so the test's own blocking never sees it).
    expect(await page.evaluate(async (url) => {
      let refused = 0;
      document.addEventListener("securitypolicyviolation", () => refused++);
      await fetch(url).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 200));
      return refused;
    }, outsideOrigin)).toBe(1);
  });

  test("on the test page, a late answer does not overwrite a sign-out", async ({ page }) => {
    accessUser = USER;
    apiSettings = { UPSTREAM_URL: "" };
    await page.goto(`${appOrigin}/audio-loop-player/auth-test/`);
    await Promise.all([page.waitForEvent("popup", { timeout: 10000 }), page.locator("#in").click()]);
    await expect(page.locator("#state")).toHaveText("ログイン中");
    apiDelay = 800;
    await page.locator("#call").click();
    await page.locator("#out").click();
    await expect.poll(() => apiPosts).toEqual([503]);
    await page.waitForTimeout(300);
    await expect(page.locator("#result")).toHaveText("ログアウトしました（このページが覚えていたログインを消しました）。");
    await expect(page.locator("#state")).toHaveText("ログインしていません");
  });

  test("a late 401 for an earlier sign-in does not end a newer one", async ({ page }) => {
    accessUser = USER;
    await page.goto(appOrigin);
    await Promise.all([page.waitForEvent("popup", { timeout: 10000 }), page.locator("#in").click()]);
    expect(await page.evaluate(() => window.result)).toBe("ok");
    apiOverride = { status: 401, error: "unauthenticated" };
    apiDelay = 1500;
    await page.evaluate(() => { window.pending = window.auth.call("/api/run", { text: "hi" }).then((r) => r.status); });
    // Signed out and in again while that call is still waiting. (The sign-in window may
    // still be open from the first time and is then reused, so no new popup is awaited.)
    await page.evaluate(() => window.auth.signOut());
    await page.locator("#in").click();
    expect(await page.evaluate(() => window.result)).toBe("ok");
    expect(await page.evaluate(() => window.pending)).toBe(401);
    expect(await page.evaluate(() => window.auth.signedIn())).toBe(true);
  });

  test("on the test page, an expired sign-in shows as signed out", async ({ page }) => {
    accessUser = USER;
    await page.goto(`${appOrigin}/audio-loop-player/auth-test/`);
    await Promise.all([page.waitForEvent("popup", { timeout: 10000 }), page.locator("#in").click()]);
    await expect(page.locator("#state")).toHaveText("ログイン中");
    // Two hours later: past the token's expiry (10 minutes in these tests).
    await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 2 * 3600 * 1000; });
    await page.locator("#call").click();
    await expect(page.locator("#result")).toHaveText("先にログインしてください。");
    await expect(page.locator("#state")).toHaveText("ログインしていません");
    expect(calls.upstream).toHaveLength(0);
  });
});
