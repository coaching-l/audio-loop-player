// Server only. The DeepL key is a Worker secret, never sent to the browser or logged.
//
// Sign-in (Cloudflare Access, email one-time PIN). The app (https://tools.coaching-l.net)
// and this Worker are different sites, so Access's cookie cannot be used here (Safari
// blocks it as a third-party cookie). Instead:
//   1. /auth/handoff is protected by an Access application (that path only). Access signs
//      the user in and adds its signed token (JWT) as the Cf-Access-Jwt-Assertion header.
//   2. This Worker verifies the token and gives it to the app window that opened the
//      sign-in window (postMessage to ALLOWED_ORIGIN only; never in a URL).
//   3. The app sends it as "Authorization: Bearer ..." to /translate, and every request is
//      verified here: Access signature, issuer, audience, expiry, a user (not a service
//      token), and not on BLOCKED_EMAILS. Who may sign in is set in Access's policy only.
// No token of our own is made. Nothing reaches DeepL until every check passes; any doubt
// (settings, keys) refuses. Tried first in workers/auth-poc/ and on an iPhone (VALIDATION).
const PROVIDER = "deepl-context-v1";

const TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
const STATE = /^[A-Za-z0-9_-]{22,64}$/;
const LEEWAY = 30; // seconds of clock difference accepted for exp / nbf / iat
const KEYS_TTL = 10 * 60 * 1000;
// Fetching the keys again (after a failure, or for an unknown key id) waits at least this
// long, so requests cannot make the Worker fetch them over and over.
const KEYS_RETRY = 60 * 1000;
const KEYS_TIMEOUT = 5000;
const MAX_TOKEN = 8192;

// Public keys, per isolate and per key address (team). Never a token or an identity. One
// fetch at a time per address; a failed fetch counts as an attempt too. A fetch writes only
// into the entry it started for.
const keyCaches = new Map();
const MAX_TEAMS = 4;

export function resetKeyCacheForTests() {
  keyCaches.clear();
}

function keyEntry(url) {
  let entry = keyCaches.get(url);
  if (!entry) {
    if (keyCaches.size >= MAX_TEAMS) keyCaches.delete(keyCaches.keys().next().value);
    entry = { keys: null, fetched: 0, attempted: 0, pending: null };
    keyCaches.set(url, entry);
  }
  return entry;
}

