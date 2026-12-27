// Translation services the Worker may use. Which one is used is the admin's choice
// (translation-config.js); each translation is saved with the service that made it.
export const ENGINES = {
  deepl: { provider: "deepl-context-v1", name: "DeepL", url: "https://www.deepl.com/" },
  openai: { provider: "openai-context-v1", name: "OpenAI", url: "https://openai.com/" },
  anthropic: { provider: "anthropic-context-v1", name: "Anthropic（Claude）", url: "https://www.anthropic.com/" },
};
export const CONTEXT_PROVIDER = ENGINES.deepl.provider;
export const CONTEXT_PROVIDERS = Object.values(ENGINES).map((engine) => engine.provider);
export const providerName = (provider) => Object.values(ENGINES).find((engine) => engine.provider === provider)?.name || "";
export function sentenceContext(sentences, index, domain = "general") {
  const clip = (text) => [...String(text || "")].slice(0, 1500).join("");
  return { domain, before: clip(sentences[index - 1]?.text), after: clip(sentences[index + 1]?.text) };
}
export function contextKey(source, language, context, provider = CONTEXT_PROVIDER) {
  return JSON.stringify([provider, source, language, context.domain, context.before, context.after]);
}
// The context a material opens with: the one chosen for it, else "general". It used to be
// "coaching" unless changed, so a material with translations made that way keeps it: they are
// found again, and not translated (and counted) a second time. Only complete translations count
// (as translate() in translation-ui.js needs them); whether the script around them has changed
// since is not checked, as the choice is for the whole material.
export function startDomain({ translationDomain, translations }) {
  if (["general", "coaching"].includes(translationDomain)) return translationDomain;
  const coaching = (item) => {
    try {
      const [provider, source, language, domain, before, after] = JSON.parse(item.contextKey);
      return domain === "coaching" && CONTEXT_PROVIDERS.includes(provider) && provider === item.provider &&
        ["en", "zh-CN"].includes(language) && typeof source === "string" && source !== "" &&
        source === item.source && language === item.language && typeof before === "string" && typeof after === "string" &&
        item.contextKey === contextKey(source, language, { domain, before, after }, provider) &&
        typeof item.text === "string" && item.text !== "";
    } catch { return false; }
  };
  return Array.isArray(translations) && translations.some(coaching) ? "coaching" : "general";
}
// Thrown when the user must sign in (or sign in again) before translating.
export const SIGN_IN_REQUIRED = "sign_in_required";
// Thrown when the request may have been carried out (and counted) but no answer came back.
export const RESULT_UNKNOWN = "result_unknown";
export const RESULT_UNKNOWN_MESSAGE = "翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。";
// Thrown when the service answered without a translation: counted (and charged, if paid).
export const NO_TRANSLATION = "no_translation";
export const NO_TRANSLATION_MESSAGE = "翻訳サービスは応答しましたが、日本語訳を取得できませんでした（1回として数えられています）。もう一度翻訳すると、もう1回数えられ、費用がかかる場合があります。";

// Some messages are shared by several causes. Those errors also carry a short code, shown
// after the message, so the cause can be told apart without the browser's developer tools:
// the answer's status number and the Worker's own code, or "timeout" / "network" when there
// was no answer to read. No other text from the answer is ever shown: a code that is not in
// this list (the ones workers/translation/worker.js answers with) leaves the number alone.
export const WORKER_CODES = [
  "not_allowed", "engine_changed", "daily_limit", "budget", "busy", "paused", "unavailable",
  "request_id", "duplicate", "result_unknown", "upstream_rejected", "upstream_answer",
];
const coded = (message, detail) => Object.assign(new Error(message), { detail });
export const withCode = (message, error) => error?.detail ? `${message}（エラーコード：${error.detail}）` : message;
function errorCode(status, code, body) {
  if (!WORKER_CODES.includes(code)) return `${status}`;
  // The translation service's own status number: 403 (the key) or 500 (its trouble), say.
  const service = status === 502 && code === "upstream_rejected" ? body.status : null;
  return Number.isInteger(service) && service >= 100 && service <= 599 ? `${status} ${code} ${service}` : `${status} ${code}`;
}

