import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { CONTEXT_TRANSLATION_URL } from "../translation-config.js";
import { WORKER_CODES, startDomain } from "../context-translation.js";
import { serveFile } from "../scripts/serve.mjs";
import { test, expect } from "@playwright/test";
import { makeWav } from "./fixtures/make-audio.mjs";

// A token shaped like the one Access signs (the page reads only iss and sub from it, to
// keep each user's approval apart; the Worker checks the signature).
const fakeToken = (sub) => ["e30", Buffer.from(JSON.stringify({ iss: "https://test.cloudflareaccess.com", sub })).toString("base64url"), "test-signature"].join(".");
const TOKEN = fakeToken("user-1");
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TEST_PATH = "/__test-context-translation";
// The page posts JSON, so a request to the Worker's own origin would first send a CORS
// preflight. WebKit sent that preflight to the real Worker, which refuses this origin,
// so no translation arrived. The test endpoint is on the page's own origin instead:
// no preflight in any browser, and nothing reaches the production Worker.
async function testConfig(page, engine = "deepl") {
  await page.route("**/translation-config.js", route => route.fulfill({
    contentType: "text/javascript",
    body: `export const CONTEXT_TRANSLATION_URL = new URL(${JSON.stringify(TEST_PATH)}, location.href).href;
export const CONTEXT_TRANSLATION_ENGINE = ${JSON.stringify(engine)};`,
  }));
}
const CONSENT = "翻訳する前に、送信先を確認してください。";
// Plays the Worker's sign-in window: Access has signed the user in, and the page hands the
// token to the app that opened it (as workers/translation/worker.js does), for its state.
// With manual, the window waits until the test calls window.finish() in it (the page itself
// is served at once: a window whose page never arrives is not reported as a popup), or
// window.refuse(): the Worker's answer for a user on BLOCKED_EMAILS (no token).
async function fakeSignIn(page, { manual = false, token = TOKEN } = {}) {
  const opened = [];
  // On the context: the sign-in window is a page of its own.
  await page.context().route((url) => url.pathname === "/auth/handoff", async (route) => {
    opened.push(new URL(route.request().url()).searchParams.get("state"));
    return route.fulfill({ contentType: "text/html", body: `<!doctype html><script>
window.finish = () => {
  const state = new URL(location.href).searchParams.get("state");
  opener.postMessage({ type: "audio-loop-auth", state, token: ${JSON.stringify(token)}, exp: Math.floor(Date.now() / 1000) + 600 }, location.origin);
  close();
};
window.refuse = () => {
  const state = new URL(location.href).searchParams.get("state");
  opener.postMessage({ type: "audio-loop-auth", state, error: "not_allowed" }, location.origin);
  close();
};
if (!${manual}) window.finish();
</script>` });
  });
  return opened;
}
async function signIn(page) {
  await expect(page.locator("#translation-status")).toHaveText("翻訳を使うにはログインが必要です。");
  await expect(page.locator("#translation-retry")).toBeHidden();
  await Promise.all([page.waitForEvent("popup"), page.locator("#translation-sign-in-button").click()]);
}

// Requests a service worker answers are not routed; this test checks the page's own cache.
test.use({ serviceWorkers: "block" });

test("context translation sends adjacent sentences, separates cached contexts and works offline", async ({ page, context }) => {
  await testConfig(page);
  const production = [];
  await page.route(CONTEXT_TRANSLATION_URL, route => {
    production.push(route.request().method());
    return route.abort();
  });
  const requests = [];
  const opened = await fakeSignIn(page);
  await page.route(`**${TEST_PATH}`, route => {
    // Only with the token from the sign-in window, in the Authorization header.
    expect(route.request().headers().authorization).toBe(`Bearer ${TOKEN}`);
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { provider: "deepl-context-v1", translation: "今、どう受け止めていますか？" } });
  });
  await page.goto("/");
  await page.locator("#file-input").setInputFiles({ name: "context.wav", mimeType: "audio/wav", buffer: makeWav(4) });
  await expect(page.locator("#play")).toBeEnabled();
  await page.locator("#transcript-paste").click();
  await page.locator("#transcript-input").fill("A new possibility. How does that sit with you? Tell me more.");
  await page.locator('#transcript-editor button[type="submit"]').click();
  await page.locator(".sentence").nth(1).click();
  await page.locator("#transcript-translate").click();
  // Not signed in yet: nothing is sent until the user signs in, then it translates.
  await signIn(page);
  // Signed in, but nothing is sent until the user approves the service named on screen.
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  await expect(page.locator("#translation-consent")).toBeVisible();
  await expect(page.locator("#translation-consent-text")).toContainText("送信先：DeepL");
  expect(requests).toEqual([]);
  await page.locator("#translation-consent-button").click();
  await expect(page.locator("#translation-result")).toContainText("受け止め");
  await expect(page.locator("#translation-sign-in")).toBeHidden();
  await expect(page.locator("#translation-consent")).toBeHidden();
  expect(opened).toHaveLength(1);
  const [{ requestId, ...first }] = requests;
  expect(first).toEqual({ source: "How does that sit with you?", language: "en", domain: "general", before: "A new possibility.", after: "Tell me more.", engine: "deepl" });
  expect(requestId).toMatch(UUID_V7);
  await expect(page.locator("#translation-dialog")).toContainText("Cloudflare");
  await expect(page.locator("#translation-provider-note")).toContainText("DeepL");
  await expect(page.locator("#translation-provider-note")).toContainText("上限");
  // Approved once: the next translation goes straight out, with a new ID.
  await page.locator("#translation-domain").selectOption("coaching");
  await expect.poll(() => requests.length).toBe(2);
  await expect(page.locator("#translation-status")).toHaveText("この端末に日本語訳を保存しました。（翻訳：DeepL）");
  expect(requests[1].domain).toBe("coaching");
  expect(requests[1].requestId).toMatch(UUID_V7);
  expect(requests[1].requestId).not.toBe(requestId);
  await page.locator("#translation-close").click();
  await page.reload();
  await page.locator("#audio-list .audio-open").first().click();
  await expect(page.locator(".sentence").first()).toBeVisible();
  await page.locator(".sentence").nth(1).click();
  await context.setOffline(true);
  await page.locator("#transcript-translate").click();
  await expect(page.locator("#translation-status")).toHaveText("保存済みの日本語訳（翻訳：DeepL）");
  expect(requests).toHaveLength(2);
  await page.locator("#translation-domain").selectOption("general");
  await expect(page.locator("#translation-status")).toContainText("オンライン");
  expect(requests).toHaveLength(2);
  expect(production).toEqual([]);
});

