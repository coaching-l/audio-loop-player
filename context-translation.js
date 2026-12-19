export const CONTEXT_PROVIDER = "deepl-context-v1";
export function sentenceContext(sentences, index, domain = "coaching") {
  const clip = (text) => [...String(text || "")].slice(0, 1500).join("");
  return { domain, before: clip(sentences[index - 1]?.text), after: clip(sentences[index + 1]?.text) };
}
export function contextKey(source, language, context) {
  return JSON.stringify([CONTEXT_PROVIDER, source, language, context.domain, context.before, context.after]);
}
// Thrown when the user must sign in (or sign in again) before translating.
export const SIGN_IN_REQUIRED = "sign_in_required";

// auth: the sign-in client (auth-client.js) for the Worker; path: "/translate".
export async function translateContext(auth, path, source, language, context, signal) {
  if (navigator.onLine === false) throw new Error("日本語翻訳機能はオンラインのときに利用できます。保存済みの訳はオフラインでも確認できます。");
  if (!auth.signedIn()) throw new Error(SIGN_IN_REQUIRED);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 15000);
  try {
    const response = await auth.call(path, { source, language, ...context }, { signal: controller.signal });
    if (response.status === 401) throw new Error(SIGN_IN_REQUIRED);
    if (response.status === 403) {
      const body = await response.json().catch(() => ({}));
      if (body?.error === "not_allowed")
        throw new Error("このメールアドレスでは翻訳を利用できません。管理者にお問い合わせください。");
    }
    if (response.status === 429 || response.status === 456)
      throw new Error("翻訳の利用上限に達しました。保存済みの訳は引き続き確認できます。");
    if (!response.ok) throw new Error("翻訳サービスに接続できません。時間をおいてからお試しください。");
    const result = await response.json();
    if (result.provider !== CONTEXT_PROVIDER || typeof result.translation !== "string" || !result.translation.trim() || result.translation.length > 10000)
      throw new Error("日本語訳を取得できませんでした。");
    return result.translation;
  } catch (error) {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    if (controller.signal.aborted) throw new Error("翻訳に時間がかかっています。もう一度お試しください。");
    if (error.message === SIGN_IN_REQUIRED) throw error;
    if (error instanceof TypeError) throw new Error("翻訳サービスに接続できません。時間をおいてからお試しください。");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