// A new ID for each translation the user starts (UUID v7: the time comes first). The Worker
// takes each ID once, so the same request is never carried out twice.
export function newRequestId(now = Date.now()) {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let time = now;
  for (let i = 5; i >= 0; i--) { bytes[i] = time % 256; time = Math.floor(time / 256); }
  bytes[6] = 0x70 | (bytes[6] & 0x0f);
  bytes[8] = 0x80 | (bytes[8] & 0x3f);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// auth: the sign-in client (auth-client.js) for the Worker; path: "/v2/translate".
// engine: the service the user approved. Never sent again automatically.
export async function translateContext(auth, path, source, language, context, signal, { engine, requestId = newRequestId() } = {}) {
  if (navigator.onLine === false) throw new Error("日本語翻訳機能はオンラインのときに利用できます。保存済みの訳はオフラインでも確認できます。");
  if (!auth.signedIn()) throw new Error(SIGN_IN_REQUIRED);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 15000);
  try {
    const response = await auth.call(path, { source, language, ...context, engine, requestId }, { signal: controller.signal });
    if (response.status === 401) throw coded(SIGN_IN_REQUIRED, "401");
    // Null when it cannot be read: not JSON, or (cut) the connection broke on the way. Read
    // as text first: json() fails for both, and Safari's error for bad JSON is of another
    // kind than Chrome's, so the error alone does not tell them apart.
    let cut = false;
    const read = async () => {
      const text = await response.text().catch(() => { cut = true; return ""; });
      try { return JSON.parse(text); } catch { return null; }
    };
    const body = response.ok ? null : await read();
    // A code that is not a string (a list, an object) is no code the Worker sends: unknown.
    const code = typeof body?.error === "string" ? body.error : body?.error === undefined ? undefined : null;
    // A code is trusted only with the status the Worker sends it with: the same code under
    // another status (say, a gateway's 504) may hide a request carried out (Codex's PR #40 review).
    const answer = `${response.status} ${code}`;
    const detail = () => cut ? "network" : errorCode(response.status, code, body);
    if (answer === "403 not_allowed")
      throw new Error("このメールアドレスでは翻訳を利用できません。管理者にお問い合わせください。");
    if (answer === "409 engine_changed")
      throw new Error("翻訳サービスが変更されました。「新しいバージョンに更新する」が表示されたら、更新してください。");
    if (answer === "429 daily_limit")
      throw new Error(`今日の翻訳の上限（${Number.isSafeInteger(body.limit) ? body.limit : 50}回）に達しました。明日またお使いください。`);
    if (answer === "429 budget") throw new Error("今月の翻訳の上限に達しました。来月またお使いください。");
    if (answer === "429 busy") throw new Error("混み合っています。もう一度お試しください。");
    if (answer === "503 paused") throw new Error("翻訳を一時停止しています。しばらくしてからお試しください。");
    // The service answered, without a translation: already counted (and charged, for a paid
    // service). Not sent again unless the user asks.
    if (answer === "502 upstream_answer") throw new Error(NO_TRANSLATION);
    // Refused for sure: by the Worker before sending, or by the free service (DeepL).
    if (["502 upstream_rejected", "503 unavailable", "400 request_id"].includes(answer) ||
      (code === undefined && [400, 403, 404, 413, 415].includes(response.status)))
      throw coded("翻訳サービスに接続できません。時間をおいてからお試しください。", detail());
    if (code === undefined && (response.status === 429 || response.status === 456))
      throw coded("翻訳の利用上限に達しました。保存済みの訳は引き続き確認できます。", detail());
    // Anything else (result_unknown, duplicate, a gateway timeout, an error page, an answer
    // that cannot be read) may have been carried out and counted: result unknown.
    if (!response.ok) throw coded(RESULT_UNKNOWN, detail());
    const result = await read();
    if (result?.provider !== ENGINES[engine]?.provider || typeof result.translation !== "string" || !result.translation.trim() || result.translation.length > 10000)
      throw coded(RESULT_UNKNOWN, detail());
    return { translation: result.translation, provider: result.provider };
  } catch (error) {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    // Sent, but no answer in time, or the connection broke: it may have been counted.
    if (controller.signal.aborted) throw coded(RESULT_UNKNOWN, "timeout");
    if (error instanceof TypeError) throw coded(RESULT_UNKNOWN, "network");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