test("a sign-in the Worker no longer accepts asks to sign in again; a blocked user is told so", async ({ page }) => {
  await testConfig(page);
  const opened = await fakeSignIn(page, { manual: true });
  const answers = [];
  let next = { status: 401, json: { error: "unauthenticated" } };
  await page.route(`**${TEST_PATH}`, route => {
    answers.push(next.status);
    return route.fulfill({ status: next.status, json: next.json });
  });
  await page.goto("/");
  await page.locator("#file-input").setInputFiles({ name: "context.wav", mimeType: "audio/wav", buffer: makeWav(4) });
  await expect(page.locator("#play")).toBeEnabled();
  await page.locator("#transcript-paste").click();
  await page.locator("#transcript-input").fill("A new possibility. How does that sit with you?");
  await page.locator('#transcript-editor button[type="submit"]').click();
  await page.locator("#transcript-translate").click();
  await expect(page.locator("#translation-status")).toHaveText("翻訳を使うにはログインが必要です。");
  expect(answers).toEqual([]);
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator("#translation-sign-in-button").click()]);
  await expect(page.locator("#translation-status")).toHaveText("小窓でログインしてください…（小窓が見えなくなったら、もう一度「ログイン」を押してください）");
  // On a phone the sign-in window is another tab and this page is hidden meanwhile: the
  // dialog stays open, so the translation can continue when the user comes back.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.hidden;
  });
  await expect(page.locator("#translation-dialog")).toBeVisible();
  await popup.evaluate(() => window.finish());
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  expect(answers).toEqual([]);
  await page.locator("#translation-consent-button").click();
  // The Worker answers 401 (say, the session ended): sign in again, no retry button.
  await expect(page.locator("#translation-status")).toHaveText("翻訳を使うにはログインが必要です。（エラーコード：401）");
  await expect(page.locator("#translation-sign-in")).toBeVisible();
  expect(answers).toEqual([401]);
  // A blocked user: told plainly, with the retry button (not another sign-in).
  next = { status: 403, json: { error: "not_allowed" } };
  const [again] = await Promise.all([page.waitForEvent("popup"), page.locator("#translation-sign-in-button").click()]);
  await again.evaluate(() => window.finish());
  await expect(page.locator("#translation-status")).toHaveText("このメールアドレスでは翻訳を利用できません。管理者にお問い合わせください。");
  await expect(page.locator("#translation-sign-in")).toBeHidden();
  await expect(page.locator("#translation-retry")).toBeVisible();
  expect(answers).toEqual([401, 403]);
  expect(opened).toHaveLength(2);
  // Closed while hidden when no sign-in is waiting, as before.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.hidden;
  });
  await expect(page.locator("#translation-dialog")).toBeHidden();
});

