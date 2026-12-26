import { CONTEXT_TRANSLATION_URL, CONTEXT_TRANSLATION_ENGINE } from "./translation-config.js";
import {
  ENGINES, CONTEXT_PROVIDERS, SIGN_IN_REQUIRED, RESULT_UNKNOWN, RESULT_UNKNOWN_MESSAGE, NO_TRANSLATION, NO_TRANSLATION_MESSAGE,
  providerName, sentenceContext, contextKey, translateContext, withCode,
} from "./context-translation.js";
import { createAuthClient } from "./auth-client.js";
import { translateJapanese, TRANSLATION_PROVIDER } from "./translation.js";

// Keep translation gestures separate from sentence playback and scrolling.
export function setupTranslation({ context, save }) {
  const $ = (id) => document.getElementById(id);
  const list = $("transcript-sentences");
  const dialog = $("translation-dialog");
  const language = $("translation-language");
  const domain = $("translation-domain");
  $("translation-domain-field").hidden = !CONTEXT_TRANSLATION_URL;
  // The service the admin chose. Named before anything is sent (ARCHITECTURE 7.5).
  const engine = ENGINES[CONTEXT_TRANSLATION_ENGINE] ? CONTEXT_TRANSLATION_ENGINE : null;
  const serviceNote = engine
    ? `翻訳する文と前後各1文・文脈の指定を、Cloudflareを経由して${ENGINES[engine].name}へ送信します。個人情報や機密情報を含む文は翻訳しないでください。翻訳には誤りが含まれる場合があります。`
    : "";
  if (CONTEXT_TRANSLATION_URL && engine) {
    for (const note of document.querySelectorAll(".translation-service-note")) note.textContent = serviceNote;
    $("translation-provider-note").textContent = `翻訳：${ENGINES[engine].name}（運営者が選んだサービス。1人1日の回数と、月の予算に上限があります。上限に達すると新しい翻訳は停止します）`;
    // Short: the full note is shown just below in the same dialog.
    $("translation-consent-text").textContent = `送信先：${ENGINES[engine].name}（翻訳する文と前後各1文を送ります。下の説明を確認してください）`;
  }
  const consentBox = $("translation-consent");
  const status = $("translation-status");
  const output = $("translation-result");
  const retry = $("translation-retry");
  const signInBox = $("translation-sign-in");
  const signInButton = $("translation-sign-in-button");
  // Sign-in for the translation Worker (Cloudflare Access). The token stays in memory.
  const auth = CONTEXT_TRANSLATION_URL ? createAuthClient({ apiOrigin: new URL(CONTEXT_TRANSLATION_URL).origin }) : null;
  const translatePath = CONTEXT_TRANSLATION_URL ? new URL(CONTEXT_TRANSLATION_URL).pathname : "";
  let active = null, request = null, press = null, suppress = null, signingIn = null, consentOnce = null;
  // Translations whose result never came back (they may have been counted and paid for),
  // including one still on its way when the dialog closed. Opening the same one again does
  // not send it again by itself: the user is told, and decides with "もう一度翻訳する".
  // Kept in memory only.
  // Translations that may have been counted (and charged) without a translation shown: the
  // message to show again. Never sent again unless the user presses retry (PR #40 review).
  const held = new Map();
  const heldMessage = (message) => message === RESULT_UNKNOWN ? RESULT_UNKNOWN_MESSAGE : message === NO_TRANSLATION ? NO_TRANSLATION_MESSAGE : "";
  // Approvals are kept per signed-in user on this device, so another person using the same
  // browser is asked again. Only a one-way hash of the user is stored, with the service name.
  const APPROVALS = "audio-loop-translation-approvals";
  async function userHash() {
    const who = auth.identity();
    if (!who) return null;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(who));
    return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  async function approved(target) {
    const user = await userHash();
    if (!user) return false;
    // Not kept on this device: good for the one translation it was given for (the same
    // dialog and sentence), then used up.
    if (consentOnce?.user === user && consentOnce.engine === engine && consentOnce.target === target) {
      consentOnce = null;
      return true;
    }
    try {
      return JSON.parse(localStorage.getItem(APPROVALS) || "{}")?.[user] === engine;
    } catch {
      return false;
    }
  }
  async function approve(target) {
    const user = await userHash();
    if (!user) return;
    try {
      const all = JSON.parse(localStorage.getItem(APPROVALS) || "{}");
      localStorage.setItem(APPROVALS, JSON.stringify({ ...(all && typeof all === "object" ? all : {}), [user]: engine }));
      consentOnce = null;
    } catch {
      // Not kept on this device: this translation only, then asked again.
      consentOnce = { user, engine, target };
    }
  }
  function cancelPress() {
    clearTimeout(press?.timer);
    press = null;
  }
  function cancelRequest() {
    request?.abort();
    request = null;
  }
  // A sign-in started for a dialog ends with it: its late answer must not translate a
  // sentence the user did not ask for, and the button must work again next time.
  function cancelSignIn() {
    if (!signingIn) return;
    signingIn = null;
    auth.cancelSignIn();
  }
  function close() {
    consentOnce = null;
    cancelPress();
    cancelRequest();
    cancelSignIn();
    active = null;
    if (dialog.open) dialog.close();
  }
  function sync() {
    cancelPress();
    const now = context();
    if (active && (!now || now.key !== active.key || now.transcript.text !== active.script)) close();
  }
  async function translate({ confirmed = false } = {}) {
    cancelRequest();
    const target = active;
    if (!target) return;
    const sourceLanguage = language.value;
    $("translation-original").lang = sourceLanguage;
    output.textContent = "";
    retry.hidden = true;
    signInBox.hidden = true;
    consentBox.hidden = true;
    const now = context();
    const saved = Array.isArray(now?.transcript.translations) ? now.transcript.translations : [];
    const translationContext = { ...target.context, domain: domain.value };
    // A saved translation from any of the services is used again: switching the service
    // never pays twice for the same sentence. Old MyMemory translations are not reused.
    const cached = saved.find((item) => (CONTEXT_TRANSLATION_URL
      ? CONTEXT_PROVIDERS.includes(item?.provider) && item.contextKey === contextKey(target.source, sourceLanguage, translationContext, item.provider)
      : item?.provider === TRANSLATION_PROVIDER) &&
      item.source === target.source && item.language === sourceLanguage && typeof item.text === "string" && item.text);
    if (cached) {
      output.textContent = cached.text;
      const name = providerName(cached.provider);
      status.textContent = name ? `保存済みの日本語訳（翻訳：${name}）` : "保存済みの日本語訳";
      return;
    }
    const pendingKey = CONTEXT_TRANSLATION_URL
      ? JSON.stringify([auth.identity(), engine, contextKey(target.source, sourceLanguage, translationContext, ENGINES[engine]?.provider)])
      : "";
    if (pendingKey && held.has(pendingKey) && !confirmed) {
      status.textContent = held.get(pendingKey);
      retry.hidden = false;
      return;
    }
    // Held before this try: a try that fails without a definite answer (offline, busy,
    // signed out) leaves it held, with the same message.
    const wasHeld = pendingKey ? held.get(pendingKey) : undefined;
    const controller = new AbortController();
    request = controller;
    // Nothing is sent to a service the signed-in user has not approved on this device.
    if (CONTEXT_TRANSLATION_URL && navigator.onLine !== false && auth.signedIn()) {
      const ok = engine && await approved(target);
      if (controller.signal.aborted || request !== controller || active !== target) return;
      if (!ok) {
        request = null;
        status.textContent = engine ? "翻訳する前に、送信先を確認してください。" : "翻訳サービスの設定を確認できません。";
        consentBox.hidden = !engine;
        return;
      }
    }
    // Not sent this time (offline, or not signed in): an approval given for it is not kept.
    else consentOnce = null;
    status.textContent = "日本語に翻訳しています…";
    try {
      let text, provider = TRANSLATION_PROVIDER;
      if (CONTEXT_TRANSLATION_URL) {
        // From here it may reach the service. Until a definite answer, it counts as unknown,
        // also if the dialog is closed while waiting.
        held.set(pendingKey, RESULT_UNKNOWN_MESSAGE);
        const result = await translateContext(auth, translatePath, target.source, sourceLanguage, translationContext, controller.signal, { engine });
        text = result.translation;
        provider = result.provider;
      } else {
        text = await translateJapanese(target.source, sourceLanguage, controller.signal);
      }
      if (controller.signal.aborted || request !== controller || active !== target) return;
      held.delete(pendingKey);
      const current = context();
      if (!current || current.key !== target.key || current.transcript.text !== target.script) return;
      output.textContent = text;
      const entries = Array.isArray(current.transcript.translations) ? current.transcript.translations : [];
      current.transcript.translations = [...entries.filter((entry) =>
        entry?.source !== target.source || entry?.language !== sourceLanguage), {
        provider, contextKey: contextKey(target.source, sourceLanguage, translationContext, provider), source: target.source, language: sourceLanguage, text,
      }].slice(-200);
      const persisted = save(current.key, current.transcript);
      const by = CONTEXT_TRANSLATION_URL && providerName(provider) ? `（翻訳：${providerName(provider)}）` : "";
      status.textContent = persisted ? `この端末に日本語訳を保存しました。${by}` : `日本語訳を表示しましたが、端末に保存できませんでした。${by}`;
    } catch (error) {
      if (controller.signal.aborted || request !== controller || active !== target) return;
      // Counted without a translation, or perhaps so: held. A definite answer, or not sent at
      // all: nothing new held from this try; one held before stays so until a translation arrives.
      const message = heldMessage(error.message);
      const shown = withCode(message || error.message, error);
      if (pendingKey && message) held.set(pendingKey, shown);
      else if (pendingKey && wasHeld) held.set(pendingKey, wasHeld);
      else if (pendingKey) held.delete(pendingKey);
      if (error.message === SIGN_IN_REQUIRED) {
        status.textContent = withCode("翻訳を使うにはログインが必要です。", error);
        signInBox.hidden = false;
        return;
      }
      // No automatic resend: the user decides, knowing it may count again.
      status.textContent = shown;
      retry.hidden = false;
    } finally {
      if (request === controller) request = null;
    }
  }
  function open(button) {
    const now = context();
    const sentence = now?.transcript.sentences[Number(button?.dataset.index)];
    if (!sentence) return;
    cancelRequest();
    cancelSignIn();
    active = { key: now.key, script: now.transcript.text, source: sentence.text, context: sentenceContext(now.transcript.sentences, Number(button.dataset.index)) };
    domain.value = now.transcript.translationDomain || "coaching";
    language.value = list.lang === "zh-CN" ? "zh-CN" : "en";
    $("translation-original").textContent = sentence.text;
    if (!dialog.open) dialog.showModal();
    void translate();
  }
  list.addEventListener("pointerdown", (event) => {
    cancelPress();
    if (!event.isPrimary || event.button !== 0) return;
    const button = event.target.closest(".sentence");
    if (!button) return;
    const item = { button, x: event.clientX, y: event.clientY, id: event.pointerId };
    press = item;
    item.timer = setTimeout(() => {
      if (press !== item) return;
      suppress = { button, until: performance.now() + 1500 };
      cancelPress();
      open(button);
    }, 550);
  });
  list.addEventListener("pointermove", (event) => {
    if (press && (event.pointerId !== press.id || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10)) cancelPress();
  });
  for (const name of ["pointerup", "pointercancel", "pointerleave", "scroll"])
    list.addEventListener(name, cancelPress);
  list.addEventListener("click", (event) => {
    if (suppress?.button === event.target.closest(".sentence") && performance.now() < suppress.until) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    suppress = null;
  }, true);
  list.addEventListener("contextmenu", (event) => {
    const button = event.target.closest(".sentence");
    if (!button) return;
    event.preventDefault();
    cancelPress();
    suppress = { button, until: performance.now() + 1500 };
    if (!dialog.open) open(button);
  });
  list.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.shiftKey) {
      event.preventDefault();
      open(event.target.closest(".sentence"));
    }
  });
  $("transcript-translate").addEventListener("click", () =>
    open(list.querySelector(".is-selected") || list.querySelector(".is-current") || list.querySelector(".sentence")));
  $("translation-close").addEventListener("click", close);
  dialog.addEventListener("cancel", close);
  dialog.addEventListener("close", () => { if (!dialog.open) { cancelRequest(); cancelSignIn(); active = null; } });
  language.addEventListener("change", () => void translate());
  domain.addEventListener("change", () => {
    const now = context();
    if (now) { now.transcript.translationDomain = domain.value; save(now.key, now.transcript); }
    void translate();
  });
  retry.addEventListener("click", () => void translate({ confirmed: true }));
  $("translation-consent-button").addEventListener("click", async () => {
    if (!active) return;
    const target = active;
    await approve(target);
    if (dialog.open && active === target) void translate({ confirmed: true });
  });
  const signInMessages = {
    popup_blocked: "ログイン用の小窓を開けませんでした。ポップアップを許可してから、もう一度お試しください。",
    timeout: "ログインが完了しませんでした。もう一度お試しください。",
    not_allowed: "このメールアドレスでは翻訳を利用できません。管理者にお問い合わせください。",
  };
  signInButton.addEventListener("click", () => {
    if (!active) return;
    // Opened right here in the tap, with nothing awaited first, so it is not blocked. A
    // second tap starts over in the same window (the first attempt is then ignored), so a
    // sign-in window closed halfway never leaves the button stuck.
    const attempt = { promise: auth.signIn(), target: active };
    signingIn = attempt;
    // On a computer the window can end up behind the browser (after fetching the PIN from
    // the mail app); tapping again brings the same window back with a fresh sign-in.
    status.textContent = "小窓でログインしてください…（小窓が見えなくなったら、もう一度「ログイン」を押してください）";
    attempt.promise.then(() => {
      if (signingIn !== attempt) return;
      signingIn = null;
      signInBox.hidden = true;
      // Only the sentence the sign-in was started for.
      if (dialog.open && active === attempt.target) void translate();
    }, (error) => {
      if (signingIn !== attempt) return;
      signingIn = null;
      if (!dialog.open) return;
      status.textContent = signInMessages[error.message] || "ログインできませんでした。もう一度お試しください。";
      if (error.message === "not_allowed") signInBox.hidden = true;
    });
  });
  // On a phone the sign-in window is another tab, which hides this page: keep the dialog
  // open meanwhile, so the translation continues when the user comes back.
  document.addEventListener("visibilitychange", () => { if (document.hidden && !signingIn) close(); });
  return { sync };
}