// Sign-in settings, or null when any is missing or invalid (then nothing is translated).
function accessSettings(env) {
  const team = String(env.TEAM_DOMAIN || "");
  const aud = String(env.ACCESS_AUD || "");
  const blocked = String(env.BLOCKED_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  if (!TEAM_DOMAIN.test(team) || !/^[0-9a-f]{64}$/.test(aud)) return null;
  return { team, aud, blocked };
}

const base64url = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const json = (bytes) => JSON.parse(new TextDecoder().decode(bytes));

function loadKeys(entry, url) {
  entry.attempted = Date.now();
  const run = (async () => {
    try {
      const response = await fetch(url, {
        // Workers accept only "follow" and "manual". "manual" does not follow; a redirect
        // is not "ok", so it counts as a failed fetch.
        redirect: "manual",
        signal: AbortSignal.timeout(KEYS_TIMEOUT),
        cf: { cacheTtl: 300 },
      });
      const body = response.ok ? await response.json() : null;
      if (!Array.isArray(body?.keys)) throw new Error("keys_unavailable");
      // Only keys that import as RSA public keys are kept. None usable is a failed fetch
      // (503, tried again after KEYS_RETRY), never a cached empty or broken key list.
      const keys = [];
      for (const k of body.keys.slice(0, 20)) {
        if (k?.kty !== "RSA" || typeof k.kid !== "string" || typeof k.n !== "string" || typeof k.e !== "string") continue;
        try {
          const key = await crypto.subtle.importKey(
            "jwk",
            { kty: "RSA", n: k.n, e: k.e, alg: "RS256", ext: true },
            { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            false,
            ["verify"],
          );
          // The key's real size, not the text's length (leading zeros make it shorter).
          if (!(key.algorithm.modulusLength >= 2048)) continue; // not a key Access would use
          keys.push({ kid: k.kid, key });
        } catch {
          // Not a usable key: skipped.
        }
      }
      if (!keys.length) throw new Error("keys_unavailable");
      entry.keys = keys;
      entry.fetched = Date.now();
    } catch {
      throw new Error("keys_unavailable");
    }
  })();
  entry.pending = run;
  run.catch(() => {}).finally(() => {
    if (entry.pending === run) entry.pending = null;
  });
  return run;
}

async function publicKey(config, kid) {
  const url = `${config.team}/cdn-cgi/access/certs`;
  const entry = keyEntry(url);
  const fresh = () => !!entry.keys && Date.now() - entry.fetched <= KEYS_TTL;
  const find = () => (fresh() ? entry.keys.find((k) => k.kid === kid) : undefined);
  let key = find();
  if (!key) {
    if (entry.pending) await entry.pending;
    else if (Date.now() - entry.attempted >= KEYS_RETRY) await loadKeys(entry, url);
    // Tried too recently: with no usable keys, refuse (503) rather than fetch again.
    else if (!fresh()) throw new Error("keys_unavailable");
    key = find();
  }
  return key ? key.key : null;
}

// Returns { email, sub, exp } for a valid Access application token, or a reason it is not.
// Throws only when the keys cannot be fetched (the caller answers 503, never "allowed").
export async function verifyAccessToken(token, config, now = Date.now() / 1000) {
  if (typeof token !== "string" || token.length > MAX_TOKEN) return { error: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
    return { error: "malformed" };
  let header, claims;
  try {
    header = json(base64url(parts[0]));
    claims = json(base64url(parts[1]));
  } catch {
    return { error: "malformed" };
  }
  if (header?.alg !== "RS256" || typeof header.kid !== "string") return { error: "algorithm" };
  const key = await publicKey(config, header.kid);
  if (!key) return { error: "unknown_key" };
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  let valid = false;
  try {
    valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64url(parts[2]), signed);
  } catch {
    valid = false;
  }
  if (!valid) return { error: "signature" };
  if (claims?.iss !== config.team) return { error: "issuer" };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(config.aud)) return { error: "audience" };
  const time = (value) => typeof value === "number" && Number.isFinite(value);
  if (!time(claims.exp) || ("nbf" in claims && !time(claims.nbf)) ||
    ("iat" in claims && !time(claims.iat))) return { error: "claims" };
  if (claims.exp + LEEWAY < now) return { error: "expired" };
  if ("nbf" in claims && claims.nbf - LEEWAY > now) return { error: "not_yet" };
  if ("iat" in claims && claims.iat - LEEWAY > now) return { error: "not_yet" };
  // A user's application token. Service tokens (common_name, no email) are not users.
  if (claims.type !== "app" || typeof claims.email !== "string" || !claims.email ||
    typeof claims.sub !== "string" || !claims.sub) return { error: "not_a_user" };
  const email = claims.email.toLowerCase();
  // Access's policy decides who may sign in; this list stops someone at once (for the
  // next request after the setting is saved), without waiting for their session to end.
  if (config.blocked.includes(email)) return { error: "not_allowed" };
  return { email, sub: claims.sub, exp: claims.exp };
}

const safeHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

// The sign-in window's page: hands the app either the token or, for a refused user, only
// the refusal (no token), and closes. The message is in Japanese for whoever sees it.
function handoffPage(app, message, nonce, status) {
  // JSON inside a script: escape "<" so the page cannot be closed early.
  const data = JSON.stringify(message).replace(/</g, "\\u003c");
  const text = message.error
    ? "このメールアドレスでは翻訳を利用できません。管理者にお問い合わせください。"
    : "ログインしました。このウィンドウを閉じています…";
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>ログイン</title><p id="m">${text}</p>
<script nonce="${nonce}">
const data = ${data};
if (window.opener) { window.opener.postMessage(data, ${JSON.stringify(app)}); window.close(); }
else if (!data.error) document.getElementById("m").textContent = "元の画面に戻れませんでした。このウィンドウを閉じて、アプリからもう一度ログインしてください。";
</script>`;
  return new Response(body, {
    status,
    headers: {
      ...safeHeaders,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "X-Frame-Options": "DENY",
    },
  });
}

// The sign-in window's last stop. Access guards this path; the token is verified anyway,
// so a forged header fails the signature check if Access were missing or misconfigured.
async function handoff(request, env) {
  const fail = (status, error) => Response.json({ error }, { status, headers: safeHeaders });
  const config = accessSettings(env);
  const app = String(env.ALLOWED_ORIGIN || "");
  if (env.ENABLED !== "true" || !config || !/^https:\/\/[a-z0-9.-]+$/.test(app)) return fail(503, "disabled");
  const state = new URL(request.url).searchParams.get("state") || "";
  if (!STATE.test(state)) return fail(400, "state");
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  const result = await verifyAccessToken(token, config);
  const nonce = crypto.randomUUID().replace(/-/g, "");
  // Signed in through Access but on BLOCKED_EMAILS: tell the user and the app (no token).
  if (result.error === "not_allowed")
    return handoffPage(app, { type: "audio-loop-auth", state, error: "not_allowed" }, nonce, 403);
  if (result.error) return fail(401, "unauthenticated");
  return handoffPage(app, { type: "audio-loop-auth", state, token, exp: result.exp }, nonce, 200);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/auth/handoff" && request.method === "GET") {
      try {
        return await handoff(request, env);
      } catch {
        return Response.json({ error: "unavailable" }, { status: 503, headers: safeHeaders });
      }
    }
    const origin = request.headers.get("Origin");
    if (origin !== env.ALLOWED_ORIGIN) return new Response(null, { status: 403 });
    const headers = { "Access-Control-Allow-Origin": origin, "Vary": "Origin", "Cache-Control": "no-store" };
    const reply = (status, data = {}) => Response.json(data, { status, headers });
    if (path !== "/translate") return reply(404);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
      ...headers, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Authorization, Content-Type",
    } });
    if (request.method !== "POST") return reply(405);
    const config = accessSettings(env);
    if (!env.DEEPL_API_KEY || !env.TRANSLATION_RATE || env.ENABLED !== "true" || !config) return reply(503);
    // Who is asking, before anything else: no token, no translation.
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!token) return reply(401, { error: "unauthenticated" });
    let user;
    try {
      user = await verifyAccessToken(token, config);
    } catch {
      return reply(503, { error: "unavailable" });
    }
    if (user.error === "not_allowed") return reply(403, { error: "not_allowed" });
    if (user.error) return reply(401, { error: "unauthenticated" });
    if (!request.headers.get("Content-Type")?.startsWith("application/json")) return reply(415);
    // Enforce limits before calling the paid-capable upstream. Free endpoint only.
    const ip = request.headers.get("CF-Connecting-IP");
    if (!ip) return reply(429);
    let limited;
    try {
      limited = !(await env.TRANSLATION_RATE.limit({ key: ip })).success;
    } catch {
      return reply(503, { error: "unavailable" }); // the limit cannot be checked: refuse
    }
    if (limited) return reply(429);
    let data;
    try {
      const reader = request.body?.getReader();
      if (!reader) return reply(400);
      const chunks = []; let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 24000) { await reader.cancel().catch(() => {}); return reply(413); }
        chunks.push(value);
      }
      data = JSON.parse(await new Blob(chunks).text());
    } catch { return reply(400); }
    if (!data || typeof data !== "object") return reply(400);
    const { source, language, before = "", after = "", domain } = data;
    if (!["en", "zh-CN"].includes(language) || !["general", "coaching"].includes(domain) ||
      typeof source !== "string" || !source.trim() || [...source].length > 1500 ||
      typeof before !== "string" || [...before].length > 1500 ||
      typeof after !== "string" || [...after].length > 1500) return reply(400);
    if (typeof env.DEEPL_API_KEY !== "string" || !/^[\x21-\x7e]+$/.test(env.DEEPL_API_KEY.trim()))
      return reply(502, { error: "key_format" });
    const context = `${domain === "coaching" ? "This is a coaching dialogue." : ""}\n${before}\n${after}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch("https://api-free.deepl.com/v2/translate", {
        method: "POST", redirect: "manual", signal: controller.signal,
        headers: { "Authorization": `DeepL-Auth-Key ${env.DEEPL_API_KEY.trim()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: [source], source_lang: language === "en" ? "EN" : "ZH", target_lang: "JA", context }),
      });
      if ([429, 456].includes(response.status)) return reply(response.status);
      if (!response.ok) return reply(502, { error: "upstream_rejected", status: response.status });
      const result = await response.json();
      const text = result.translations?.[0]?.text;
      if (typeof text !== "string" || !text.trim() || text.length > 10000) return reply(502);
      return reply(200, { provider: PROVIDER, translation: text });
    } catch (error) { return reply(502, { error: "upstream_connection", kind: controller.signal.aborted ? "timeout" : /header|ByteString|character/i.test(String(error.message)) ? "headers" : "network" }); }
    finally { clearTimeout(timer); }
  },
};