test("a sign-in left halfway never translates another sentence and never blocks the button", async ({ page }) => {
  await testConfig(page);
  const opened = await fakeSignIn(page, { manual: true });
  const sent = [];
  await page.route(`**${TEST_PATH}`, route => {
    sent.push(route.request().postDataJSON().source);
    return route.fulfill({ json: { provider: "deepl-context-v1", translation: "訳" } });
  });
  await page.goto("/");
  await page.locator("#file-input").setInputFiles({ name: "context.wav", mimeType: "audio/wav", buffer: makeWav(4) });
  await expect(page.locator("#play")).toBeEnabled();
  await page.locator("#transcript-paste").click();
  await page.locator("#transcript-input").fill("A new possibility. How does that sit with you?");
  await page.locator('#transcript-editor button[type="submit"]').click();
  const openSentence = async (index) => {
    await page.locator(".sentence").nth(index).click();
    await page.locator("#transcript-translate").click();
    await expect(page.locator("#translation-original")).toHaveText(index ? "How does that sit with you?" : "A new possibility.");
    await expect(page.locator("#translation-status")).toHaveText("翻訳を使うにはログインが必要です。");
  };
  const startSignIn = async () => {
    await expect(page.locator("#translation-sign-in-button")).toBeEnabled();
    const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator("#translation-sign-in-button").click()]);
    await expect(page.locator("#translation-status")).toHaveText("小窓でログインしてください…（小窓が見えなくなったら、もう一度「ログイン」を押してください）");
    return popup;
  };

  // A sign-in started for the first sentence, then the dialog closed and another opened:
  // when the first sign-in finishes late, nothing is sent and the user is not signed in.
  await openSentence(0);
  const late = await startSignIn();
  await page.locator("#translation-close").click();
  await openSentence(1);
  await late.evaluate(() => window.finish());
  await late.waitForEvent("close");
  await expect(page.locator("#translation-status")).toHaveText("翻訳を使うにはログインが必要です。");
  expect(sent).toEqual([]);

  // A user on the Worker's blocked list is told so, from the sign-in window itself.
  const refused = await startSignIn();
  await refused.evaluate(() => window.refuse());
  await expect(page.locator("#translation-status")).toHaveText("このメールアドレスでは翻訳を利用できません。管理者にお問い合わせください。");
  await expect(page.locator("#translation-sign-in")).toBeHidden();
  expect(sent).toEqual([]);

  // The sign-in window closed halfway: the button still works, and the sign-in that
  // finishes translates the sentence on screen, once.
  await page.locator("#translation-close").click();
  await openSentence(1);
  const abandoned = await startSignIn();
  await abandoned.close();
  const done = await startSignIn();
  await done.evaluate(() => window.finish());
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  expect(sent).toEqual([]);
  await page.locator("#translation-consent-button").click();
  await expect(page.locator("#translation-result")).toHaveText("訳");
  expect(sent).toEqual(["How does that sit with you?"]);
  expect(opened).toHaveLength(4);
});

async function openTranslation(page, address = "/") {
  await page.goto(address);
  await page.locator("#file-input").setInputFiles({ name: "context.wav", mimeType: "audio/wav", buffer: makeWav(4) });
  await expect(page.locator("#play")).toBeEnabled();
  await page.locator("#transcript-paste").click();
  await page.locator("#transcript-input").fill("A new possibility. How does that sit with you?");
  await page.locator('#transcript-editor button[type="submit"]').click();
  await page.locator(".sentence").nth(1).click();
  await page.locator("#transcript-translate").click();
  await signIn(page);
}

test("each user approves each service once on this device, before anything is sent", async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const sent = [];
  const visit = async (user, engine) => {
    const page = await context.newPage();
    await testConfig(page, engine);
    await fakeSignIn(page, { token: fakeToken(user) });
    await page.route(`**${TEST_PATH}`, route => {
      const body = route.request().postDataJSON();
      sent.push(`${user}:${body.engine}`);
      const provider = { deepl: "deepl-context-v1", anthropic: "anthropic-context-v1" }[body.engine];
      return route.fulfill({ json: { provider, translation: `訳-${body.engine}` } });
    });
    await openTranslation(page);
    return page;
  };
  // User 1 approves DeepL.
  let page = await visit("user-1", "deepl");
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  await page.locator("#translation-consent-button").click();
  await expect(page.locator("#translation-result")).toHaveText("訳-deepl");
  await page.close();
  // The same user on this device: no question again. (A new upload, so no saved translation.)
  page = await visit("user-1", "deepl");
  await expect(page.locator("#translation-result")).toHaveText("訳-deepl");
  await expect(page.locator("#translation-consent")).toBeHidden();
  await page.close();
  // Another user on the same browser is asked again.
  page = await visit("user-2", "deepl");
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  expect(sent).toEqual(["user-1:deepl", "user-1:deepl"]);
  await page.close();
  // The admin switched to Claude: user 1 is asked again, and the service is named.
  page = await visit("user-1", "anthropic");
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  await expect(page.locator("#translation-consent-text")).toContainText("送信先：Anthropic（Claude）");
  await expect(page.locator("#translation-provider-note")).toContainText("Anthropic（Claude）");
  expect(sent).toHaveLength(2);
  await page.locator("#translation-consent-button").click();
  await expect(page.locator("#translation-result")).toHaveText("訳-anthropic");
  await expect(page.locator("#translation-status")).toHaveText("この端末に日本語訳を保存しました。（翻訳：Anthropic（Claude））");
  expect(sent).toEqual(["user-1:deepl", "user-1:deepl", "user-1:anthropic"]);
  // Only a hash of the user is kept, never the token or the user's name.
  const kept = await page.evaluate(() => localStorage.getItem("audio-loop-translation-approvals"));
  expect(kept).not.toContain("user-1");
  expect(kept).not.toContain("cloudflareaccess");
  await context.close();
});

