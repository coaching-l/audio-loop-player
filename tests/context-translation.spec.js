import { CONTEXT_TRANSLATION_URL } from "../translation-config.js";
import { test, expect } from "@playwright/test";
import { makeWav } from "./fixtures/make-audio.mjs";

const TOKEN = "test-header.test-claims.test-signature";
// Plays the Worker's sign-in window: Access has signed the user in, and the page hands the
// token to the app that opened it (as workers/translation/worker.js does), for its state.
// With manual, the window waits until the test calls window.finish() in it (the page itself
// is served at once: a window whose page never arrives is not reported as a popup).
async function fakeSignIn(page, { manual = false } = {}) {
  const opened = [];
  // On the context: the sign-in window is a page of its own.
  await page.context().route((url) => url.pathname === "/auth/handoff", async (route) => {
    opened.push(new URL(route.request().url()).searchParams.get("state"));
    return route.fulfill({ contentType: "text/html", body: `<!doctype html><script>
window.finish = () => {
  const state = new URL(location.href).searchParams.get("state");
  opener.postMessage({ type: "audio-loop-auth", state, token: ${JSON.stringify(TOKEN)}, exp: Math.floor(Date.now() / 1000) + 600 }, location.origin);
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
  // The page posts JSON, so a request to the Worker's own origin would first send a CORS
  // preflight. WebKit sent that preflight to the real Worker, which refuses this origin,
  // so no translation arrived. The test endpoint is on the page's own origin instead:
  // no preflight in any browser, and nothing reaches the production Worker.
  const TEST_PATH = "/__test-context-translation";
  await page.route("**/translation-config.js", route => route.fulfill({
    contentType: "text/javascript",
    body: `export const CONTEXT_TRANSLATION_URL = new URL(${JSON.stringify(TEST_PATH)}, location.href).href;`,
  }));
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
  await expect(page.locator("#translation-result")).toContainText("受け止め");
  await expect(page.locator("#translation-sign-in")).toBeHidden();
  expect(opened).toHaveLength(1);
  expect(requests).toEqual([{ source: "How does that sit with you?", language: "en", domain: "coaching", before: "A new possibility.", after: "Tell me more." }]);
  await expect(page.locator("#translation-dialog")).toContainText("Cloudflare");
  await expect(page.locator("#translation-provider-note")).toContainText("DeepL");
  await page.locator("#translation-domain").selectOption("general");
  await expect.poll(() => requests.length).toBe(2);
  await expect(page.locator("#translation-status")).toContainText("保存しました");
  expect(requests[1].domain).toBe("general");
  await page.locator("#translation-close").click();
  await page.reload();
  await page.locator("#audio-list .audio-open").first().click();
  await expect(page.locator(".sentence").first()).toBeVisible();
  await page.locator(".sentence").nth(1).click();
  await context.setOffline(true);
  await page.locator("#transcript-translate").click();
  await expect(page.locator("#translation-status")).toHaveText("保存済みの日本語訳");
  expect(requests).toHaveLength(2);
  await page.locator("#translation-domain").selectOption("coaching");
  await expect(page.locator("#translation-status")).toContainText("オンライン");
  expect(requests).toHaveLength(2);
  expect(production).toEqual([]);
});

test("a sign-in the Worker no longer accepts asks to sign in again; a blocked user is told so", async ({ page }) => {
  const TEST_PATH = "/__test-context-translation";
  await page.route("**/translation-config.js", route => route.fulfill({
    contentType: "text/javascript",
    body: `export const CONTEXT_TRANSLATION_URL = new URL(${JSON.stringify(TEST_PATH)}, location.href).href;`,
  }));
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
  await expect(page.locator("#translation-status")).toHaveText("小窓でログインしてください…");
  // On a phone the sign-in window is another tab and this page is hidden meanwhile: the
  // dialog stays open, so the translation can continue when the user comes back.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.hidden;
  });
  await expect(page.locator("#translation-dialog")).toBeVisible();
  await popup.evaluate(() => window.finish());
  // The Worker answers 401 (say, the session ended): sign in again, no retry button.
  await expect(page.locator("#translation-status")).toHaveText("翻訳を使うにはログインが必要です。");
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