test("limits, a changed service and an unknown result are explained; nothing is resent by itself", async ({ page }) => {
  await testConfig(page);
  await fakeSignIn(page);
  const ids = [];
  const answers = [
    { status: 429, json: { error: "daily_limit", limit: 50 } },
    { status: 429, json: { error: "budget" } },
    { status: 429, json: { error: "busy" } },
    { status: 503, json: { error: "paused" } },
    { status: 409, json: { error: "engine_changed" } },
    { status: 502, json: { error: "result_unknown" } },
    { status: 200, json: { provider: "anthropic-context-v1", translation: "別のサービスの訳" } },
    { status: 200, json: { provider: "deepl-context-v1", translation: "訳" } },
  ];
  await page.route(`**${TEST_PATH}`, route => {
    ids.push(route.request().postDataJSON().requestId);
    return route.fulfill(answers.shift());
  });
  await openTranslation(page);
  await page.locator("#translation-consent-button").click();
  const status = page.locator("#translation-status");
  const retry = page.locator("#translation-retry");
  for (const message of [
    "今日の翻訳の上限（50回）に達しました。明日またお使いください。",
    "今月の翻訳の上限に達しました。来月またお使いください。",
    "混み合っています。もう一度お試しください。",
    "翻訳を一時停止しています。しばらくしてからお試しください。",
    "翻訳サービスが変更されました。「新しいバージョンに更新する」が表示されたら、更新してください。",
    "翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。（エラーコード：502 result_unknown）",
    // An answer from a service the user did not approve is not shown (and may have been counted).
    "翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。（エラーコード：200）",
  ]) {
    await expect(status).toHaveText(message);
    await expect(retry).toBeVisible();
    const before = ids.length;
    await page.waitForTimeout(300);
    expect(ids).toHaveLength(before);
    await retry.click();
  }
  await expect(page.locator("#translation-result")).toHaveText("訳");
  expect(ids).toHaveLength(8);
  // Every attempt the user started had its own ID.
  expect(new Set(ids).size).toBe(8);
  for (const id of ids) expect(id).toMatch(UUID_V7);
});

test("an approval the device cannot keep covers one translation only", async ({ page }) => {
  await testConfig(page);
  await fakeSignIn(page);
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "audio-loop-translation-approvals") throw new DOMException("full", "QuotaExceededError");
      return set.call(this, key, value);
    };
  });
  const sent = [];
  await page.route(`**${TEST_PATH}`, route => {
    sent.push(route.request().postDataJSON().domain);
    return route.fulfill({ json: { provider: "deepl-context-v1", translation: "訳" } });
  });
  await openTranslation(page);
  await page.locator("#translation-consent-button").click();
  await expect(page.locator("#translation-result")).toHaveText("訳");
  // Not kept on this device: the next translation asks again, even in the same page
  // (Codex's PR #40 review, M3), here another sentence after closing the dialog.
  await page.locator("#translation-close").click();
  await page.locator(".sentence").nth(0).click();
  await page.locator("#transcript-translate").click();
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  expect(sent).toEqual(["general"]);
  await page.locator("#translation-consent-button").click();
  await expect.poll(() => sent).toEqual(["general", "general"]);
  await page.locator("#translation-domain").selectOption("coaching");
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  expect(sent).toHaveLength(2);
  // After a reload the user is asked again too.
  await page.reload();
  await page.locator("#audio-list .audio-open").first().click();
  await page.locator(".sentence").nth(0).click();
  await page.locator("#transcript-translate").click();
  await signIn(page);
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  expect(sent).toHaveLength(2);
});

test("a translation whose result never came back is not sent again by reopening it", async ({ page }) => {
  await testConfig(page);
  await fakeSignIn(page);
  const ids = [];
  const answers = [{ status: 502, json: { error: "result_unknown" } }, { status: 200, json: { provider: "deepl-context-v1", translation: "訳" } }];
  await page.route(`**${TEST_PATH}`, route => {
    ids.push(route.request().postDataJSON().requestId);
    return route.fulfill(answers.shift());
  });
  await openTranslation(page);
  await page.locator("#translation-consent-button").click();
  const status = page.locator("#translation-status");
  await expect(status).toHaveText("翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。（エラーコード：502 result_unknown）");
  // Closed and opened again (Codex's PR #40 review, M4): told again, nothing sent.
  await page.locator("#translation-close").click();
  await page.locator(".sentence").nth(1).click();
  await page.locator("#transcript-translate").click();
  await expect(status).toHaveText("翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。（エラーコード：502 result_unknown）");
  await expect(page.locator("#translation-retry")).toBeVisible();
  await page.waitForTimeout(300);
  expect(ids).toHaveLength(1);
  // Only the user's choice sends it, with a new ID.
  await page.locator("#translation-retry").click();
  await expect(page.locator("#translation-result")).toHaveText("訳");
  expect(ids).toHaveLength(2);
  expect(ids[1]).not.toBe(ids[0]);
});

test("an approval the device cannot keep is not carried to another sentence, even after going offline", async ({ page, context }) => {
  await testConfig(page);
  await fakeSignIn(page);
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "audio-loop-translation-approvals") throw new DOMException("full", "QuotaExceededError");
      return set.call(this, key, value);
    };
  });
  const sent = [];
  await page.route(`**${TEST_PATH}`, route => {
    sent.push(route.request().postDataJSON().source);
    return route.fulfill({ json: { provider: "deepl-context-v1", translation: "訳" } });
  });
  await openTranslation(page);
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  // Offline when the user approves: nothing is sent, and the approval is not kept
  // (Codex's re-review of PR #40).
  await context.setOffline(true);
  await page.locator("#translation-consent-button").click();
  await expect(page.locator("#translation-status")).toContainText("オンライン");
  await page.locator("#translation-close").click();
  await context.setOffline(false);
  await page.locator(".sentence").nth(0).click();
  await page.locator("#transcript-translate").click();
  await expect(page.locator("#translation-status")).toHaveText(CONSENT);
  await page.waitForTimeout(300);
  expect(sent).toEqual([]);
});

test("a translation still on its way when the dialog closes is not sent again by reopening it", async ({ page }) => {
  await testConfig(page);
  await fakeSignIn(page);
  const ids = [];
  let answer;
  await page.route(`**${TEST_PATH}`, route => {
    ids.push(route.request().postDataJSON().requestId);
    if (ids.length === 1) { answer = route; return; }
    return route.fulfill({ json: { provider: "deepl-context-v1", translation: "訳" } });
  });
  await openTranslation(page);
  await page.locator("#translation-consent-button").click();
  await expect.poll(() => ids.length).toBe(1);
  // Closed while waiting (on a phone, leaving the app does the same): it may have been counted.
  await page.locator("#translation-close").click();
  await page.locator(".sentence").nth(1).click();
  await page.locator("#transcript-translate").click();
  await expect(page.locator("#translation-status")).toHaveText("翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。");
  await page.waitForTimeout(300);
  expect(ids).toHaveLength(1);
  await answer.abort().catch(() => {});
  await page.locator("#translation-retry").click();
  await expect(page.locator("#translation-result")).toHaveText("訳");
  expect(ids).toHaveLength(2);
});

test("a gateway timeout or an unreadable answer counts as unknown; a failed retry keeps it so", async ({ page, context }) => {
  await testConfig(page);
  await fakeSignIn(page);
  const UNKNOWN = "翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。";
  // Codex's PR #40 review: each of these may have been carried out and counted.
  const answers = [
    { status: 504, body: "<html>gateway timeout</html>" },
    { status: 200, contentType: "application/json", body: "{ broken" },
    { status: 200, json: { translation: "訳" } },
  ];
  const sent = [];
  await page.route(`**${TEST_PATH}`, route => {
    const { language, domain } = route.request().postDataJSON();
    sent.push(`${language}/${domain}`);
    return route.fulfill(answers[sent.length - 1]);
  });
  const status = page.locator("#translation-status");
  // Three contexts of the same sentence: en/general, en/coaching, zh-CN/coaching.
  await openTranslation(page);
  await page.locator("#translation-consent-button").click();
  await expect(status).toHaveText(`${UNKNOWN}（エラーコード：504）`);
  await page.locator("#translation-domain").selectOption("coaching");
  await expect.poll(() => sent.length).toBe(2);
  await expect(status).toHaveText(`${UNKNOWN}（エラーコード：200）`);
  await page.locator("#translation-language").selectOption("zh-CN");
  await expect.poll(() => sent.length).toBe(3);
  await expect(status).toHaveText(`${UNKNOWN}（エラーコード：200）`);
  expect(sent).toEqual(["en/general", "en/coaching", "zh-CN/coaching"]);
  // Opened again and walked through all three: told each time, nothing sent.
  const walk = async () => {
    await page.locator("#translation-close").click();
    await page.locator(".sentence").nth(1).click();
    await page.locator("#transcript-translate").click();
    for (const [language, domain, code] of [["en", "general", 504], ["en", "coaching", 200], ["zh-CN", "coaching", 200]]) {
      await page.locator("#translation-language").selectOption(language);
      await page.locator("#translation-domain").selectOption(domain);
      await expect(status).toHaveText(`${UNKNOWN}（エラーコード：${code}）`);
    }
    await page.waitForTimeout(200);
  };
  await walk();
  expect(sent).toHaveLength(3);
  // A retry that cannot be sent (offline) leaves the earlier unknown result as it was.
  await context.setOffline(true);
  await page.locator("#translation-retry").click();
  await expect(status).toContainText("オンライン");
  await context.setOffline(false);
  await walk();
  expect(sent).toHaveLength(3);
});

test("a service that answered without a translation is not sent again by reopening it; codes count only with their own status", async ({ page, context }) => {
  await testConfig(page);
  await fakeSignIn(page);
  const UNKNOWN = "翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。";
  const NO_TRANSLATION = "翻訳サービスは応答しましたが、日本語訳を取得できませんでした（1回として数えられています）。もう一度翻訳すると、もう1回数えられ、費用がかかる場合があります。";
  // Codex's PR #40 review (M1, L1): counted (and charged) without a translation, and a
  // gateway's 504 carrying a code the Worker sends only with another status.
  const answers = [
    { status: 502, json: { error: "upstream_answer" } },
    { status: 504, json: { error: "unavailable" } },
    { status: 504, json: { error: "busy" } },
  ];
  const sent = [];
  await page.route(`**${TEST_PATH}`, route => {
    const { language, domain } = route.request().postDataJSON();
    sent.push(`${language}/${domain}`);
    return route.fulfill(answers[sent.length - 1] ?? { status: 200, json: { provider: "deepl-context-v1", translation: "訳" } });
  });
  const status = page.locator("#translation-status");
  await openTranslation(page);
  await page.locator("#translation-consent-button").click();
  await expect(status).toHaveText(NO_TRANSLATION);
  await expect(page.locator("#translation-retry")).toBeVisible();
  await page.locator("#translation-domain").selectOption("coaching");
  await expect.poll(() => sent.length).toBe(2);
  await expect(status).toHaveText(`${UNKNOWN}（エラーコード：504 unavailable）`);
  await page.locator("#translation-language").selectOption("zh-CN");
  await expect.poll(() => sent.length).toBe(3);
  await expect(status).toHaveText(`${UNKNOWN}（エラーコード：504 busy）`);
  // Closed and opened again: each is told again, nothing is sent.
  const reopen = async () => {
    await page.locator("#translation-close").click();
    await page.locator(".sentence").nth(1).click();
    await page.locator("#transcript-translate").click();
    for (const [language, domain, text] of [["en", "general", NO_TRANSLATION], ["en", "coaching", `${UNKNOWN}（エラーコード：504 unavailable）`], ["zh-CN", "coaching", `${UNKNOWN}（エラーコード：504 busy）`]]) {
      await page.locator("#translation-language").selectOption(language);
      await page.locator("#translation-domain").selectOption(domain);
      await expect(status).toHaveText(text);
    }
    await page.waitForTimeout(200);
  };
  await reopen();
  expect(sent).toHaveLength(3);
  // A retry that cannot be sent (offline) keeps the earlier message.
  await page.locator("#translation-language").selectOption("en");
  await page.locator("#translation-domain").selectOption("general");
  await expect(status).toHaveText(NO_TRANSLATION);
  await context.setOffline(true);
  await page.locator("#translation-retry").click();
  await expect(status).toContainText("オンライン");
  await context.setOffline(false);
  await reopen();
  expect(sent).toHaveLength(3);
  // Only the user's retry sends it again, and a translation then clears it.
  await page.locator("#translation-language").selectOption("en");
  await page.locator("#translation-domain").selectOption("general");
  await page.locator("#translation-retry").click();
  await expect(page.locator("#translation-result")).toHaveText("訳");
  expect(sent).toHaveLength(4);
});

test("a code of the wrong type counts as unknown; a stopped Worker says it is paused", async ({ page }) => {
  await testConfig(page);
  await fakeSignIn(page);
  const UNKNOWN = "翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。";
  // Codex's PR #40 review (L2, L3).
  const answers = [
    { status: 503, json: { error: ["unavailable"] } },
    { status: 503, json: { error: "paused" } },
  ];
  const sent = [];
  await page.route(`**${TEST_PATH}`, route => {
    sent.push(route.request().postDataJSON().domain);
    return route.fulfill(answers[sent.length - 1]);
  });
  const status = page.locator("#translation-status");
  await openTranslation(page);
  await page.locator("#translation-consent-button").click();
  await expect(status).toHaveText(`${UNKNOWN}（エラーコード：503）`);
  await page.locator("#translation-close").click();
  await page.locator(".sentence").nth(1).click();
  await page.locator("#transcript-translate").click();
  await expect(status).toHaveText(`${UNKNOWN}（エラーコード：503）`);
  await page.waitForTimeout(200);
  expect(sent).toEqual(["general"]);
  await page.locator("#translation-domain").selectOption("coaching");
  await expect(status).toHaveText("翻訳を一時停止しています。しばらくしてからお試しください。");
  expect(sent).toEqual(["general", "coaching"]);
});

test("a message several causes share ends with a short code that tells them apart", async ({ page }) => {
  await testConfig(page);
  await fakeSignIn(page);
  // The app gives up after 15 seconds; here, at once when the test asks for it.
  await page.addInitScript(() => {
    const set = window.setTimeout;
    window.setTimeout = (run, delay, ...rest) => set(run, delay === 15000 && window.giveUpSoon ? 200 : delay, ...rest);
  });
  const CONNECT = "翻訳サービスに接続できません。時間をおいてからお試しください。";
  const LIMIT = "翻訳の利用上限に達しました。保存済みの訳は引き続き確認できます。";
  const UNKNOWN = "翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。";
  const cases = [
    [{ status: 404, json: {} }, `${CONNECT}（エラーコード：404）`],
    [{ status: 503, json: { error: "unavailable" } }, `${CONNECT}（エラーコード：503 unavailable）`],
    // The number at the end is the translation service's own: its key, or its trouble.
    [{ status: 502, json: { error: "upstream_rejected", status: 403 } }, `${CONNECT}（エラーコード：502 upstream_rejected 403）`],
    [{ status: 502, json: { error: "upstream_rejected", status: 500 } }, `${CONNECT}（エラーコード：502 upstream_rejected 500）`],
    [{ status: 502, json: { error: "upstream_rejected", status: "<b>403</b>" } }, `${CONNECT}（エラーコード：502 upstream_rejected）`],
    [{ status: 429, json: {} }, `${LIMIT}（エラーコード：429）`],
    [{ status: 456, json: {} }, `${LIMIT}（エラーコード：456）`],
    // That number is the service's own only in the Worker's 502.
    [{ status: 504, json: { error: "upstream_rejected", status: 403 } }, `${UNKNOWN}（エラーコード：504 upstream_rejected）`],
    // Only the Worker's own codes are shown, whoever answered (Codex's PR #42 review, M1).
    [{ status: 503, json: { error: "private_lesson_note" } }, `${UNKNOWN}（エラーコード：503）`],
    [{ status: 503, json: { error: "w".repeat(40) } }, `${UNKNOWN}（エラーコード：503）`],
    [{ status: 503, json: { error: "Key abc-123 <b>failed</b>" } }, `${UNKNOWN}（エラーコード：503）`],
    ["abort", `${UNKNOWN}（エラーコード：network）`],
    ["silent", `${UNKNOWN}（エラーコード：timeout）`],
    // One cause, already said in the message: no code.
    [{ status: 503, json: { error: "paused" } }, "翻訳を一時停止しています。しばらくしてからお試しください。"],
  ];
  let sent = 0;
  await page.route(`**${TEST_PATH}`, route => {
    const answer = cases[sent++]?.[0] ?? { json: { provider: "deepl-context-v1", translation: "訳" } };
    if (answer === "abort") return route.abort();
    if (answer !== "silent") return route.fulfill(answer);
  });
  await openTranslation(page);
  const status = page.locator("#translation-status");
  for (const [index, [answer, message]] of cases.entries()) {
    await page.evaluate((soon) => { window.giveUpSoon = soon; }, answer === "silent");
    await page.locator(index ? "#translation-retry" : "#translation-consent-button").click();
    await expect.poll(() => sent).toBe(index + 1);
    await expect(status).toHaveText(message);
  }
  // A translation that arrives leaves no code behind.
  await page.locator("#translation-retry").click();
  await expect(page.locator("#translation-result")).toHaveText("訳");
  await expect(status).toHaveText("この端末に日本語訳を保存しました。（翻訳：DeepL）");
});

test("an answer cut off on its way says network, and is judged as before", async ({ page }) => {
  await testConfig(page);
  await fakeSignIn(page);
  // A server that sends the start of an answer and then drops the connection, which a
  // mocked answer cannot do (Codex's PR #42 review, L1).
  const statuses = [200, 503, 403];
  let sent = 0;
  const server = createServer((req, res) => {
    if (req.url !== TEST_PATH) return serveFile(req, res);
    const status = statuses[sent++];
    if (!status) return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ provider: "deepl-context-v1", translation: "訳" }));
    res.writeHead(status, { "Content-Type": "application/json" });
    res.write('{ "error": ', () => setTimeout(() => res.destroy(), 100));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await openTranslation(page, `http://127.0.0.1:${server.address().port}/`);
    const status = page.locator("#translation-status");
    const UNKNOWN = "翻訳の結果を受け取れませんでした。もう一度翻訳すると、1回として数えられ、費用がかかる場合があります。";
    for (const [index, message] of [UNKNOWN, UNKNOWN, "翻訳サービスに接続できません。時間をおいてからお試しください。"].entries()) {
      await page.locator(index ? "#translation-retry" : "#translation-consent-button").click();
      await expect.poll(() => sent).toBe(index + 1);
      await expect(status).toHaveText(`${message}（エラーコード：network）`);
    }
    await page.locator("#translation-retry").click();
    await expect(page.locator("#translation-result")).toHaveText("訳");
    expect(sent).toBe(4);
  } finally {
    await page.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

// Every value the Worker's source gives an "error" (or the variable `code`, which becomes one),
// however it is spaced; comments are left out. `words` are the plain words. `other` is all the
// rest (a variable, a condition), each time it occurs: a code that arrives another way, even by
// a variable name already in use, is not passed over in silence.
function errorValues(source) {
  const bare = source.replace(/\/\/.*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g,
    (part) => /^\/[/*]/.test(part) ? " " : part);
  const words = new Set(), other = [];
  for (const [, value] of bare.matchAll(/\b(?:error|code)\b["']?\s*(?::|=(?![=>]))\s*([^,;}]+)/g)) {
    const word = value.trim().match(/^(["'`])([a-z_]+)\1\W*$/)?.[2];
    if (word) words.add(word); else other.push(value.trim());
  }
  for (const _ of bare.matchAll(/[{,]\s*error\s*(?=[,}])/g)) other.push("error");   // { error }
  return { words: [...words].sort(), other: other.sort() };
}

test("the codes the app shows are the ones the Worker answers with", async () => {
  const source = await readFile("workers/translation/worker.js", "utf8");
  // Never shown as a code. 401 has a message and a button of its own; the reasons a sign-in
  // fails are answered as 401; the last two are answered as result_unknown, or as a number.
  const inside = ["unauthenticated", "malformed", "algorithm", "unknown_key", "signature", "issuer", "audience",
    "claims", "expired", "not_yet", "not_a_user", "upstream_unreadable", "upstream_limit"];
  // The two places that answer with `code`, the sign-in page's own answer, and a service's failure.
  const other = ["code", "code", "error", "result.error"];
  const now = { words: [...WORKER_CODES, ...inside].sort(), other };
  expect(errorValues(source)).toEqual(now);

  // A new code is noticed however it is written; one in a comment is not a code.
  const add = (line) => errorValues(source.replace("const auth = ", `${line}\n    const auth = `));
  for (const line of [
    'if (x) return reply(503, { error: "new_reason" });', 'if(x)return reply(503,{error:"new_reason"});',
    'if (x) return reply(503, {\n  error:\n    "new_reason",\n});', "if (x) return reply(503, { 'error': 'new_reason' });",
    'let code = "new_reason";', 'result.error = "new_reason";',
  ]) expect(add(line).words, line).toContain("new_reason");
  for (const line of [
    'const why = "new_reason"; if (x) return reply(503, { error: why });', 'return reply(503, { error });',
    'return reply(503, { error: code });',
    'return reply(503, { error: x ? "new_reason" : "busy" });', 'const fail = (reason) => reply(503, { error: reason });',
  ]) expect(add(line).other, line).not.toEqual(other);
  for (const line of ['// reply(503, { error: "new_reason" })', '/* code = "new_reason" */']) expect(add(line), line).toEqual(now);
});

test("a material opens as 一般; one translated as コーチング before keeps it, so nothing is paid twice", async ({ page, context }) => {
  const key = (domain, change = {}) => ({
    provider: "deepl-context-v1", source: "a", language: "en", text: "訳", contextKey: JSON.stringify(["deepl-context-v1", "a", "en", domain, "", ""]), ...change,
  });
  for (const [material, start] of [
    [{}, "general"], [{ translations: [] }, "general"], [{ translations: [key("general")] }, "general"],
    [{ translations: [key("general"), key("coaching")] }, "coaching"], [{ translations: "broken" }, "general"],
    // Old MyMemory translations and broken ones have no context to read.
    [{ translations: [null, { source: "a" }, { contextKey: "coaching" }, { contextKey: "null" }] }, "general"],
    // Only a translation that can be used again counts, whichever service made it.
    [{ translations: [key("coaching", { text: "" })] }, "general"], [{ translations: [key("coaching", { text: 1 })] }, "general"],
    [{ translations: [key("coaching", { source: "b" })] }, "general"], [{ translations: [key("coaching", { language: "zh-CN" })] }, "general"],
    [{ translations: [key("coaching", { provider: "openai-context-v1" })] }, "general"],
    [{ translations: [key("coaching", { provider: "other", contextKey: JSON.stringify(["other", "a", "en", "coaching", "", ""]) })] }, "general"],
    [{ translations: [key("coaching", { contextKey: '{"3":"coaching"}' })] }, "general"],
    // The sentences before and after are part of the key: without them it matches nothing.
    [{ translations: [key("coaching", { contextKey: JSON.stringify(["deepl-context-v1", "a", "en", "coaching"]) })] }, "general"],
    [{ translations: [key("coaching", { contextKey: JSON.stringify(["deepl-context-v1", "a", "en", "coaching", null, null]) })] }, "general"],
    [{ translations: [key("coaching", { contextKey: JSON.stringify(["deepl-context-v1", "a", "en", "coaching", "", "", ""]) })] }, "general"],
    [{ translations: [key("coaching", { provider: "anthropic-context-v1", contextKey: JSON.stringify(["anthropic-context-v1", "a", "en", "coaching", "", ""]) })] }, "coaching"],
    // Nor does one for a text or a language the app never translates.
    ...[["", "en"], [null, "en"], [1, "en"], ["a", "xx"], ["a", null]].map(([source, language]) => [
      { translations: [key("coaching", { source, language, contextKey: JSON.stringify(["deepl-context-v1", source, language, "coaching", "", ""]) })] }, "general",
    ]),
    [{ translations: [key("coaching", { language: "zh-CN", contextKey: JSON.stringify(["deepl-context-v1", "a", "zh-CN", "coaching", "", ""]) })] }, "coaching"],
    // A broken choice is not used (the list would show nothing).
    [{ translationDomain: "bad" }, "general"], [{ translationDomain: "bad", translations: [key("coaching")] }, "coaching"],
    // The user's own choice always comes first.
    [{ translationDomain: "general", translations: [key("coaching")] }, "general"], [{ translationDomain: "coaching" }, "coaching"],
  ]) expect(startDomain(material), JSON.stringify(material)).toBe(start);

  await testConfig(page);
  await fakeSignIn(page);
  const sent = [];
  await page.route(`**${TEST_PATH}`, route => {
    sent.push(route.request().postDataJSON().domain);
    return route.fulfill({ json: { provider: "deepl-context-v1", translation: "前の訳" } });
  });
  const domain = page.locator("#translation-domain"), status = page.locator("#translation-status");
  await openTranslation(page);
  await expect(domain).toHaveValue("general");
  await domain.selectOption("coaching");
  await page.locator("#translation-consent-button").click();
  await expect(page.locator("#translation-result")).toHaveText("前の訳");
  // As v84 left it: translated as "coaching" without the user having chosen anything.
  const changed = await page.evaluate(() => {
    let count = 0;
    for (const name of Object.keys(localStorage)) {
      const text = localStorage.getItem(name);
      if (!text.includes("translationDomain")) continue;
      localStorage.setItem(name, JSON.stringify(JSON.parse(text), (k, v) => k === "translationDomain" ? undefined : v));
      count++;
    }
    return count;
  });
  expect(changed).toBe(1);
  await page.reload();
  await page.locator("#audio-list .audio-open").first().click();
  await page.locator(".sentence").nth(1).click();
  await page.locator("#transcript-translate").click();
  await expect(domain).toHaveValue("coaching");
  await expect(status).toHaveText("保存済みの日本語訳（翻訳：DeepL）");
  await expect(page.locator("#translation-result")).toHaveText("前の訳");
  expect(sent).toEqual(["coaching"]);

  // The user picks 一般 while offline: no new translation takes the place of the コーチング one,
  // and the choice still comes first when the material is opened again.
  await context.setOffline(true);
  await domain.selectOption("general");
  await expect(status).toContainText("オンライン");
  await context.setOffline(false);
  await page.reload();
  await page.locator("#audio-list .audio-open").first().click();
  await page.locator(".sentence").nth(1).click();
  await page.locator("#transcript-translate").click();
  await expect(domain).toHaveValue("general");
  expect(sent).toEqual(["coaching"]);
  // The コーチング translation is still there.
  await domain.selectOption("coaching");
  await expect(status).toHaveText("保存済みの日本語訳（翻訳：DeepL）");
  expect(sent).toEqual(["coaching"]);
});
